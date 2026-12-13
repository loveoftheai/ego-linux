import {
  isCdpRequestTimeoutError,
  isExecutionContextLostError,
  isFrameLifecycleError,
  isSessionLostError
} from "../browser-runtime.js";
import {
  ElementResolutionError,
  inspectSelectorState
} from "../element-resolver.js";
const SELECTOR_POLL_INTERVAL_MS = 100;
const FRAME_DISCOVERY_REFRESH_INTERVAL_MS = 500;
function isTransientElementError(error) {
  return isFrameLifecycleError(error) || error instanceof ElementResolutionError && error.kind === "transient";
}
class PageNavigationTimeoutError extends Error {
  code = "EGO_NAVIGATION_TIMEOUT";
  committed;
  /**
   * The Page did not answer at the deadline, so the harness sent
   * Page.stopLoading and the Page answered again: with `committed` false it
   * still shows its previous document, with `committed` true the navigation
   * landed at the deadline and only its remaining loading was stopped.
   */
  stopped;
  url;
  readyState;
  waitUntil;
  timeoutMs;
  navigateSent;
  timings;
  constructor(message, details) {
    super(message);
    this.name = "PageNavigationTimeoutError";
    this.committed = details.committed;
    this.stopped = details.stopped === true;
    this.url = details.url;
    this.readyState = details.readyState;
    this.waitUntil = details.waitUntil;
    this.timeoutMs = details.timeoutMs;
    this.navigateSent = details.navigateSent;
    this.timings = details.timings;
  }
}
const STOP_PENDING_NAVIGATION_TIMEOUT_MS = 1e3;
const PREVIOUS_DOCUMENT_PROBE_TIMEOUT_MS = 500;
const NAVIGATION_DEADLINE_PROBE_TIMEOUT_MS = 250;
async function waitForSelectorInPage(services, sessionId, refMap, selector, options = {}, getIframeSessions) {
  if (typeof selector !== "string" || selector.length === 0) {
    throw new TypeError(
      "page.waitForSelector selector must be a non-empty string"
    );
  }
  const timeoutMs = options.timeout ?? 1e4;
  const state = options.state ?? "visible";
  const checkVisibility = state === "visible" || state === "hidden";
  const deadline = services.now() + timeoutMs;
  let iframeSessions;
  let refreshFrames = false;
  let nextDiscoveryAt = 0;
  while (true) {
    try {
      if (!iframeSessions || refreshFrames && services.now() >= nextDiscoveryAt) {
        iframeSessions = await getIframeSessions(
          Math.max(1, deadline - services.now())
        );
        nextDiscoveryAt = services.now() + FRAME_DISCOVERY_REFRESH_INTERVAL_MS;
        refreshFrames = false;
      }
      const observed = await inspectSelectorState(
        cdpAdapter(services),
        sessionId,
        refMap,
        selector,
        iframeSessions,
        { checkVisibility }
      );
      if (state === "attached" && observed.matched > 0) return true;
      if (state === "detached" && observed.matched === 0) return true;
      if (state === "visible" && observed.visible > 0) return true;
      if (state === "hidden" && observed.visible === 0) return true;
      refreshFrames = true;
    } catch (error) {
      if (isCdpRequestTimeoutError(error) && deadline - services.now() <= 0) {
        break;
      }
      if (!isRetryableSelectorWaitError(error, sessionId)) {
        throw error;
      }
      if (error instanceof ElementResolutionError) {
        if (state === "detached" || state === "hidden") return true;
        refreshFrames = true;
      } else {
        refreshFrames = true;
        nextDiscoveryAt = 0;
      }
    }
    const remaining = deadline - services.now();
    if (remaining <= 0) break;
    await services.sleep(Math.min(SELECTOR_POLL_INTERVAL_MS, remaining));
  }
  throw new Error(
    `page.waitForSelector timed out after ${timeoutMs}ms: ${selector}`
  );
}
function isRetryableSelectorWaitError(error, pageSessionId) {
  if (isTransientElementError(error) || isExecutionContextLostError(error))
    return true;
  return isSessionLostError(error) && typeof error.sessionId === "string" && error.sessionId !== pageSessionId;
}
async function waitForURLInPage(services, sessionId, expected, options = {}, hooks = {}) {
  const matcher = compilePageURLMatcher(expected);
  const timeoutMs = options.timeout ?? 1e4;
  const deadline = services.now() + timeoutMs;
  let lastUrl = "";
  while (services.now() <= deadline) {
    const remaining = Math.max(1, deadline - services.now());
    let response;
    try {
      response = await services.cdp(
        "Runtime.evaluate",
        { expression: "location.href", returnByValue: true },
        sessionId,
        Math.min(1e3, remaining)
      );
    } catch (error) {
      if (isRuntimeEvaluateTimeout(error)) {
        if (services.now() >= deadline) break;
      } else if (!isExecutionContextLostError(error)) {
        throw error;
      }
    }
    if (typeof response?.result?.value === "string") {
      lastUrl = response.result.value;
      if (matcher.matches(lastUrl)) return;
    }
    const interruption = hooks.interrupt?.(lastUrl, matcher.matches);
    if (interruption) throw interruption;
    const waitMs = deadline - services.now();
    if (waitMs <= 0) break;
    await services.sleep(Math.min(100, waitMs));
  }
  throw new Error(
    `page.waitForURL timed out after ${timeoutMs}ms: expected ${matcher.description}; last URL was ${JSON.stringify(lastUrl)}`
  );
}
function compilePageURLMatcher(expected) {
  if (typeof expected === "string") {
    if (expected.length === 0) {
      throw invalidPageURLMatcherError();
    }
    const pattern = urlGlobToRegExp(expected);
    return {
      matches: (url) => pattern.test(url),
      description: JSON.stringify(expected)
    };
  }
  if (expected instanceof RegExp) {
    const pattern = new RegExp(expected.source, expected.flags);
    return {
      matches(url) {
        pattern.lastIndex = 0;
        return pattern.test(url);
      },
      description: pattern.toString()
    };
  }
  if (typeof expected === "function") {
    return {
      matches(url) {
        let parsed;
        try {
          parsed = new URL(url);
        } catch {
          return false;
        }
        let result;
        try {
          result = expected(parsed);
        } catch (error) {
          if (!(error instanceof TypeError)) throw error;
          throw new TypeError(
            `page.waitForURL predicate threw: ${error.message}. The predicate receives a URL object; use url.href, url.pathname, or url.searchParams.`,
            { cause: error }
          );
        }
        if (typeof result !== "boolean") {
          throw new TypeError(
            "page.waitForURL predicate must return a boolean synchronously"
          );
        }
        return result;
      },
      description: "a URL predicate"
    };
  }
  throw invalidPageURLMatcherError();
}
function invalidPageURLMatcherError() {
  return new TypeError(
    "page.waitForURL expected URL must be a non-empty string, RegExp, or function"
  );
}
const URL_REGEX_SPECIAL_CHARS = /* @__PURE__ */ new Set([
  "$",
  "^",
  "+",
  ".",
  "*",
  "(",
  ")",
  "|",
  "\\",
  "?",
  "{",
  "}",
  "[",
  "]"
]);
function urlGlobToRegExp(glob) {
  const tokens = ["^"];
  let inGroup = false;
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index];
    if (char === "\\" && index + 1 < glob.length) {
      const escaped = glob[index += 1];
      tokens.push(
        URL_REGEX_SPECIAL_CHARS.has(escaped) ? `\\${escaped}` : escaped
      );
      continue;
    }
    if (char === "*") {
      const charBefore = glob[index - 1];
      let starCount = 1;
      while (glob[index + 1] === "*") {
        starCount += 1;
        index += 1;
      }
      if (starCount === 1) {
        tokens.push("[^/]*");
        continue;
      }
      const charAfter = glob[index + 1];
      if (charAfter === "/") {
        tokens.push(charBefore === "/" ? "(?:(?:.+)/)?" : "(?:.*/)");
        index += 1;
      } else {
        tokens.push(".*");
      }
      continue;
    }
    if (char === "{") {
      if (inGroup) {
        throw invalidURLGlobError(glob, "nested '{' is not supported");
      }
      inGroup = true;
      tokens.push("(");
      continue;
    }
    if (char === "}") {
      if (!inGroup) throw invalidURLGlobError(glob, "unmatched '}'");
      inGroup = false;
      tokens.push(")");
      continue;
    }
    if (char === "," && inGroup) {
      tokens.push("|");
      continue;
    }
    tokens.push(URL_REGEX_SPECIAL_CHARS.has(char) ? `\\${char}` : char);
  }
  if (inGroup) throw invalidURLGlobError(glob, "unmatched '{'");
  tokens.push("$");
  return new RegExp(tokens.join(""));
}
function invalidURLGlobError(glob, reason) {
  return new TypeError(`Invalid URL glob ${JSON.stringify(glob)}: ${reason}`);
}
async function navigateInPage(services, sessionId, url, options) {
  const { timeoutMs, waitUntil, referer } = options;
  const enteredAt = services.now();
  const startedAt = options.startedAt ?? (options.deadline !== void 0 ? options.deadline - timeoutMs : enteredAt);
  const deadline = options.deadline ?? startedAt + timeoutMs;
  let committed = false;
  let navigateSent = false;
  let navigateSentAt;
  let committedAt;
  let previousFrame = {};
  let navigation = {};
  try {
    if (waitUntil === "networkidle") {
      await services.ensureNetworkTracking(
        [sessionId],
        navigationTimeRemaining(services, deadline, timeoutMs, waitUntil)
      );
    }
    previousFrame = await mainFrameIfResponsive(
      services,
      sessionId,
      Math.min(
        PREVIOUS_DOCUMENT_PROBE_TIMEOUT_MS,
        navigationTimeRemaining(services, deadline, timeoutMs, waitUntil)
      )
    );
    const navigateBudgetMs = navigationTimeRemaining(
      services,
      deadline,
      timeoutMs,
      waitUntil
    );
    navigateSent = true;
    navigateSentAt = services.now();
    const response = await services.cdp(
      "Page.navigate",
      {
        url,
        ...referer === void 0 ? {} : { referrer: referer }
      },
      sessionId,
      navigateBudgetMs
    );
    navigation = response?.result || response || {};
    if (navigation.errorText) {
      throw new Error(`page.goto failed: ${navigation.errorText}`);
    }
    if (navigation.isDownload === true) {
      throw new Error("page.goto failed: navigation started a download");
    }
    await waitForNavigationCommit(
      services,
      sessionId,
      navigation,
      deadline,
      timeoutMs,
      waitUntil
    );
    committed = true;
    committedAt = services.now();
    if (waitUntil === "commit") return;
    await waitForLoadStateInPage(services, sessionId, waitUntil, {
      timeout: navigationTimeRemaining(
        services,
        deadline,
        timeoutMs,
        waitUntil
      )
    });
  } catch (error) {
    if (services.now() >= deadline || isLoadStateTimeout(error)) {
      const failedAt = services.now();
      let probe = committed ? "committed" : "not-committed";
      let probedFrame;
      if (!committed && navigateSent) {
        const result = await probeNavigation(
          services,
          sessionId,
          navigation,
          previousFrame
        );
        probe = result.outcome;
        probedFrame = result.frame;
      }
      let stopped = false;
      if (probe === "unresponsive") {
        const outcome = await stopPendingNavigation(
          services,
          sessionId,
          navigation,
          previousFrame
        );
        stopped = outcome !== "unresponsive";
        if (outcome === "committed") probe = "committed";
      }
      committed = probe === "committed";
      const state = committed ? await currentDocumentState(services, sessionId) : {};
      const timings = computeNavigationTimings({
        startedAt,
        enteredAt,
        navigateSentAt,
        committedAt,
        committed,
        failedAt
      });
      throw navigationTimeout(timeoutMs, waitUntil, {
        committed,
        ...state,
        stopped,
        pending: probe === "unresponsive",
        navigateSent,
        requestedUrl: url,
        previousUrl: probedFrame?.url || previousFrame.url,
        timings
      });
    }
    throw error;
  }
}
function frameShowsNavigation(frame, navigation, previousFrame) {
  if (navigation.loaderId) {
    return frame.loaderId === navigation.loaderId && (!navigation.frameId || frame.id === navigation.frameId);
  }
  return Boolean(
    previousFrame.loaderId && frame.loaderId && frame.loaderId !== previousFrame.loaderId
  );
}
async function probeNavigation(services, sessionId, navigation, previousFrame) {
  let frame;
  try {
    frame = await mainFrame(
      services,
      sessionId,
      NAVIGATION_DEADLINE_PROBE_TIMEOUT_MS
    );
  } catch (error) {
    if (isCdpTimeout(error, "Page.getFrameTree")) {
      return { outcome: "unresponsive" };
    }
    return { outcome: "not-committed" };
  }
  return {
    outcome: frameShowsNavigation(frame, navigation, previousFrame) ? "committed" : "not-committed",
    frame
  };
}
async function mainFrameIfResponsive(services, sessionId, timeoutMs) {
  try {
    return await mainFrame(services, sessionId, timeoutMs);
  } catch {
    return {};
  }
}
async function stopPendingNavigation(services, sessionId, navigation, previousFrame) {
  try {
    await services.cdp(
      "Page.stopLoading",
      {},
      sessionId,
      STOP_PENDING_NAVIGATION_TIMEOUT_MS
    );
    const frame = await mainFrame(
      services,
      sessionId,
      STOP_PENDING_NAVIGATION_TIMEOUT_MS
    );
    return frameShowsNavigation(frame, navigation, previousFrame) ? "committed" : "stopped";
  } catch {
    return "unresponsive";
  }
}
function pendingNavigationNote(what, outcome, retry) {
  if (outcome === "stopped") {
    return `; ${what} had not committed and was stopped, so the Page still shows its previous document. Retry ${retry} with a longer timeout.`;
  }
  if (outcome === "committed") {
    return `; ${what} committed at the deadline but its loading was stopped. Call page.reload({ timeout }) if the rest of the document is required.`;
  }
  return `; ${what} has not committed and the Page did not answer even after Page.stopLoading, so its renderer is probably hung. Continue on a new Page from task.newPage(), or close this Page and open it again.`;
}
async function reloadInPage(services, sessionId, options) {
  const { timeoutMs, waitUntil } = options;
  const deadline = options.deadline ?? services.now() + timeoutMs;
  let reloadSent = false;
  let committed = false;
  let previousFrame = {};
  try {
    previousFrame = await mainFrame(
      services,
      sessionId,
      reloadTimeRemaining(services, deadline, timeoutMs, waitUntil)
    );
    if (waitUntil === "networkidle") {
      await services.ensureNetworkTracking(
        [sessionId],
        reloadTimeRemaining(services, deadline, timeoutMs, waitUntil)
      );
    }
    await services.cdp(
      "Page.reload",
      previousFrame.loaderId === void 0 ? {} : { loaderId: previousFrame.loaderId },
      sessionId,
      reloadTimeRemaining(services, deadline, timeoutMs, waitUntil)
    );
    reloadSent = true;
    await waitForReloadCommit(
      services,
      sessionId,
      previousFrame,
      deadline,
      timeoutMs,
      waitUntil
    );
    committed = true;
    if (waitUntil === "commit") return;
    await waitForLoadStateInPage(services, sessionId, waitUntil, {
      timeout: reloadTimeRemaining(services, deadline, timeoutMs, waitUntil)
    });
  } catch (error) {
    if (services.now() >= deadline || isLoadStateTimeout(error)) {
      const pending = !committed && reloadSent && (await probeNavigation(services, sessionId, {}, previousFrame)).outcome === "unresponsive";
      throw reloadTimeout(
        timeoutMs,
        waitUntil,
        pending ? pendingNavigationNote(
          "the reload",
          await stopPendingNavigation(
            services,
            sessionId,
            {},
            previousFrame
          ),
          "page.reload({ timeout })"
        ) : ""
      );
    }
    throw error;
  }
}
async function mainFrame(services, sessionId, timeoutMs) {
  const response = await services.cdp(
    "Page.getFrameTree",
    {},
    sessionId,
    timeoutMs
  );
  return response?.result?.frameTree?.frame || response?.frameTree?.frame || {};
}
async function waitForReloadCommit(services, sessionId, previousFrame, deadline, timeoutMs, waitUntil) {
  while (services.now() <= deadline) {
    const remaining = reloadTimeRemaining(
      services,
      deadline,
      timeoutMs,
      waitUntil
    );
    try {
      const frame = await mainFrame(
        services,
        sessionId,
        Math.min(1e3, remaining)
      );
      if (frame.loaderId && (frame.loaderId !== previousFrame.loaderId || previousFrame.id && frame.id !== previousFrame.id)) {
        return;
      }
    } catch (error) {
      if (!isCdpTimeout(error, "Page.getFrameTree")) throw error;
    }
    const waitMs = deadline - services.now();
    if (waitMs <= 0) break;
    await services.sleep(Math.min(50, waitMs));
  }
  throw reloadTimeout(timeoutMs, waitUntil);
}
function reloadTimeRemaining(services, deadline, timeoutMs, waitUntil) {
  const remaining = deadline - services.now();
  if (remaining <= 0) throw reloadTimeout(timeoutMs, waitUntil);
  return remaining;
}
function reloadTimeout(timeoutMs, waitUntil, note = "") {
  return new Error(
    `page.reload timed out after ${timeoutMs}ms waiting for ${waitUntil}${note}`
  );
}
async function waitForNavigationCommit(services, sessionId, navigation, deadline, timeoutMs, waitUntil) {
  if (!navigation.loaderId) return;
  while (services.now() <= deadline) {
    const remaining = navigationTimeRemaining(
      services,
      deadline,
      timeoutMs,
      waitUntil
    );
    try {
      const response = await services.cdp(
        "Page.getFrameTree",
        {},
        sessionId,
        Math.min(1e3, remaining)
      );
      const frame = response?.result?.frameTree?.frame || response?.frameTree?.frame;
      if (frame?.loaderId === navigation.loaderId && (!navigation.frameId || frame?.id === navigation.frameId)) {
        return;
      }
    } catch (error) {
      if (!isCdpTimeout(error, "Page.getFrameTree")) throw error;
    }
    const waitMs = deadline - services.now();
    if (waitMs <= 0) break;
    await services.sleep(Math.min(50, waitMs));
  }
  throw navigationTimeout(timeoutMs, waitUntil);
}
function navigationTimeRemaining(services, deadline, timeoutMs, waitUntil) {
  const remaining = deadline - services.now();
  if (remaining <= 0) throw navigationTimeout(timeoutMs, waitUntil);
  return remaining;
}
function computeNavigationTimings(input) {
  const queueMs = Math.max(0, Math.round(input.enteredAt - input.startedAt));
  if (input.navigateSentAt === void 0) {
    return {
      setupMs: Math.max(0, Math.round(input.failedAt - input.startedAt)),
      queueMs
    };
  }
  const setupMs = Math.max(
    0,
    Math.round(input.navigateSentAt - input.startedAt)
  );
  if (!input.committed) {
    return {
      setupMs,
      queueMs,
      commitMs: Math.max(0, Math.round(input.failedAt - input.navigateSentAt))
    };
  }
  if (input.committedAt !== void 0) {
    return {
      setupMs,
      queueMs,
      commitMs: Math.max(
        0,
        Math.round(input.committedAt - input.navigateSentAt)
      ),
      loadMs: Math.max(0, Math.round(input.failedAt - input.committedAt))
    };
  }
  return {
    setupMs,
    queueMs,
    commitMs: Math.max(0, Math.round(input.failedAt - input.navigateSentAt))
  };
}
function formatNavigationTimings(waitUntil, timings) {
  if (!timings) return "";
  const setup = timings.queueMs > 0 && timings.queueMs < timings.setupMs ? `setup ${timings.setupMs}ms (lock/session ${timings.queueMs}ms)` : `setup ${timings.setupMs}ms`;
  const parts = [setup];
  if (timings.commitMs !== void 0)
    parts.push(`commit ${timings.commitMs}ms`);
  if (timings.loadMs !== void 0)
    parts.push(`${waitUntil} ${timings.loadMs}ms`);
  return ` [timing: ${parts.join(", ")}]`;
}
function navigationTimeout(timeoutMs, waitUntil, details = {}) {
  const committed = details.committed === true;
  const stopped = details.stopped === true;
  let state = "";
  if (committed) {
    const where = `${details.url ? ` at ${JSON.stringify(details.url)}` : ""}${details.readyState ? ` with document.readyState=${JSON.stringify(details.readyState)}` : ""}`;
    state = stopped ? `; navigation committed${where}, but its loading was stopped at the deadline. Call page.reload({ timeout }) if the rest of the document is required.` : `; navigation committed${where}. ${navigationTimeoutNextStep(waitUntil, details.readyState)}`;
  } else if (stopped || details.pending) {
    state = pendingNavigationNote(
      `the navigation${details.requestedUrl ? ` to ${JSON.stringify(details.requestedUrl)}` : ""}`,
      stopped ? "stopped" : "unresponsive",
      "page.goto(url, { timeout })"
    );
  } else if (details.navigateSent === false) {
    state = `; the navigation${details.requestedUrl ? ` to ${JSON.stringify(details.requestedUrl)}` : ""} was never sent before the deadline \u2014 task-space concurrency or session setup used the timeout; reduce concurrency or increase timeout.`;
  } else if (details.navigateSent === true) {
    const showing = details.previousUrl ? `the Page still shows ${JSON.stringify(details.previousUrl)}` : "the Page still shows its previous document";
    state = `; the navigation${details.requestedUrl ? ` to ${JSON.stringify(details.requestedUrl)}` : ""} did not commit (${showing}). Retry page.goto(url, { timeout }) with a longer timeout.`;
  }
  const timingNote = formatNavigationTimings(waitUntil, details.timings);
  return new PageNavigationTimeoutError(
    `page.goto timed out after ${timeoutMs}ms waiting for ${waitUntil}${state}${timingNote}`,
    {
      committed,
      stopped,
      url: details.url,
      readyState: details.readyState,
      waitUntil,
      timeoutMs,
      navigateSent: details.navigateSent,
      timings: details.timings
    }
  );
}
function navigationTimeoutNextStep(waitUntil, readyState) {
  if (waitUntil === "commit") {
    return "Continue on this Page; the requested document has committed.";
  }
  if (waitUntil === "networkidle") {
    return 'Continue when the needed DOM state is observable, or call page.waitForLoadState("networkidle") if network quiescence is required.';
  }
  if (waitUntil === "load" && (readyState === "interactive" || readyState === "complete")) {
    return 'Continue on this Page\u2014the DOM is already readable with page.snapshot() or page.evaluate() (do not call page.goto() again); call page.waitForLoadState("load") only if subresources must finish loading.';
  }
  return `Continue on this Page; call page.waitForLoadState(${JSON.stringify(waitUntil)}) if that lifecycle state is still required.`;
}
async function currentDocumentState(services, sessionId) {
  try {
    const response = await services.cdp(
      "Runtime.evaluate",
      {
        expression: "({ __egoNavigationState: true, url: location.href, readyState: document.readyState })",
        returnByValue: true,
        timeout: 200
      },
      sessionId,
      250
    );
    const value = response?.result?.value;
    if (!value || typeof value !== "object") return {};
    return {
      ...typeof value.url === "string" ? { url: value.url } : {},
      ...typeof value.readyState === "string" ? { readyState: value.readyState } : {}
    };
  } catch {
    return {};
  }
}
function isLoadStateTimeout(error) {
  return error instanceof Error && error.message.startsWith("page.waitForLoadState(") && error.message.includes(" timed out");
}
async function waitForLoadStateInPage(services, sessionId, state, options = {}) {
  if (state !== "domcontentloaded" && state !== "load" && state !== "networkidle") {
    throw new TypeError(
      'page.waitForLoadState supports only "domcontentloaded", "load", and "networkidle"'
    );
  }
  const timeoutMs = options.timeout ?? 1e4;
  if (state !== "networkidle") {
    await waitForDocumentReadyState(services, sessionId, state, timeoutMs);
    return;
  }
  const idleMs = options.idleMs ?? 500;
  await waitForNetworkIdle(services, sessionId, timeoutMs, idleMs);
}
async function waitForDocumentReadyState(services, sessionId, state, timeoutMs) {
  const expression = state === "domcontentloaded" ? `(() => {
          const navigation = performance.getEntriesByType("navigation")[0];
          const modernEnd = Number(navigation?.domContentLoadedEventEnd || 0);
          const legacyEnd = Number(performance.timing?.domContentLoadedEventEnd || 0);
          return {
            readyState: document.readyState,
            domContentLoaded:
              document.readyState === "complete" || modernEnd > 0 || legacyEnd > 0,
          };
        })()` : "document.readyState";
  const deadline = services.now() + timeoutMs;
  while (services.now() < deadline) {
    const remaining = Math.max(1, deadline - services.now());
    let response;
    try {
      response = await services.cdp(
        "Runtime.evaluate",
        { expression, returnByValue: true },
        sessionId,
        Math.min(1e3, remaining)
      );
    } catch (error) {
      if (!isRuntimeEvaluateTimeout(error) && !isExecutionContextLostError(error)) {
        throw error;
      }
      if (services.now() >= deadline) break;
    }
    const value = response?.result?.value;
    if (state === "load" && value === "complete") return;
    if (state === "domcontentloaded" && value?.domContentLoaded === true)
      return;
    const waitMs = deadline - services.now();
    if (waitMs <= 0) break;
    await services.sleep(Math.min(100, waitMs));
  }
  throw new Error(
    `page.waitForLoadState(${state}) timed out after ${timeoutMs}ms`
  );
}
function isRuntimeEvaluateTimeout(error) {
  return error instanceof Error && error.message.includes("CDP request timed out: Runtime.evaluate");
}
function isCdpTimeout(error, method) {
  return error instanceof Error && error.message.includes(`CDP request timed out: ${method}`);
}
async function waitForNetworkIdle(services, sessionId, timeoutMs, idleMs) {
  const deadline = services.now() + timeoutMs;
  let sessionIds = [];
  let lastActivity;
  while (services.now() <= deadline) {
    try {
      const discoveryBudget = Math.max(1, deadline - services.now());
      sessionIds = await services.pageNetworkSessions(
        sessionId,
        discoveryBudget
      );
      const trackingBudget = deadline - services.now();
      if (trackingBudget <= 0) break;
      await services.ensureNetworkTracking(sessionIds, trackingBudget);
      const activity = services.networkActivity(sessionIds);
      lastActivity = activity;
      if (activity.tracking && activity.inflight === 0 && services.now() - activity.lastActivityAt >= idleMs) {
        return;
      }
    } catch (error) {
      if (!isRetryableNetworkRefreshError(error)) throw error;
      if (services.now() >= deadline) break;
    }
    const waitMs = deadline - services.now();
    if (waitMs <= 0) break;
    await services.sleep(Math.min(50, waitMs));
  }
  throw new Error(
    `page.waitForLoadState(networkidle) timed out after ${timeoutMs}ms` + describeNetworkActivity(lastActivity)
  );
}
function describeNetworkActivity(activity) {
  if (!activity) return "";
  if (!activity.tracking) return " (network tracking unavailable)";
  const pending = activity.pendingRequests || [];
  if (pending.length === 0) return "";
  const shown = pending.slice(0, 5).join(", ");
  const more = pending.length > 5 ? ` and ${pending.length - 5} more` : "";
  return ` (${pending.length} requests still in flight: ${shown}${more})`;
}
function isRetryableNetworkRefreshError(error) {
  if (isCdpRequestTimeoutError(error) || isSessionLostError(error)) return true;
  return /CDP request timed out:|detached Page session/i.test(
    error instanceof Error ? error.message : String(error)
  );
}
function cdpAdapter(services) {
  return {
    sendRaw(method, params, sessionId) {
      return services.cdp(method, params, sessionId);
    }
  };
}
export {
  PageNavigationTimeoutError,
  isTransientElementError,
  navigateInPage,
  reloadInPage,
  waitForLoadStateInPage,
  waitForSelectorInPage,
  waitForURLInPage
};
