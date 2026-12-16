import { mkdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import {
  notifyPageTouched,
  onAmbientCleanup,
  onAmbientInputPressed,
  pluginRunner
} from "./plugin-hooks.js";
import {
  browserCdp,
  browserEgo,
  drainPageEvents,
  ensureNetworkTracking,
  ensureSession,
  ensureFrameSessions,
  responseTimeoutMs,
  invalidateSession,
  isCdpRequestTimeoutError,
  isPageUnresponsiveError,
  PageUnresponsiveError,
  isBrowserRuntime,
  isExecutionContextLostError,
  isFrameLifecycleError,
  isPageDialogOpenedError,
  isSessionLostError,
  networkActivity,
  pageNetworkSessions,
  pendingDialog,
  prepareFileChooser,
  setPreferredTarget,
  subscribeBrowserEvents,
  subscribePageEvents
} from "./browser-runtime.js";
import { assertNoSessionIdInParams, runtimeValue } from "./cdp-eval.js";
import {
  withTemporaryClipboardText
} from "./clipboard.js";
import {
  captureScreenshotForSession,
  captureSnapshot
} from "./driver/observe.js";
import {
  clickPointInPage,
  clickInPage,
  dragAndDropInPage,
  fillInPage,
  focusInPage,
  hoverInPage,
  mouseButtonInPage,
  mouseButtonMask,
  moveMouseInPage,
  selectOptionInPage,
  wheelInPage
} from "./driver/page-actions.js";
import {
  normalizeFilePaths,
  setFilesOnBackendNode,
  setInputFilesInPage
} from "./driver/page-input.js";
import {
  preparePageDownload
} from "./driver/downloads.js";
import {
  PageKeyboardController
} from "./driver/page-keyboard.js";
import {
  PageNavigationTimeoutError,
  isTransientElementError,
  navigateInPage,
  reloadInPage,
  waitForLoadStateInPage,
  waitForSelectorInPage,
  waitForURLInPage
} from "./driver/page-waits.js";
import {
  ElementResolutionError,
  resolveElementBackendNode
} from "./element-resolver.js";
import { invokeEgo, probeAgentControl } from "./ego-errors.js";
import {
  withPage as defaultWithPage,
  withSpace as defaultWithSpace
} from "./native-gate.js";
import {
  PageLedgerStore,
  runtimeInstanceId
} from "./page-ledger.js";
import {
  PageRefRegistry,
  pageRefDocumentId
} from "./page-ref-registry.js";
import {
  clearSpacePageNotices,
  firstNoticeThisRound,
  forgetPageNotice,
  markPageObserved,
  peekUnhandledPageNotices,
  refreshUnhandledPageNotice,
  recordUnhandledPage,
  subscribeUnhandledPageNotices
} from "./page-discovery.js";
import { bufferOutput } from "./output-sink.js";
import {
  addRoundStatusPage,
  forgetRoundSpaceStatus,
  recordRoundSpaceStatus,
  removeRoundStatusPage,
  sortPages,
  touchRoundSpace
} from "./round-status.js";
import {
  publicApiEntry,
  validatePublicApiOptions
} from "./public-api-schema.js";
import { parseRef } from "./ref-map.js";
import { state } from "./state.js";
function isRetryableElementStateError(error) {
  return error instanceof ElementResolutionError && error.kind === "transient" && !error.message.startsWith("Unknown ref:");
}
function isRetryableResolutionError(error, pageSessionId) {
  if (isTransientElementError(error)) {
    return !error.message.startsWith("Unknown ref:");
  }
  if (isExecutionContextLostError(error)) {
    return true;
  }
  return isSessionLostError(error) && typeof error.sessionId === "string" && error.sessionId !== pageSessionId;
}
function isNoMatchResolutionError(error) {
  return error instanceof ElementResolutionError && error.kind === "transient" && /matched 0 elements/.test(error.message);
}
const DOM_ACTIVITY_PROBE = `(() => {
  const key = "__egoBrowserDomActivity";
  let tracker = window[key];
  if (!tracker) {
    tracker = { last: performance.now(), observer: null };
    try {
      const observer = new MutationObserver(() => {
        tracker.last = performance.now();
      });
      observer.observe(document.documentElement || document, {
        subtree: true,
        childList: true,
        attributes: true,
        characterData: true,
      });
      tracker.observer = observer;
    } catch (error) {
      tracker.observer = null;
    }
    Object.defineProperty(window, key, {
      value: tracker,
      configurable: true,
      enumerable: false,
      writable: true,
    });
  }
  let framesLoading = false;
  for (const frame of document.querySelectorAll("iframe, frame")) {
    try {
      const doc = frame.contentDocument;
      if (doc && doc.readyState !== "complete") framesLoading = true;
    } catch (error) {
      // Cross-origin frames are covered by network tracking.
    }
  }
  return {
    readyState: document.readyState,
    // Hidden documents run throttled timers, so their quiet is not idleness.
    visible: document.visibilityState === "visible",
    idleMs: tracker.observer ? performance.now() - tracker.last : -1,
    framesLoading,
  };
})()`;
const FILE_INPUT_PROBE_INSTALL = `(() => {
  const key = "__egoBrowserFileInputProbe";
  const previous = window[key];
  if (previous) previous.restore();
  const proto = HTMLInputElement.prototype;
  const originals = { click: proto.click, showPicker: proto.showPicker };
  const probe = { seen: false, handler: null, restore: null };
  const markIfFile = (input) => {
    if (input instanceof HTMLInputElement && input.type === "file") probe.seen = true;
  };
  probe.handler = (event) => {
    const path = typeof event.composedPath === "function" ? event.composedPath() : [];
    markIfFile(path.length > 0 ? path[0] : event.target);
  };
  document.addEventListener("click", probe.handler, true);
  for (const name of Object.keys(originals)) {
    if (typeof originals[name] !== "function") continue;
    proto[name] = function (...args) {
      markIfFile(this);
      return originals[name].apply(this, args);
    };
  }
  probe.restore = () => {
    document.removeEventListener("click", probe.handler, true);
    for (const name of Object.keys(originals)) {
      if (typeof originals[name] === "function") proto[name] = originals[name];
    }
    delete window[key];
  };
  Object.defineProperty(window, key, {
    value: probe,
    configurable: true,
    enumerable: false,
    writable: true,
  });
  return true;
})()`;
const FILE_INPUT_PROBE_READ = `(() => {
  const key = "__egoBrowserFileInputProbe";
  const probe = window[key];
  if (!probe) return null;
  probe.restore();
  if (probe.seen === true) return true;
  return document.querySelector("iframe, frame") ? null : false;
})()`;
function createTargetDiscoveryEnabler(supported, cdp) {
  const enabling = /* @__PURE__ */ new Map();
  return (spaceId) => {
    if (!supported()) return Promise.resolve(false);
    let pending = enabling.get(spaceId);
    if (!pending) {
      pending = cdp("Target.setDiscoverTargets", { discover: true }).then(
        () => true,
        () => {
          enabling.delete(spaceId);
          return false;
        }
      );
      enabling.set(spaceId, pending);
    }
    return pending;
  };
}
class PageEvaluationTimeoutError extends Error {
  code = "EGO_PAGE_EVALUATION_TIMED_OUT";
  timeoutMs;
  executionStopped;
  mayHaveLateEffects;
  pageResponsive;
  /**
   * A main-frame navigation that had not committed kept the Page from
   * answering; it was stopped once the wait ran out and the Page answers
   * again, showing `currentUrl`.
   */
  stopped = false;
  currentUrl;
  constructor(message, {
    timeoutMs,
    executionStopped,
    mayHaveLateEffects,
    pageResponsive
  }) {
    super(message);
    this.name = "PageEvaluationTimeoutError";
    this.timeoutMs = timeoutMs;
    this.executionStopped = executionStopped;
    this.mayHaveLateEffects = mayHaveLateEffects;
    this.pageResponsive = pageResponsive;
  }
}
const PAGE_CLOSE_CONFIRM_TIMEOUT_MS = 2e3;
const PAGE_CLOSE_CONFIRM_INTERVAL_MS = 50;
const CREATED_SPACE_TAB_TIMEOUT_MS = 2e3;
const CREATED_SPACE_TAB_POLL_INTERVAL_MS = 50;
const DEFAULT_PAGE_ACTION_TIMEOUT_MS = 3e3;
const PAGE_ACTION_RESOLUTION_RETRY_MS = 50;
const MISSING_TARGET_IDLE_MS = 500;
const MISSING_TARGET_PROBE_TIMEOUT_MS = 1e3;
const POPUP_SYNC_TIMEOUT_MS = 1e3;
const PAGE_UNRESPONSIVE_URL_TIMEOUT_MS = 1e3;
const PAGE_UNRESPONSIVE_STOP_TIMEOUT_MS = 1e3;
const PAGE_UNRESPONSIVE_PROBE_TIMEOUT_MS = 1e3;
const POPUP_TAB_LIST_RETRIES = 10;
const POPUP_TAB_LIST_RETRY_MS = 20;
const POPUP_POLL_SETTLE_MS = 50;
const NAVIGATION_FRAME_SETTLE_MS = 60;
const SNAPSHOT_DOCUMENT_CHANGE_RETRIES = 2;
const FILE_CHOOSER_OPEN_WAIT_MS = 1e3;
const FILE_CHOOSER_SETTLE_MS = 50;
const CONTROL_POLL_INTERVAL_MS = 2e4;
const PAGE_EVALUATE_EXECUTION_MARGIN_MS = 1e3;
function pageEvaluateTransportTimeoutMs() {
  return responseTimeoutMs();
}
function pageEvaluateExecutionTimeoutMs() {
  return Math.max(
    PAGE_EVALUATE_EXECUTION_MARGIN_MS,
    pageEvaluateTransportTimeoutMs() - PAGE_EVALUATE_EXECUTION_MARGIN_MS
  );
}
const PAGE_EVALUATE_HEALTH_TIMEOUT_MS = 250;
const PAGE_EVALUATE_HEALTH_EXECUTION_TIMEOUT_MS = 200;
const PAGE_EVALUATE_TERMINATE_TIMEOUT_MS = 1e3;
const WAIT_FOR_FUNCTION_TRANSPORT_GRACE_MS = 250;
const CONTROL_WAIT_TIMEOUT_MS = 6e5;
class PageMouse {
  #run;
  #runObserved;
  #modifierMask;
  #x = 0;
  #y = 0;
  #buttons = 0;
  #lastButton = "none";
  /** Unregisters the cancellation reset of each pressed button's owner. */
  #pendingResets = /* @__PURE__ */ new Map();
  constructor(run, runObserved, modifierMask) {
    this.#run = run;
    this.#runObserved = runObserved;
    this.#modifierMask = modifierMask;
  }
  async click(x, y, options = {}) {
    validatePublicApiOptions("Page.mouse.click", options);
    const receipt = await this.#runObserved(
      (services, sessionId) => clickPointInPage(
        services,
        sessionId,
        x,
        y,
        options,
        this.#modifierMask(),
        this.#buttons
      )
    );
    this.#x = x;
    this.#y = y;
    this.#lastButton = "none";
    return receipt;
  }
  async move(x, y, options = {}) {
    validatePublicApiOptions("Page.mouse.move", options);
    await this.#run(
      (services, sessionId) => moveMouseInPage(services, sessionId, this.#x, this.#y, x, y, {
        ...options,
        button: this.#lastButton,
        buttons: this.#buttons,
        modifiers: this.#modifierMask()
      })
    );
    this.#x = x;
    this.#y = y;
  }
  async down(options = {}) {
    validatePublicApiOptions("Page.mouse.down", options);
    const button = options.button ?? "left";
    const nextButtons = this.#buttons | mouseButtonMask(button);
    await this.#run(
      (services, sessionId) => mouseButtonInPage(
        services,
        sessionId,
        "mousePressed",
        this.#x,
        this.#y,
        nextButtons,
        options,
        this.#modifierMask()
      ).then(() => void 0)
    );
    this.#buttons = nextButtons;
    this.#lastButton = button;
    this.#pendingResets.get(button)?.();
    this.#pendingResets.set(
      button,
      onAmbientInputPressed(() => {
        this.#pendingResets.delete(button);
        this.#buttons &= ~mouseButtonMask(button);
        if (this.#lastButton === button) this.#lastButton = "none";
      })
    );
  }
  async up(options = {}) {
    validatePublicApiOptions("Page.mouse.up", options);
    const button = options.button ?? "left";
    const nextButtons = this.#buttons & ~mouseButtonMask(button);
    await this.#run(
      (services, sessionId) => mouseButtonInPage(
        services,
        sessionId,
        "mouseReleased",
        this.#x,
        this.#y,
        nextButtons,
        options,
        this.#modifierMask()
      ).then(() => void 0)
    );
    this.#buttons = nextButtons;
    this.#lastButton = "none";
    this.#pendingResets.get(button)?.();
    this.#pendingResets.delete(button);
  }
  async wheel(deltaX, deltaY, options = {}) {
    validatePublicApiOptions("Page.mouse.wheel", options);
    return this.#run(
      (services, sessionId) => wheelInPage(
        services,
        sessionId,
        this.#x,
        this.#y,
        deltaX,
        deltaY,
        this.#modifierMask(),
        options
      )
    );
  }
}
class PageKeyboard {
  #controller;
  constructor(services, run, runObserved) {
    this.#controller = new PageKeyboardController(
      services,
      (operation) => run((_services, sessionId) => operation(sessionId)),
      (operation) => runObserved((_services, sessionId) => operation(sessionId))
    );
  }
  modifierMask() {
    return this.#controller.modifierMask();
  }
  async down(key) {
    await this.#controller.down(key);
  }
  async up(key) {
    await this.#controller.up(key);
  }
  async press(chord, options = {}) {
    validatePublicApiOptions("Page.keyboard.press", options);
    return await this.#controller.press(chord, options);
  }
  async pressInSession(sessionId, chord, options = {}) {
    validatePublicApiOptions("Page.keyboard.press", options);
    await this.#controller.pressInSession(sessionId, chord, options);
  }
  async paste(content) {
    return await this.#controller.paste(content);
  }
  async insertText(text) {
    await this.#controller.insertText(text);
  }
  async type(text, options = {}) {
    validatePublicApiOptions("Page.keyboard.type", options);
    await this.#controller.type(text, options);
  }
}
class PageBudgetError extends Error {
  code = "EGO_PAGE_BUDGET_REACHED";
  spaceId;
  limit;
  constructor(spaceId, limit, message) {
    super(message);
    this.name = "PageBudgetError";
    this.spaceId = spaceId;
    this.limit = limit;
  }
}
let defaultLedger;
const defaultPageRefs = new PageRefRegistry();
const unmanagedPageConstructorToken = /* @__PURE__ */ Symbol("UnmanagedPage");
const captureUserBoundaryToken = /* @__PURE__ */ Symbol("captureUserBoundary");
const initializeTaskSpaceToken = /* @__PURE__ */ Symbol("initializeTaskSpace");
const initializeCreatedSpaceToken = /* @__PURE__ */ Symbol("initializeCreatedSpace");
const rollbackCreatedTaskSpaceToken = /* @__PURE__ */ Symbol("rollbackCreatedTaskSpace");
const describeMissingPageToken = /* @__PURE__ */ Symbol("describeMissingPage");
const finishedTaskToken = /* @__PURE__ */ Symbol("finishedTask");
const touchRoundToken = /* @__PURE__ */ Symbol("touchRound");
const SHARED = { mode: "shared" };
function deprecationNotice(key, message) {
  if (!firstNoticeThisRound(`deprecated:${key}`)) return;
  bufferOutput(`[ego-browser] ${message}
`);
}
const defaultGate = {
  withSpace: defaultWithSpace,
  withPage: defaultWithPage
};
const baseDefaultServices = {
  gate: defaultGate,
  pageRefs: defaultPageRefs,
  async createTab(url) {
    const result = await invokeEgo(
      "task.newPage",
      () => browserEgo().createTab(url)
    );
    const targetId = result?.targetId || result?.result?.targetId;
    if (typeof targetId !== "string" || targetId.length === 0) {
      throw new Error("task.newPage returned no targetId");
    }
    return targetId;
  },
  async listTabs() {
    const result = await invokeEgo(
      "task.listTabs",
      () => browserEgo().listTabs()
    );
    return result?.tabs || result?.targetInfos || [];
  },
  async probeAgentControl() {
    return probeAgentControl(
      () => browserEgo().snapshot({ maxResultLength: 1 })
    );
  },
  async taskSpaceOwnership(spaceId) {
    const result = await browserEgo().listTaskSpaces();
    const spaces = result?.taskSpaces;
    if (!Array.isArray(spaces)) return void 0;
    const space = spaces.find((item) => item?.id === spaceId);
    return space ? space.ownership ?? void 0 : null;
  },
  async handOffTaskSpace() {
    const ego = browserEgo();
    if (typeof ego.handOffTaskSpace !== "function") {
      throw new Error("task.handOff requires ego.handOffTaskSpace");
    }
    await invokeEgo("task.handOff", () => ego.handOffTaskSpace());
  },
  async completeTaskSpace() {
    const ego = browserEgo();
    if (typeof ego.completeTaskSpace !== "function") {
      throw new Error("task.finish requires ego.completeTaskSpace");
    }
    await invokeEgo("task.finish", () => ego.completeTaskSpace());
  },
  async closeTaskSpace() {
    const ego = browserEgo();
    if (typeof ego.closeTaskSpace !== "function") {
      throw new Error("task.close requires ego.closeTaskSpace");
    }
    await invokeEgo("task.close", () => ego.closeTaskSpace());
  },
  async cdp(method, params = {}, sessionId, timeoutMs) {
    const response = await browserCdp(method, params, sessionId, timeoutMs);
    return response?.result || {};
  },
  async showAgentMousePosition(x, y) {
    const ego = browserEgo();
    if (typeof ego.animationHighlightMouseToPosition !== "function") return;
    await invokeEgo(
      "page.mouse.move",
      () => ego.animationHighlightMouseToPosition(x, y)
    );
  },
  async showAgentTaskState(state2) {
    const ego = browserEgo();
    if (typeof ego.setAgentTaskState !== "function") return;
    await invokeEgo("page.mouse.label", () => ego.setAgentTaskState(state2));
  },
  withTemporaryClipboardText,
  snapshot: captureSnapshot,
  screenshot: captureScreenshotForSession,
  pendingDialog,
  prepareFileChooser,
  drainEvents: drainPageEvents,
  ensureNetworkTracking,
  pageNetworkSessions,
  networkActivity,
  ensureSession,
  ensureFrameSessions,
  invalidateSession,
  setPreferredTarget,
  supportsBackgroundPageDiscovery: isBrowserRuntime,
  ensureTargetDiscovery: createTargetDiscoveryEnabler(
    () => isBrowserRuntime(),
    (method, params) => browserCdp(method, params)
  ),
  subscribeBrowserEvents,
  subscribePageEvents,
  prepareDownload(targetId, options) {
    return preparePageDownload(
      {
        cdp: baseDefaultServices.cdp,
        subscribePageEvents
      },
      targetId,
      options
    );
  },
  now: () => state.now(),
  async sleep(ms) {
    await state.sleep(ms);
  },
  get platform() {
    return state.platform;
  },
  hostNavigationTimeouts: /* @__PURE__ */ new Map()
};
function createTaskSpaceHandle(descriptor, overrides = {}) {
  if (!descriptor || !Number.isInteger(descriptor.id)) {
    throw new TypeError("TaskSpace requires a numeric id");
  }
  defaultLedger ||= new PageLedgerStore({
    browserInstanceId: runtimeInstanceId
  });
  const services = {
    ...baseDefaultServices,
    ledger: defaultLedger,
    pageBudget: configuredPageBudget(),
    ...overrides
  };
  if (!Number.isInteger(services.pageBudget) || services.pageBudget < 1) {
    throw new TypeError("pageBudget must be a positive integer");
  }
  return new TaskSpace(descriptor, services);
}
async function captureTaskSpaceUserBoundary(task) {
  await task.captureUserBoundary(captureUserBoundaryToken);
}
async function initializeTaskSpaceHandle(task, options = {}) {
  if (options.created) {
    await task.initializeCreatedSpace(initializeCreatedSpaceToken);
  }
  await task.initializeBackgroundPageDiscovery(initializeTaskSpaceToken);
}
function touchTaskSpaceForRound(task) {
  forgetRoundSpaceStatus(task.spaceId);
  task[touchRoundToken]();
}
async function rollbackCreatedTaskSpace(task) {
  await task[rollbackCreatedTaskSpaceToken]();
}
class TaskSpace {
  taskId;
  id;
  name;
  createdBy;
  ownership;
  recentTabTitles;
  #services;
  #userPage;
  /** Labels requested through the legacy adopt(page, { as }) in this process. */
  #legacyLabels = /* @__PURE__ */ new Map();
  #stopBrowserEvents;
  #backgroundDiscoveryInitialized = false;
  #finished = false;
  constructor(descriptor, services) {
    this.taskId = descriptor.taskId;
    this.id = descriptor.id;
    this.name = descriptor.name;
    this.createdBy = descriptor.createdBy;
    this.ownership = descriptor.ownership;
    this.recentTabTitles = descriptor.recentTabTitles;
    this.#services = services;
  }
  /** Stable task-space identifier. `id` remains as a compatibility alias. */
  get spaceId() {
    return this.id;
  }
  page(label) {
    return new Page(
      this,
      this.#legacyLabels.get(label) ?? label,
      this.#services
    );
  }
  /**
   * Run work that may overlap other shared work in this space: reads,
   * reconciliation and tab creation. Input and lifecycle changes stay
   * exclusive.
   */
  #sharedSpace(operation) {
    return this.#services.gate.withSpace(this.id, operation, SHARED);
  }
  /** Whether finish() ended this handle's task. Internal. */
  get [finishedTaskToken]() {
    return this.#finished;
  }
  /** List this space in the round-end status line. Internal. */
  [touchRoundToken]() {
    touchRoundSpace(
      this.id,
      this.name ?? "",
      (signal) => this.#roundStatus(signal)
    );
  }
  /** The tab active at the most recent claim/takeover boundary, if any. */
  userPage() {
    this[touchRoundToken]();
    return this.#userPage;
  }
  /**
   * Read this space's status at the end of the round. Ownership is checked
   * first so a space the user controls is reported without reading its tabs.
   */
  async #roundStatus(signal) {
    const ownership = this.#services.taskSpaceOwnership ? await this.#services.taskSpaceOwnership(this.id).catch(() => void 0) : void 0;
    if (ownership === null) return { state: "closed", pages: [] };
    if (ownership === "agentDelegatedToUser") {
      return { state: "user_control", pages: null };
    }
    if (ownership === "user") return { state: "finished", pages: null };
    signal.throwIfAborted();
    return this.#services.gate.withSpace(
      this.id,
      async () => {
        signal.throwIfAborted();
        const before = typeof this.#services.ledger.read === "function" ? await this.#services.ledger.read(this.id) : void 0;
        signal.throwIfAborted();
        if (before && !before.initialized) {
          const tabs2 = await this.#services.listTabs();
          signal.throwIfAborted();
          return readyRoundStatus(before, tabs2);
        }
        const { ledger, tabs } = await this.#reconcilePages(signal);
        return readyRoundStatus(ledger, tabs);
      },
      // Exclusive: reconciling with a tab list read before a parallel
      // navigation registered its popup would delete that popup's label.
      { signal }
    );
  }
  async initializeCreatedSpace(token) {
    if (token !== initializeCreatedSpaceToken) {
      throw new TypeError("created-space initialization is internal");
    }
    if (this.ownership !== "agent") {
      throw new Error("only a newly created Agent TaskSpace can initialize p1");
    }
    this[touchRoundToken]();
    await this.#services.gate.withSpace(this.id, async () => {
      const targetId = await this.#waitForCreatedSpaceTab();
      const page = await this.#services.ledger.initializeCreatedSpace(
        this.id,
        targetId
      );
      this.#services.setPreferredTarget(page.targetId);
    });
  }
  async #waitForCreatedSpaceTab() {
    const deadline = this.#services.now() + CREATED_SPACE_TAB_TIMEOUT_MS;
    while (true) {
      const tabs = await this.#services.listTabs();
      if (tabs.length > 1) {
        throw new Error(
          `new task space expected one default tab, found ${tabs.length}`
        );
      }
      if (tabs.length === 1) {
        const targetId = tabs[0]?.targetId;
        if (typeof targetId !== "string" || targetId.length === 0) {
          throw new Error("new task space default tab returned no targetId");
        }
        return targetId;
      }
      const remainingMs = deadline - this.#services.now();
      if (remainingMs <= 0) {
        throw new Error(
          `new task space did not expose its default tab within ${CREATED_SPACE_TAB_TIMEOUT_MS}ms`
        );
      }
      await this.#services.sleep(
        Math.min(CREATED_SPACE_TAB_POLL_INTERVAL_MS, remainingMs)
      );
    }
  }
  async initializeBackgroundPageDiscovery(token) {
    if (token !== initializeTaskSpaceToken) {
      throw new TypeError(
        "background page discovery is initialized internally"
      );
    }
    if (this.#backgroundDiscoveryInitialized || this.ownership !== "agent" || !this.#services.supportsBackgroundPageDiscovery()) {
      return;
    }
    this.#backgroundDiscoveryInitialized = true;
    this.#stopBrowserEvents = this.#services.subscribeBrowserEvents((event) => {
      this.#handleBrowserEvent(event);
    });
    try {
      await this.#services.gate.withSpace(this.id, async () => {
        await this.#services.ensureTargetDiscovery(this.id);
        await this.#recoverExistingChildPages();
      });
    } catch {
    }
  }
  async captureUserBoundary(token) {
    if (token !== captureUserBoundaryToken) {
      throw new TypeError(
        "the user-page boundary is captured automatically by claim/takeover"
      );
    }
    forgetRoundSpaceStatus(this.id);
    this[touchRoundToken]();
    await this.#services.gate.withSpace(this.id, async () => {
      const tabs = await this.#services.listTabs();
      if (tabs.length === 0) {
        this.#userPage = void 0;
        return;
      }
      let ledger = await this.#services.ledger.reconcile(
        this.id,
        tabs.map((tab) => tab.targetId),
        {
          assignLabels: this.ownership === "agent",
          afterUserControl: true,
          blankTargetIds: blankTabIds(tabs)
        }
      );
      const active = tabs.find((tab) => tab.active);
      if (active && this.ownership === "agent" && ledger.unmanagedTargets[active.targetId] === "agent" && !labelForTarget(ledger, active.targetId)) {
        await this.#services.ledger.addPage(this.id, active.targetId, {
          openedBy: "agent"
        });
        ledger = await this.#services.ledger.read(this.id);
      }
      this.#userPage = active ? tabInventory(this, this.#services, ledger, tabs).find(
        (item) => item.targetId === active.targetId
      )?.page : void 0;
    });
  }
  /**
   * Return every Page in this space after reconciling the browser tab list.
   * While the agent controls the space, every tab except the SDK's blank
   * anchor is a Page, including tabs the user opened.
   */
  async pages() {
    const tabs = await this.tabs();
    return tabs.filter((item) => item.page instanceof Page).map((item) => item.page);
  }
  /**
   * Return the full tab list after reconciling browser state: every Page with
   * its origin and active state, plus tabs that are not Pages (the SDK's
   * blank anchor, or new tabs while the user controls the space).
   */
  async tabs() {
    this[touchRoundToken]();
    return this.#services.gate.withSpace(this.id, async () => {
      const { ledger, tabs } = await this.#reconcilePages();
      return tabInventory(this, this.#services, ledger, tabs);
    });
  }
  /** Wait until this space is controllable without taking control from the user. */
  async waitForControl(options = {}) {
    validatePublicApiOptions("TaskSpace.waitForControl", options);
    const intervalMs = options.interval ?? CONTROL_POLL_INTERVAL_MS;
    const timeoutMs = options.timeout ?? CONTROL_WAIT_TIMEOUT_MS;
    const deadline = this.#services.now() + timeoutMs;
    while (true) {
      const available = await this.#sharedSpace(
        () => this.#services.probeAgentControl()
      );
      if (available) {
        forgetRoundSpaceStatus(this.id);
        this[touchRoundToken]();
        return;
      }
      const remainingMs = deadline - this.#services.now();
      if (remainingMs <= 0) {
        throw new Error(`task.waitForControl timed out after ${timeoutMs}ms`);
      }
      await this.#services.sleep(Math.min(intervalMs, remainingMs));
    }
  }
  /** Give control of this task space to the user while keeping Page state. */
  async handOff() {
    this[touchRoundToken]();
    await this.#services.gate.withSpace(this.spaceId, async () => {
      await this.#reconcilePages();
      await this.#services.ledger.beginUserControl(this.spaceId);
      try {
        await this.#services.handOffTaskSpace();
        recordRoundSpaceStatus(this.id, { state: "user_control", pages: null });
        this.#stopBackgroundPageDiscovery();
      } catch (error) {
        await this.#services.ledger.cancelUserControl(this.spaceId);
        throw error;
      }
    });
  }
  /** Finish the task with an explicit managed-Page retention policy. */
  async finish(options) {
    validatePublicApiOptions("TaskSpace.finish", options);
    if (!Object.hasOwn(options, "keep") || options.keep === void 0) {
      throw new TypeError(
        "task.finish requires the keep option. Expected: await task.finish({ keep })"
      );
    }
    this[touchRoundToken]();
    return this.#services.gate.withSpace(this.spaceId, async () => {
      const { ledger, tabs } = await this.#reconcilePages();
      const keepLabels = options.keep === "all" ? new Set(Object.keys(ledger.pages)) : new Set(options.keep);
      for (const label of keepLabels) {
        if (!ledger.pages[label]) {
          await this.#services.ledger.getPage(this.spaceId, label);
        }
      }
      const managedByTarget = new Map(
        Object.values(ledger.pages).map((page) => [page.targetId, page])
      );
      const labelsToClose = Object.entries(ledger.pages).filter(
        ([label, page]) => page.openedBy === "agent" && !keepLabels.has(label)
      ).map(([label]) => label);
      const closedManagedLabelSet = new Set(labelsToClose);
      const keptManagedLabels = Object.keys(ledger.pages).filter(
        (label) => !closedManagedLabelSet.has(label)
      );
      const userLabels = keptManagedLabels.filter(
        (label) => ledger.pages[label].openedBy !== "agent"
      );
      const agentUnmanagedTargets = tabs.filter(
        (tab) => !managedByTarget.has(tab.targetId) && ledger.unmanagedTargets[tab.targetId] === "agent"
      ).map((tab) => tab.targetId);
      const agentUnmanagedSet = new Set(agentUnmanagedTargets);
      const preservedUnmanagedCount = tabs.filter(
        (tab) => !managedByTarget.has(tab.targetId) && !agentUnmanagedSet.has(tab.targetId)
      ).length;
      const protectedTabCount = userLabels.length + preservedUnmanagedCount;
      const keepsNothing = options.keep !== "all" && options.keep.length === 0;
      const nothingLeft = keepsNothing || Object.keys(ledger.pages).length === 0;
      if (nothingLeft && protectedTabCount === 0) {
        await this.#services.closeTaskSpace();
        recordRoundSpaceStatus(this.id, { state: "closed", pages: [] });
        await this.#discardTerminalState();
        return {
          spaceId: this.spaceId,
          closedSpace: true,
          keptManagedLabels: [],
          closedManagedLabels: labelsToClose,
          preservedUnmanagedCount
        };
      }
      for (const label of labelsToClose) {
        await new Page(this, label, this.#services).close();
      }
      await this.#closeAgentUnmanagedTabs(agentUnmanagedTargets);
      await this.#services.completeTaskSpace();
      const kept = readyRoundStatus(ledger, tabs).pages.filter(
        (page) => !closedManagedLabelSet.has(page.label)
      );
      recordRoundSpaceStatus(this.id, {
        state: "finished",
        pages: kept,
        createdByUser: this.createdBy === "user"
      });
      await this.#discardTerminalState({ retain: true });
      return {
        spaceId: this.spaceId,
        closedSpace: false,
        keptManagedLabels,
        closedManagedLabels: labelsToClose,
        preservedUnmanagedCount
      };
    });
  }
  /**
   * Close SDK-opened unmanaged tabs (blank anchors) that the space no longer
   * needs. A tab that is the last one in the space stays: closing it would
   * destroy the space the caller chose to keep. Returns the tabs left open.
   */
  async #closeAgentUnmanagedTabs(targetIds) {
    if (targetIds.length === 0) return [];
    const leftOpen = [];
    let live = new Set(
      (await this.#services.listTabs()).map((tab) => tab.targetId)
    );
    for (const targetId of targetIds) {
      if (!live.has(targetId)) continue;
      if (live.size <= 1) {
        leftOpen.push(targetId);
        continue;
      }
      const result = await this.#services.cdp("Target.closeTarget", {
        targetId
      });
      if (result?.success !== true) {
        throw new Error(`failed to close anchor tab ${targetId}`);
      }
      const disappeared = await waitForTargetToDisappear(
        this.#services,
        targetId,
        PAGE_CLOSE_CONFIRM_TIMEOUT_MS
      );
      if (!disappeared) {
        throw new Error(
          `anchor tab ${targetId} did not close within ${PAGE_CLOSE_CONFIRM_TIMEOUT_MS}ms`
        );
      }
      this.#services.invalidateSession(targetId);
      this.#services.pageRefs.clear(targetId);
      live = new Set(
        (await this.#services.listTabs()).map((tab) => tab.targetId)
      );
    }
    return leftOpen;
  }
  async [rollbackCreatedTaskSpaceToken]() {
    await this.#services.gate.withSpace(this.spaceId, async () => {
      await this.#services.closeTaskSpace();
      await this.#discardTerminalState();
    });
  }
  async #discardTerminalState(options = {}) {
    this.#finished = true;
    if (options.retain) {
      await this.#services.ledger.retainForUser(this.spaceId);
    } else {
      await this.#services.ledger.discard(this.spaceId);
    }
    this.#stopBackgroundPageDiscovery();
    clearSpacePageNotices(this.spaceId);
    clearSpaceHostNavigationTimeouts(
      this.#services.hostNavigationTimeouts,
      this.spaceId
    );
  }
  /**
   * Explain an unknown Page label in task-lifecycle terms: the same ledger miss
   * means "never created" during a task but "already ended" after finish().
   */
  async [describeMissingPageToken](label, error) {
    if (!(error instanceof Error) || error.message !== `page label not found: ${label}`) {
      return error;
    }
    if (this.#finished) {
      return new Error(
        `${error.message}. Task space ${taskSpaceLocatorText(this)} already finished, which ended its Page labels; do not use Pages after task.finish()`,
        { cause: error }
      );
    }
    if (this.ownership !== "agent") {
      return new Error(
        `${error.message}. Task space ${taskSpaceLocatorText(this)} is owned by the user; claim it with claimTaskSpace(${taskSpaceLocatorText(this)}) before using its Pages, and only when the user continues this task`,
        { cause: error }
      );
    }
    const labels = Object.keys(
      (await this.#services.ledger.read(this.id)).pages
    );
    return new Error(
      `${error.message}. Managed Pages in task space ${taskSpaceLocatorText(this)}: ${labels.join(", ") || "none"}. task.page(label) only refers to an existing Page; create one with await task.newPage()`,
      { cause: error }
    );
  }
  /** Send a Target or Browser domain command within this selected space. */
  async cdp(method, params = {}, options = {}) {
    assertCdpCall("TaskSpace.cdp", method, params, options);
    this[touchRoundToken]();
    if (!method.startsWith("Target.") && !method.startsWith("Browser.")) {
      throw new TypeError(
        "task.cdp only supports Target. and Browser. commands"
      );
    }
    return this.#sharedSpace(
      () => this.#services.cdp(method, params, void 0, options.timeout)
    );
  }
  /**
   * Compatibility for scripts written before every tab became a Page:
   * returns the Page for an existing tab. `as` names a label alias that
   * task.page() resolves in this process only.
   */
  async adopt(page, options = {}) {
    if (!options || typeof options !== "object" || Array.isArray(options) || Object.keys(options).some((key) => key !== "as") || options.as !== void 0 && typeof options.as !== "string") {
      throw new TypeError(
        "task.adopt expects (page, { as? }); adopt is no longer needed: every tab in a space you control is already a Page"
      );
    }
    if (isThenable(page)) {
      throw new TypeError("await the page before adopting");
    }
    if (!(page instanceof UnmanagedPage) && !(page instanceof Page)) {
      throw new TypeError(
        "task.adopt expects a Page from task.pages() or task.tabs()"
      );
    }
    if (page.spaceId !== this.id) {
      throw new Error(
        `page ${page.targetId ?? page.label} belongs to space ${page.spaceId}, not space ${this.id}`
      );
    }
    return this.#services.gate.withSpace(this.id, async () => {
      const { ledger, tabs } = await this.#reconcilePages();
      const targetId = page instanceof Page ? ledger.pages[page.label]?.targetId ?? page.targetId : page.targetId;
      if (!targetId || !tabs.some((tab) => tab.targetId === targetId)) {
        throw new Error(
          `page ${targetId ?? page.label} is no longer open`
        );
      }
      const label = labelForTarget(ledger, targetId);
      if (!label) {
        throw new Error(
          this.ownership === "agent" ? `tab ${targetId} is the SDK's blank anchor tab, not a Page; create one with await task.newPage()` : `task space ${taskSpaceLocatorText(this)} is not under Agent control, so its tabs are not Pages yet`
        );
      }
      if (options.as !== void 0 && options.as !== label) {
        if (/^p\d+$/.test(options.as) || ledger.usedLabels.includes(options.as)) {
          throw new Error(
            `task.adopt cannot use { as: ${JSON.stringify(options.as)} }: it is a Page label. Use ${label} instead`
          );
        }
        this.#legacyLabels.set(options.as, label);
      }
      deprecationNotice(
        "adopt",
        `task.adopt() is no longer needed: every tab in a space you control is already a Page (this one is ${label}). Use task.pages() or task.page("${label}").`
      );
      return new Page(this, label, this.#services, {
        label,
        ...ledger.pages[label]
      });
    });
  }
  /**
   * Compatibility for scripts written before every tab became a Page:
   * finish() never closes Pages of unknown origin, so there is nothing to
   * release. Returns the same Page.
   */
  async release(label) {
    return this.#services.gate.withSpace(this.id, async () => {
      await this.#reconcilePages();
      const resolved = this.#legacyLabels.get(label) ?? label;
      const entry = await this.#services.ledger.getPage(this.id, resolved);
      if (entry.openedBy === "agent") {
        throw new Error(
          `page ${label} was created by the agent; close it instead of releasing it`
        );
      }
      deprecationNotice(
        "release",
        "task.release() is no longer needed: finish() leaves Pages of user or unknown origin open."
      );
      return new Page(this, entry.label, this.#services, entry);
    });
  }
  async newPage(...args) {
    if (args.length > 0) {
      throw new TypeError("task.newPage does not accept arguments");
    }
    this[touchRoundToken]();
    return this.#services.gate.withSpace(this.id, async () => {
      const { ledger, tabs } = await this.#reconcilePages();
      if (budgetedPageCount(ledger) >= this.#services.pageBudget) {
        throw pageBudgetError(this, this.#services.pageBudget, ledger, tabs);
      }
      const targetId = await this.#services.createTab("about:blank");
      this.#services.setPreferredTarget(targetId);
      const existingManaged = Object.entries(ledger.pages).find(
        ([, page]) => page.targetId === targetId
      );
      if (existingManaged) {
        throw new Error(
          `task.newPage did not create a distinct tab; target ${targetId} is already page ${existingManaged[0]}`
        );
      }
      const existedBeforeCreate = tabs.some((tab) => tab.targetId === targetId);
      let entry;
      try {
        entry = await this.#services.ledger.addPage(this.id, targetId, {
          openedBy: "agent"
        });
      } catch (error) {
        if (!existedBeforeCreate) {
          await this.#services.cdp("Target.closeTarget", { targetId }).catch(() => {
          });
          this.#services.invalidateSession(targetId);
        }
        throw error;
      }
      addRoundStatusPage(this.id, {
        label: entry.label,
        title: "",
        targetId,
        openedBy: entry.openedBy,
        createdInTask: entry.createdInTask
      });
      await this.#services.ensureSession(targetId);
      return new Page(this, entry.label, this.#services, entry);
    });
  }
  async #reconcilePages(signal) {
    const before = typeof this.#services.ledger.read === "function" ? await this.#services.ledger.read(this.id) : void 0;
    signal?.throwIfAborted();
    const tabs = await this.#services.listTabs();
    signal?.throwIfAborted();
    const ledger = await this.#services.ledger.reconcile(
      this.id,
      tabs.map((tab) => tab.targetId),
      {
        assignLabels: this.ownership === "agent",
        blankTargetIds: blankTabIds(tabs),
        signal
      }
    );
    if (before) {
      const knownTargets = new Set(
        Object.values(before.pages).map((page) => page.targetId)
      );
      for (const [label, page] of Object.entries(ledger.pages)) {
        if (knownTargets.has(page.targetId) || !page.createdInTask) continue;
        const tab = tabs.find(
          (candidate) => candidate.targetId === page.targetId
        );
        recordDiscoveredPage(
          this.id,
          { label, ...page },
          labelForTarget(ledger, tab?.openerId),
          tab?.url
        );
      }
    }
    if (this.ownership === "agent") {
      recordRoundSpaceStatus(this.id, readyRoundStatus(ledger, tabs));
    }
    return { ledger, tabs };
  }
  async #adoptDiscoveredChildPage(ledger, tab) {
    const openerLabel = labelForTarget(ledger, tab.openerId);
    if (!openerLabel || labelForTarget(ledger, tab.targetId) || Object.hasOwn(ledger.unmanagedTargets, tab.targetId)) {
      return void 0;
    }
    try {
      const page = await this.#services.ledger.addPage(this.id, tab.targetId, {
        openedBy: "agent"
      });
      ledger.pages[page.label] = {
        targetId: page.targetId,
        openedBy: page.openedBy
      };
      recordDiscoveredPage(this.id, page, openerLabel, tab.url);
      return page;
    } catch {
      return void 0;
    }
  }
  #handleBrowserEvent(event) {
    if (event?.method === "Target.targetDestroyed") {
      const targetId = event.params?.targetId;
      if (typeof targetId === "string") {
        forgetPageNotice(this.id, targetId);
      }
      return;
    }
    if (event?.method === "Target.targetInfoChanged") {
      const info2 = event.params?.targetInfo;
      if (info2?.type === "page" && typeof info2.targetId === "string" && typeof info2.url === "string") {
        refreshUnhandledPageNotice(this.id, info2.targetId, info2.url);
      }
      return;
    }
    const info = event?.params?.targetInfo;
    if (event?.method !== "Target.targetCreated" || info?.type !== "page" || typeof info.targetId !== "string" || typeof info.openerId !== "string") {
      return;
    }
    void this.#services.gate.withSpace(
      this.id,
      async () => {
        const before = await this.#services.ledger.read(this.id);
        const tabs = await this.#services.listTabs();
        const tab = tabs.find(
          (candidate) => candidate.targetId === info.targetId
        );
        if (!tab) return;
        await this.#adoptDiscoveredChildPage(before, {
          ...tab,
          openerId: info.openerId,
          url: tab.url || info.url
        });
      },
      SHARED
    ).catch(() => {
    });
  }
  async #recoverExistingChildPages() {
    const ledger = await this.#services.ledger.read(this.id);
    const tabs = await this.#services.listTabs();
    for (const tab of tabs) {
      await this.#adoptDiscoveredChildPage(ledger, tab);
    }
  }
  #stopBackgroundPageDiscovery() {
    this.#stopBrowserEvents?.();
    this.#stopBrowserEvents = void 0;
  }
}
function openedElsewhere(openerId, opener) {
  return typeof openerId === "string" && openerId !== opener;
}
function readyRoundStatus(ledger, tabs) {
  const titles = new Map(tabs.map((tab) => [tab.targetId, tab.title || ""]));
  const urls = new Map(tabs.map((tab) => [tab.targetId, tab.url]));
  return {
    state: "ready",
    pages: sortPages(
      Object.entries(ledger.pages).filter(([, page]) => titles.has(page.targetId)).map(([label, page]) => ({
        label,
        title: titles.get(page.targetId),
        targetId: page.targetId,
        url: urls.get(page.targetId) || void 0,
        openedBy: page.openedBy,
        createdInTask: page.createdInTask
      }))
    )
  };
}
function labelForTarget(ledger, targetId) {
  if (typeof targetId !== "string") return void 0;
  return Object.entries(ledger.pages).find(
    ([, page]) => page.targetId === targetId
  )?.[0];
}
function recordDiscoveredPage(spaceId, page, openerLabel, url) {
  recordUnhandledPage({
    spaceId,
    targetId: page.targetId,
    label: page.label,
    openerLabel,
    url
  });
}
class UnmanagedPage {
  spaceId;
  targetId;
  openedBy;
  constructor(task, targetId, openedBy, token) {
    if (token !== unmanagedPageConstructorToken) {
      throw new TypeError(
        "UnmanagedPage handles can only be obtained from task.tabs()"
      );
    }
    this.spaceId = task.id;
    this.targetId = targetId;
    this.openedBy = openedBy;
    Object.freeze(this);
  }
}
class FileChooser {
  #services;
  #page;
  #event;
  #interception;
  #handled = false;
  constructor(services, armed, event) {
    this.#services = services;
    this.#page = armed.page;
    this.#interception = armed.interception;
    this.#event = event;
  }
  isMultiple() {
    return this.#event.mode === "selectMultiple";
  }
  async setFiles(path) {
    if (this.#handled) throw new Error("this file chooser was already handled");
    const files = normalizeFilePaths(path, "fileChooser.setFiles");
    this.#handled = true;
    try {
      await this.#services.gate.withPage(this.#page, async ({ sessionId }) => {
        await setFilesOnBackendNode(
          this.#services,
          sessionId,
          files,
          this.#event.backendNodeId
        );
      });
      return {};
    } catch (error) {
      if (isPageDialogOpenedError(error)) {
        return { dialog: error.dialog };
      }
      throw error;
    } finally {
      await this.#interception.dispose();
    }
  }
}
class Download {
  #pageHandle;
  #artifact;
  constructor(page, artifact) {
    this.#pageHandle = page;
    this.#artifact = artifact;
  }
  page() {
    return this.#pageHandle;
  }
  url() {
    return this.#artifact.url;
  }
  suggestedFilename() {
    return this.#artifact.suggestedFilename;
  }
  saveAs(path) {
    return this.#artifact.saveAs(path);
  }
  path() {
    return this.#artifact.path();
  }
  failure() {
    return this.#artifact.failure();
  }
  cancel() {
    return this.#artifact.cancel();
  }
  delete() {
    return this.#artifact.delete();
  }
}
class Page {
  label;
  spaceId;
  mouse;
  keyboard;
  #task;
  #services;
  #targetId;
  #openedBy;
  #pendingFileChooser;
  #pendingDownload;
  #activeDownload;
  constructor(task, label, services, entry) {
    this.label = label;
    this.spaceId = task.id;
    this.#task = task;
    this.#services = services;
    this.#targetId = entry?.targetId;
    this.#openedBy = entry?.openedBy;
    this.keyboard = new PageKeyboard(
      this.#services,
      (operation) => this.#runRawAction((sessionId) => operation(this.#services, sessionId)),
      (operation) => this.#runObservedAction(
        (sessionId) => operation(this.#services, sessionId)
      )
    );
    this.mouse = new PageMouse(
      (operation) => this.#runRawAction((sessionId) => operation(this.#services, sessionId)),
      (operation) => this.#runObservedAction(
        (sessionId) => operation(this.#services, sessionId)
      ),
      () => this.keyboard.modifierMask()
    );
  }
  get targetId() {
    return this.#targetId;
  }
  get openedBy() {
    return this.#openedBy;
  }
  async goto(url, options = {}) {
    assertUrl(url);
    validatePublicApiOptions("Page.goto", options);
    const timeoutMs = options.timeout ?? 15e3;
    const waitUntil = options.waitUntil ?? "load";
    const startedAt = this.#services.now();
    const page = await this.#resolve();
    const deadline = startedAt + timeoutMs;
    const host = navigationTimeoutHost(url);
    try {
      const { receipt } = await this.#runActionBoundary(
        page,
        async (sessionId) => {
          await navigateInPage(this.#services, sessionId, url, {
            referer: options.referer,
            timeoutMs,
            waitUntil,
            deadline,
            startedAt
          });
        },
        { inputAction: false, sessionTimeoutMs: timeoutMs }
      );
      if (host) {
        clearHostNavigationTimeout(
          this.#services.hostNavigationTimeouts,
          this.spaceId,
          host
        );
      }
      return receipt;
    } catch (error) {
      if (host && error instanceof PageNavigationTimeoutError && error.navigateSent !== false) {
        const count = recordHostNavigationTimeout(
          this.#services.hostNavigationTimeouts,
          this.spaceId,
          host
        );
        if (count >= REPEATED_HOST_TIMEOUT_THRESHOLD) {
          error.message += ` ${host} has timed out ${count} times in a row; try another source or report the site as unavailable instead of retrying.`;
        }
      }
      throw error;
    }
  }
  async reload(options = {}) {
    validatePublicApiOptions("Page.reload", options);
    const timeoutMs = options.timeout ?? 15e3;
    const waitUntil = options.waitUntil ?? "load";
    const page = await this.#resolve();
    const deadline = this.#services.now() + timeoutMs;
    const { receipt } = await this.#runActionBoundary(
      page,
      async (sessionId) => {
        await reloadInPage(this.#services, sessionId, {
          timeoutMs,
          waitUntil,
          deadline
        });
      },
      { inputAction: false, sessionTimeoutMs: timeoutMs }
    );
    return receipt;
  }
  async snapshot(options = {}) {
    validatePublicApiOptions("Page.snapshot", options);
    const rootRefId = options.scope === "subtree" && options.root !== void 0 ? parseRef(options.root) : void 0;
    if (options.scope === "subtree" && options.root === void 0) {
      throw pageSnapshotOptionsError(
        "page.snapshot subtree scope requires root to be a snapshot ref such as @21 or a unique locator"
      );
    }
    if (options.scope !== "subtree" && options.root !== void 0) {
      throw pageSnapshotOptionsError(
        "page.snapshot root is only supported when scope is subtree"
      );
    }
    if (options.root !== void 0 && options.root.trim().length === 0) {
      throw pageSnapshotOptionsError(
        "page.snapshot root must be a non-empty snapshot ref or locator"
      );
    }
    const page = await this.#resolve("snapshot");
    return this.#withPage(page, async ({ sessionId }) => {
      await this.#activate(page.targetId);
      let root;
      let rootFrameId;
      let rootContext;
      if (rootRefId) {
        const { refMap: refs } = await this.#refMapForAction(
          page,
          sessionId,
          [options.root],
          "snapshot"
        );
        const entry = refs.get(rootRefId);
        if (!entry) {
          throw new ElementResolutionError(
            `Unknown ref: ${options.root}`,
            "permanent"
          );
        }
        root = entry.backendNodeId;
        if (entry.frameId && entry.frameProvenance === "frame" && entry.frameId !== page.targetId) {
          rootFrameId = entry.frameId;
        }
        rootContext = {
          ...entry.frameId ? { frameId: entry.frameId } : {},
          ...entry.frameProvenance ? { frameProvenance: entry.frameProvenance } : {}
        };
      }
      const { root: _root, ...snapshotOptions } = options;
      const snapshotScope = options.scope ?? "only_within_viewport";
      let lostFrame;
      const resolveLocatorRoot = async (iframeSessions2) => {
        lostFrame = void 0;
        const resolved = await resolveElementBackendNode(
          {
            sendRaw: (method, params = {}, targetSessionId) => {
              const request = this.#services.cdp(
                method,
                params,
                targetSessionId
              );
              const id = params.frameId;
              if (typeof id !== "string" || !iframeSessions2.has(id))
                return request;
              return request.catch((error) => {
                if (isFrameLifecycleError(error)) lostFrame = { id, error };
                throw error;
              });
            }
          },
          sessionId,
          options.root,
          iframeSessions2
        );
        root = resolved.backendNodeId;
        rootFrameId = resolved.frameId && resolved.frameId !== page.targetId ? resolved.frameId : void 0;
        rootContext = resolved.frameId ? { frameId: resolved.frameId, frameProvenance: "frame" } : { frameProvenance: "page" };
      };
      const capture = () => this.#services.snapshot(
        {
          ...snapshotOptions,
          ...root === void 0 ? {} : { root },
          ...rootFrameId === void 0 ? {} : { frameId: rootFrameId },
          scope: snapshotScope,
          includeActionMarks: options.includeActionMarks ?? true,
          includeStableLocator: options.includeStableLocator ?? true
        },
        { targetId: page.targetId }
      );
      let { documents, iframeSessions } = await this.#pageDocuments(
        page,
        sessionId
      );
      let result;
      let invalidated = false;
      let stored;
      for (let attempt = 0; ; attempt += 1) {
        const beforeDocuments = documents;
        if (!rootRefId && options.root !== void 0) {
          try {
            await resolveLocatorRoot(iframeSessions);
          } catch (error) {
            if (!lostFrame || lostFrame.error !== error || attempt >= SNAPSHOT_DOCUMENT_CHANGE_RETRIES)
              throw error;
            const next = await this.#pageDocuments(page, sessionId);
            if (next.iframeSessions.get(lostFrame.id) === iframeSessions.get(lostFrame.id))
              throw error;
            ({ documents, iframeSessions } = next);
            continue;
          }
        }
        result = await capture();
        ({ documents, iframeSessions } = await this.#pageDocuments(
          page,
          sessionId
        ));
        if (rootRefId) {
          stored = await this.#loadRefs(page, "snapshot");
          const registry = this.#services.pageRefs;
          invalidated = registry.invalidateChangedDocuments(
            page.targetId,
            documents
          );
          const current = registry.forTarget(page.targetId).get(rootRefId);
          if (!current || current.backendNodeId !== root || current.frameId !== rootContext?.frameId) {
            throw new ElementResolutionError(
              `Stale ref: @${rootRefId}; take a new snapshot`,
              "permanent"
            );
          }
        }
        const rootChanged = !rootRefId && options.root !== void 0 && (!pageRefDocumentId(rootContext ?? {}, documents) || pageRefDocumentId(rootContext ?? {}, documents) !== pageRefDocumentId(rootContext ?? {}, beforeDocuments));
        const changed = rootChanged || (result?.refs || []).some((ref) => {
          const documentId = pageRefDocumentId(ref, documents);
          return !documentId || documentId !== pageRefDocumentId(ref, beforeDocuments);
        });
        if (!changed) break;
        if (attempt >= SNAPSHOT_DOCUMENT_CHANGE_RETRIES) {
          throw new ElementResolutionError(
            "Page changed during snapshot; take a new snapshot",
            "transient"
          );
        }
      }
      let capturedRoot;
      for (const ref of result?.refs || []) {
        ref.documentId = pageRefDocumentId(ref, documents);
        if (rootRefId && ref.backendNodeId === root && ref.frameId === rootContext?.frameId)
          capturedRoot = ref;
      }
      if (!stored) {
        stored = await this.#loadRefs(page, "snapshot");
        invalidated = this.#services.pageRefs.invalidateChangedDocuments(
          page.targetId,
          documents
        );
      }
      await this.#registerSnapshotRefs(
        page,
        result,
        snapshotScope === "full_page",
        invalidated,
        stored
      );
      if (capturedRoot && String(capturedRoot.refId) !== rootRefId) {
        throw new ElementResolutionError(
          `Stale ref: @${rootRefId}; take a new snapshot`,
          "permanent"
        );
      }
      const content = result?.content || "";
      return `${await this.#snapshotHeader(page)}
${content}`;
    });
  }
  async url() {
    return this.#evaluate("location.href", false);
  }
  waitForURL(expected, options = {}) {
    const pending = (async () => {
      validatePublicApiOptions("Page.waitForURL", options);
      const page = await this.#resolve();
      return this.#sharedPage(
        page,
        ({ sessionId }) => waitForURLInPage(this.#services, sessionId, expected, options, {
          interrupt: (lastUrl, matches) => matchingPopupWaitError(this.spaceId, this.label, lastUrl, matches)
        })
      );
    })();
    pending.catch(() => {
    });
    return pending;
  }
  /** Wait for the next popup or download started by this Page. */
  waitForEvent(event, options = {}) {
    if (event !== "popup" && event !== "download") {
      throw new TypeError(
        "page.waitForEvent only supports the popup and download events"
      );
    }
    validatePublicApiOptions("Page.waitForEvent", options);
    const timeoutMs = options.timeout ?? 1e4;
    if (event === "download") return this.#waitForDownload(timeoutMs);
    const pending = new Promise((resolve, reject) => {
      let settled = false;
      let timer;
      const finish = (operation) => {
        if (settled) return;
        settled = true;
        unsubscribe();
        unregister();
        if (timer) clearTimeout(timer);
        operation();
      };
      const onNotice = (notice) => {
        if (notice.spaceId !== this.spaceId || notice.openerLabel !== this.label) {
          return;
        }
        finish(() => {
          markPageObserved(notice.spaceId, notice.targetId);
          resolve(this.#task.page(notice.label));
        });
      };
      const unsubscribe = subscribeUnhandledPageNotices(onNotice);
      const unregister = onAmbientCleanup(
        () => finish(() => reject(new Error("the site plugin was cancelled")))
      );
      timer = setTimeout(() => {
        finish(
          () => reject(
            new Error(
              `page.waitForEvent("popup") timed out after ${timeoutMs}ms`
            )
          )
        );
      }, timeoutMs);
      if (!settled) {
        void this.#resolve().catch((error) => finish(() => reject(error)));
      }
    });
    pending.catch(() => {
    });
    return pending;
  }
  #waitForDownload(timeoutMs) {
    if (this.#pendingDownload || this.#activeDownload) {
      throw new Error("this Page already has an active download wait");
    }
    const pending = {
      arm: (async () => {
        const page = await this.#resolve();
        return this.#services.gate.withPage(page, async ({ sessionId }) => {
          const interception = this.#services.prepareDownload(page.targetId, {
            timeoutMs
          });
          try {
            await interception.ready(sessionId);
            return { page, interception };
          } catch (error) {
            await interception.dispose(asError(error));
            throw error;
          }
        });
      })()
    };
    this.#pendingDownload = pending;
    const waited = (async () => {
      let armed;
      try {
        armed = await pending.arm;
        const artifact = await armed.interception.event;
        const active = artifact.finished.finally(() => {
          if (this.#activeDownload === active) {
            this.#activeDownload = void 0;
          }
        });
        this.#activeDownload = active;
        void active.catch(() => {
        });
        return new Download(this, artifact);
      } catch (error) {
        if (armed) await armed.interception.dispose(asError(error));
        throw error;
      } finally {
        if (this.#pendingDownload === pending) {
          this.#pendingDownload = void 0;
        }
      }
    })();
    waited.catch(() => {
    });
    return waited;
  }
  /** Wait without activating this Page or occupying the native operation gate. */
  async waitForTimeout(timeout) {
    if (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout < 0) {
      throw new TypeError(
        "page.waitForTimeout requires a non-negative number of milliseconds"
      );
    }
    await this.#resolve();
    await this.#services.sleep(timeout);
  }
  async title() {
    return this.#evaluate("document.title", false);
  }
  async info() {
    const page = await this.#resolve();
    return this.#withSharedPage(page, async ({ sessionId }) => {
      const dialog = this.#services.pendingDialog(sessionId);
      if (dialog) return { dialog };
      return evaluateInSession(
        this.#services,
        sessionId,
        "({url:location.href,title:document.title,w:innerWidth,h:innerHeight,sx:scrollX,sy:scrollY,pw:document.documentElement.scrollWidth,ph:document.documentElement.scrollHeight})",
        false
      );
    });
  }
  /** Accept the JavaScript dialog currently blocking this Page, if any. */
  async acceptDialog(promptText) {
    if (promptText !== void 0 && typeof promptText !== "string") {
      throw new TypeError("page.acceptDialog promptText must be a string");
    }
    return this.#handleJavaScriptDialog(true, promptText);
  }
  /** Dismiss the JavaScript dialog currently blocking this Page, if any. */
  async dismissDialog() {
    return this.#handleJavaScriptDialog(false);
  }
  async evaluate(expression, argument) {
    const hasArgument = arguments.length >= 2;
    return this.#evaluate(expression, hasArgument, argument, true);
  }
  /**
   * Wait until a Page expression returns a truthy value. Resolves to `true`,
   * not that value, and throws on timeout; read Page state afterwards with
   * `page.evaluate()`.
   */
  async waitForFunction(expression, argument, options = {}) {
    if (arguments.length === 2 && typeof expression === "function" && expression.length === 0 && looksLikeWaitForFunctionOptions(argument)) {
      const signature = publicApiEntry("Page.waitForFunction")?.signature;
      throw new TypeError(
        `page.waitForFunction options are the third argument; pass undefined when omitting the callback argument. Expected: ${signature}`
      );
    }
    validatePublicApiOptions("Page.waitForFunction", options);
    const hasArgument = arguments.length >= 2 && argument !== void 0;
    const serializedArgument = validateEvaluateInput(
      "page.waitForFunction",
      expression,
      hasArgument,
      argument
    );
    const timeoutMs = options.timeout ?? 1e4;
    const pollingMs = options.polling ?? 100;
    const source = waitForFunctionExpression(
      expression,
      hasArgument,
      serializedArgument
    );
    const page = await this.#resolve();
    return this.#sharedPage(page, async ({ sessionId }) => {
      await this.#activate(page.targetId);
      const deadline = this.#services.now() + timeoutMs;
      let lastUrl = "";
      let lastTitle = "";
      try {
        while (this.#services.now() <= deadline) {
          const remaining = Math.max(1, deadline - this.#services.now());
          const executionTimeoutMs = remaining;
          const transportTimeoutMs = remaining + WAIT_FOR_FUNCTION_TRANSPORT_GRACE_MS;
          const evaluationStartedAt = this.#services.now();
          try {
            let response;
            try {
              response = await this.#services.cdp(
                "Runtime.evaluate",
                {
                  expression: source,
                  returnByValue: true,
                  awaitPromise: true,
                  timeout: executionTimeoutMs
                },
                sessionId,
                transportTimeoutMs
              );
            } catch (error) {
              throw normalizeProtocolExecutionTimeout(
                error,
                this.#services.now() - evaluationStartedAt,
                executionTimeoutMs
              );
            }
            const state2 = runtimeValue(response, source);
            if (isWaitForFunctionState(state2)) {
              lastUrl = state2.url;
              lastTitle = state2.title;
              if (state2.matched) return true;
            }
          } catch (error) {
            if (isEvaluationExecutionDeadlineError(error)) {
              break;
            }
            if (isRuntimeEvaluateTransportTimeout(error)) {
              throw await recoverPageEvaluationTimeout(
                this.#services,
                sessionId,
                "page.waitForFunction",
                timeoutMs,
                this.label
              );
            }
            if (!isRetryablePageEvaluationError(error)) {
              throw enrichPageCallbackReferenceError(
                error,
                "page.waitForFunction"
              );
            }
            if (this.#services.now() >= deadline) break;
          }
          const waitMs = deadline - this.#services.now();
          if (waitMs <= 0) break;
          await this.#services.sleep(Math.min(pollingMs, waitMs));
        }
      } finally {
        await this.#invalidateRefs(page);
      }
      throw waitForFunctionTimeoutError(
        this.spaceId,
        this.label,
        timeoutMs,
        lastUrl,
        lastTitle
      );
    });
  }
  /**
   * Run window.fetch inside this Page and return a CDP-serializable response.
   * Relative URLs, cookies, and service workers use the addressed document's
   * browser context. Browser CORS still applies.
   */
  async fetch(url, options = {}) {
    assertUrl(url);
    const { payload, saveAs } = pageFetchPayload(url, options);
    const page = await this.#resolve();
    return this.#withSharedPage(page, async ({ sessionId }) => {
      await this.#activate(page.targetId);
      const response = await evaluateInSession(
        this.#services,
        sessionId,
        fetchInPage,
        true,
        payload,
        payload.timeoutMs + 1e3
      );
      if ("fetchError" in response) {
        throw new Error(response.fetchError);
      }
      if (!saveAs) return response;
      if (typeof response.bodyBase64 !== "string") {
        throw new Error("page.fetch received no binary response body");
      }
      await mkdir(dirname(saveAs), { recursive: true });
      await writeFile(saveAs, Buffer.from(response.bodyBase64, "base64"));
      const { bodyBase64: _bodyBase64, ...metadata } = response;
      return { ...metadata, savedPath: saveAs };
    });
  }
  /** Send one CDP command through this Page's target session. */
  async cdp(method, params = {}, options = {}) {
    assertCdpCall("Page.cdp", method, params, options);
    const page = await this.#resolve();
    return this.#services.gate.withPage(
      page,
      async ({ sessionId }) => {
        if (method !== "Page.handleJavaScriptDialog") {
          await this.#activate(page.targetId);
        }
        try {
          return await this.#services.cdp(
            method,
            params,
            sessionId,
            options.timeout
          );
        } finally {
          await this.#invalidateRefs(page);
        }
      },
      // Raw input events need the space to themselves like other input.
      { mode: method.startsWith("Input.") ? "exclusive" : "shared" }
    );
  }
  async waitForSelector(selector, options = {}) {
    validatePublicApiOptions("Page.waitForSelector", options);
    const page = await this.#resolve();
    return this.#sharedPage(page, async ({ sessionId }) => {
      await this.#activate(page.targetId);
      const { refMap } = await this.#refMapForAction(page, sessionId, [
        selector
      ]);
      return waitForSelectorInPage(
        this.#services,
        sessionId,
        refMap,
        selector,
        options,
        (timeoutMs) => this.#frameSessions(page, timeoutMs)
      );
    });
  }
  async waitForLoadState(state2 = "load", options = {}) {
    let loadState;
    if (typeof state2 === "object") {
      const { state: named = "load", ...rest } = state2 ?? {};
      options = { ...rest, ...options };
      loadState = named;
    } else {
      loadState = state2;
    }
    validatePublicApiOptions("Page.waitForLoadState", options);
    const page = await this.#resolve();
    return this.#sharedPage(page, async ({ sessionId }) => {
      await this.#activate(page.targetId);
      try {
        await waitForLoadStateInPage(
          this.#services,
          sessionId,
          loadState,
          options
        );
      } finally {
        await this.#invalidateRefs(page);
      }
    });
  }
  /** Drain only CDP events routed to this Page session. */
  async events() {
    const page = await this.#resolve();
    return this.#sharedPage(
      page,
      ({ sessionId }) => this.#services.drainEvents(sessionId)
    );
  }
  async screenshot(options = {}) {
    validatePublicApiOptions("Page.screenshot", options);
    const { path, fullPage, ...captureOptions } = options;
    if (path !== void 0) {
      assertAbsoluteFilePath(path, "page.screenshot path");
    }
    const page = await this.#resolve();
    return this.#withPage(page, async ({ sessionId }) => {
      await this.#activate(page.targetId);
      return this.#services.screenshot(
        path,
        fullPage === void 0 ? captureOptions : { ...captureOptions, full: fullPage },
        sessionId
      );
    });
  }
  async click(selector, options = {}) {
    validatePublicApiOptions("Page.click", options);
    return this.#runAction(
      selector,
      (sessionId, refMap, iframeSessions, services) => clickInPage(
        services,
        sessionId,
        refMap,
        selector,
        options,
        this.keyboard.modifierMask(),
        iframeSessions
      ),
      {
        actionName: "page.click",
        guardFileChooser: true,
        timeout: options.timeout
      }
    );
  }
  async dblclick(selector, options = {}) {
    validatePublicApiOptions("Page.dblclick", options);
    return this.#runAction(
      selector,
      (sessionId, refMap, iframeSessions, services) => clickInPage(
        services,
        sessionId,
        refMap,
        selector,
        { ...options, clickCount: 2 },
        this.keyboard.modifierMask(),
        iframeSessions
      ),
      {
        actionName: "page.dblclick",
        guardFileChooser: true,
        timeout: options.timeout
      }
    );
  }
  async hover(selector, options = {}) {
    validatePublicApiOptions("Page.hover", options);
    return this.#runAction(
      selector,
      (sessionId, refMap, iframeSessions, services) => hoverInPage(
        services,
        sessionId,
        refMap,
        selector,
        options,
        this.keyboard.modifierMask(),
        iframeSessions
      ),
      { actionName: "page.hover", timeout: options.timeout }
    );
  }
  async dragAndDrop(sourceSelector, targetSelector, options = {}) {
    validatePublicApiOptions("Page.dragAndDrop", options);
    return this.#runAction(
      [sourceSelector, targetSelector],
      (sessionId, refMap, iframeSessions, services) => dragAndDropInPage(
        services,
        sessionId,
        refMap,
        sourceSelector,
        targetSelector,
        options,
        this.keyboard.modifierMask(),
        iframeSessions
      ),
      { actionName: "page.dragAndDrop", timeout: options.timeout }
    );
  }
  async fill(selector, value, options = {}) {
    validatePublicApiOptions("Page.fill", options);
    return this.#runAction(
      selector,
      (sessionId, refMap, iframeSessions, services) => fillInPage(
        services,
        sessionId,
        refMap,
        selector,
        value,
        options,
        iframeSessions
      ),
      { actionName: "page.fill", timeout: options.timeout }
    );
  }
  async selectOption(selector, valueOrValues, options = {}) {
    validatePublicApiOptions("Page.selectOption", options);
    const choices = valueOrValues === null ? [] : Array.isArray(valueOrValues) ? valueOrValues : [valueOrValues];
    choices.forEach(validateSelectOptionChoice);
    const timeoutMs = options.timeout ?? DEFAULT_PAGE_ACTION_TIMEOUT_MS;
    const page = await this.#resolve();
    return this.#runInputBoundary(
      page,
      (sessionId) => this.#retryElementAction(
        "page.selectOption",
        timeoutMs,
        sessionId,
        (remainingMs) => this.#resolveActionTargets(page, sessionId, remainingMs, selector),
        ({ refMap, iframeSessions }, services) => selectOptionInPage(
          services,
          sessionId,
          refMap,
          selector,
          choices,
          iframeSessions
        )
      )
    );
  }
  async focus(selector, options = {}) {
    validatePublicApiOptions("Page.focus", options);
    return this.#runAction(
      selector,
      (sessionId, refMap, iframeSessions, services) => focusInPage(services, sessionId, refMap, selector, iframeSessions),
      { actionName: "page.focus", timeout: options.timeout }
    );
  }
  async press(selector, chord, options = {}) {
    validatePublicApiOptions("Page.press", options);
    const { timeout, ...pressOptions } = options;
    return this.#runAction(
      selector,
      async (sessionId, refMap, iframeSessions, services) => {
        await focusInPage(
          services,
          sessionId,
          refMap,
          selector,
          iframeSessions
        );
        await this.keyboard.pressInSession(sessionId, chord, pressOptions);
      },
      {
        actionName: "page.press",
        guardFileChooser: true,
        timeout
      }
    );
  }
  async setInputFiles(selector, path) {
    return this.#runAction(
      selector,
      (sessionId, refMap, iframeSessions, services) => setInputFilesInPage(
        services,
        sessionId,
        refMap,
        selector,
        path,
        iframeSessions
      ),
      { actionName: "page.setInputFiles" }
    );
  }
  waitForFileChooser(options = {}) {
    validatePublicApiOptions("Page.waitForFileChooser", options);
    const timeoutMs = options.timeout ?? 1e4;
    if (this.#pendingFileChooser) {
      throw new Error("this Page is already waiting for a file chooser");
    }
    const pending = {
      arm: (async () => {
        const page = await this.#resolve();
        return this.#services.gate.withPage(page, async ({ sessionId }) => {
          await this.#activate(page.targetId);
          const interception = this.#services.prepareFileChooser(sessionId, {
            timeoutMs,
            cancel: false
          });
          await interception.ready;
          return { page, interception };
        });
      })()
    };
    this.#pendingFileChooser = pending;
    return (async () => {
      let armed;
      try {
        armed = await pending.arm;
        const event = await armed.interception.event;
        return new FileChooser(this.#services, armed, event);
      } catch (error) {
        if (armed) await armed.interception.dispose(asError(error));
        throw error;
      } finally {
        if (this.#pendingFileChooser === pending) {
          this.#pendingFileChooser = void 0;
        }
      }
    })();
  }
  /**
   * Run a site plugin command with this Page as its default Page. The plugin
   * gets the same helpers as an Agent script; see plugins().
   */
  async runPlugin(ref, args, options) {
    return pluginRunner()(this, this.#task, ref, args, options);
  }
  async close() {
    const page = await this.#resolve();
    await this.#services.gate.withSpace(this.spaceId, async () => {
      const tabs = await this.#services.listTabs();
      const live = tabs.some((tab) => tab.targetId === page.targetId);
      if (!live) {
        await this.#services.ledger.closePage(this.spaceId, this.label);
        this.#services.pageRefs.clear(page.targetId);
        throw new Error(`page ${this.label} was closed`);
      }
      if (tabs.length <= 1) {
        const anchorTargetId = await this.#services.createTab("about:blank");
        try {
          await this.#services.ledger.keepUnmanaged(
            this.spaceId,
            anchorTargetId,
            "agent"
          );
        } catch (error) {
          await this.#services.cdp("Target.closeTarget", { targetId: anchorTargetId }).catch(() => {
          });
          throw error;
        }
      }
      const result = await this.#services.cdp("Target.closeTarget", {
        targetId: page.targetId
      });
      if (result?.success !== true) {
        throw new Error(`failed to close page ${this.label}`);
      }
      const disappeared = await waitForTargetToDisappear(
        this.#services,
        page.targetId,
        PAGE_CLOSE_CONFIRM_TIMEOUT_MS
      );
      if (!disappeared) {
        throw new Error(
          `page ${this.label} did not close within ${PAGE_CLOSE_CONFIRM_TIMEOUT_MS}ms`
        );
      }
      this.#services.invalidateSession(page.targetId);
      this.#services.pageRefs.clear(page.targetId);
      await this.#services.ledger.closePage(this.spaceId, this.label);
      removeRoundStatusPage(this.spaceId, this.label);
    });
  }
  async #resolve(mode) {
    if (this.#task[finishedTaskToken]) {
      throw new Error(
        `page ${this.label}: task space ${taskSpaceLocatorText(this.#task)} already finished; do not use Pages after task.finish(). To continue, claim the space again and use the same label`
      );
    }
    this.#task[touchRoundToken]();
    const entry = await this.#services.ledger.getPage(this.spaceId, this.label, mode).catch(async (error) => {
      throw await this.#task[describeMissingPageToken](this.label, error);
    });
    this.#targetId = entry.targetId;
    this.#openedBy = entry.openedBy;
    markPageObserved(this.spaceId, entry.targetId);
    notifyPageTouched(this, this.#task);
    return { spaceId: this.spaceId, targetId: entry.targetId };
  }
  async #evaluate(expression, hasArgument, argument, activate = false) {
    const serializedArgument = validateEvaluateInput(
      "page.evaluate",
      expression,
      hasArgument,
      argument
    );
    const page = await this.#resolve();
    return this.#sharedPage(page, async ({ sessionId }) => {
      if (activate) await this.#activate(page.targetId);
      try {
        return await evaluateInSession(
          this.#services,
          sessionId,
          expression,
          hasArgument,
          serializedArgument,
          pageEvaluateTransportTimeoutMs(),
          pageEvaluateExecutionTimeoutMs()
        );
      } catch (error) {
        if (isEvaluationExecutionDeadlineError(error)) {
          throw evaluationExecutionDeadlineError(
            "page.evaluate",
            pageEvaluateExecutionTimeoutMs()
          );
        }
        if (isRuntimeEvaluateTransportTimeout(error)) {
          throw await recoverPageEvaluationTimeout(
            this.#services,
            sessionId,
            "page.evaluate",
            pageEvaluateTransportTimeoutMs(),
            this.label
          );
        }
        if (typeof expression === "function") {
          throw enrichPageCallbackReferenceError(error, "page.evaluate");
        }
        throw error;
      }
    });
  }
  async #runAction(selector, operation, options = {}) {
    const page = await this.#resolve();
    const selectors = Array.isArray(selector) ? selector : [selector];
    const timeoutMs = options.timeout ?? DEFAULT_PAGE_ACTION_TIMEOUT_MS;
    const actionName = options.actionName ?? "page action";
    const { receipt } = await this.#runActionBoundary(
      page,
      (sessionId) => this.#retryElementAction(
        actionName,
        timeoutMs,
        sessionId,
        (remainingMs) => this.#resolveActionTargets(
          page,
          sessionId,
          remainingMs,
          ...selectors
        ),
        ({ refMap, iframeSessions, recheckRow }, services) => operation(
          sessionId,
          refMap,
          iframeSessions,
          recheckRow ? { ...services, recheckRow } : services
        )
      ),
      { guardFileChooser: options.guardFileChooser }
    );
    return receipt;
  }
  async #resolveActionTargets(page, sessionId, remainingMs, ...selectors) {
    const { refMap, stored } = await this.#refMapForAction(
      page,
      sessionId,
      selectors
    );
    const iframeSessions = await this.#frameSessions(
      page,
      Math.max(1, remainingMs)
    );
    const checks = [];
    for (const selector of selectors) {
      const id = parseRef(selector);
      if (!id) continue;
      const saved = refMap.get(id);
      if (!saved?.rowContext) continue;
      const rowContext = saved.rowContext;
      checks.push(async () => {
        const check = saved.frameProvenance === "unknown" ? void 0 : await this.#services.snapshot({
          scope: "subtree",
          targetId: page.targetId,
          root: saved.backendNodeId,
          frameId: saved.frameId ?? "",
          expectedRowContext: rowContext,
          includeStableLocator: false
        });
        if (check?.rowMatches === true) return;
        if (check?.rowMatches === false && stored) {
          this.#services.pageRefs.retireRow(page.targetId, id);
          await this.#saveRefs(stored);
        }
        throw new ElementResolutionError(
          `Stale ref: @${id}; take a new snapshot`,
          "permanent"
        );
      });
    }
    if (!checks.length) return { refMap, iframeSessions };
    const recheckRow = async () => {
      for (const check of checks) await check();
    };
    await recheckRow();
    return { refMap, iframeSessions, recheckRow };
  }
  /**
   * Report how long the page has been idle when an action target is missing.
   * Returns null while the page is still loading, mutating, fetching, or
   * hidden (throttled timers), or when the runtime cannot observe network
   * activity, so the action keeps waiting for its full timeout in every
   * uncertain case.
   */
  async #idleWithoutTarget(sessionId) {
    let sessions;
    try {
      sessions = await this.#services.pageNetworkSessions(
        sessionId,
        MISSING_TARGET_PROBE_TIMEOUT_MS
      );
    } catch {
      return null;
    }
    const network = this.#services.networkActivity(sessions);
    if (!network.tracking || network.inflight > 0) return null;
    if (this.#services.now() - network.lastActivityAt < MISSING_TARGET_IDLE_MS) {
      return null;
    }
    let probe;
    try {
      const response = await this.#services.cdp(
        "Runtime.evaluate",
        { expression: DOM_ACTIVITY_PROBE, returnByValue: true },
        sessionId,
        MISSING_TARGET_PROBE_TIMEOUT_MS
      );
      probe = runtimeValue(response, DOM_ACTIVITY_PROBE);
    } catch {
      return null;
    }
    if (!probe || probe.readyState !== "complete" || !probe.visible || probe.framesLoading || typeof probe.idleMs !== "number" || probe.idleMs < MISSING_TARGET_IDLE_MS) {
      return null;
    }
    return { idleMs: Math.round(probe.idleMs) };
  }
  /**
   * Services whose CDP transport reports the first `Input.*` command and
   * which carry the action deadline into the driver's scroll loops.
   */
  #inputTrackingServices(deadline, onInput) {
    const services = this.#services;
    return {
      ...services,
      actionDeadline: deadline,
      cdp(method, params, sessionId, timeoutMs) {
        if (method.startsWith("Input.")) onInput();
        return services.cdp(method, params, sessionId, timeoutMs);
      }
    };
  }
  /**
   * Retry an element action until its deadline. Until the first `Input.*`
   * command reaches the page, failures may include a vanished frame or a lost
   * iframe session and are retried after rediscovering frames. Once input was
   * dispatched only element-state transients are retried, so a gesture that
   * already reached the page is never dispatched twice.
   */
  async #retryElementAction(actionName, timeoutMs, pageSessionId, prepare, perform) {
    const startedAt = this.#services.now();
    const deadline = startedAt + timeoutMs;
    let lastBlocker;
    while (true) {
      let inputDispatched = false;
      const services = this.#inputTrackingServices(deadline, () => {
        inputDispatched = true;
      });
      try {
        const prepared = await prepare(deadline - this.#services.now());
        return await perform(prepared, services);
      } catch (error) {
        const remainingMs = deadline - this.#services.now();
        const exhausted = !inputDispatched && isCdpRequestTimeoutError(error) && remainingMs <= 0;
        const retryable = inputDispatched ? isRetryableElementStateError(error) : isRetryableResolutionError(error, pageSessionId);
        if (!retryable && !exhausted) throw error;
        if (!inputDispatched && isNoMatchResolutionError(error) && this.#services.now() - startedAt >= MISSING_TARGET_IDLE_MS) {
          const idle = await this.#idleWithoutTarget(pageSessionId);
          if (idle) {
            throw new ElementResolutionError(
              `${actionName} failed: ${error.message}. The page has been idle for ${idle.idleMs}ms with no DOM changes and no network requests in flight, so the target is not about to appear. Check the selector against a fresh snapshot, or use page.waitForSelector() when the element is expected later.`,
              "permanent"
            );
          }
        }
        if (remainingMs <= 0) {
          const blocker = exhausted && lastBlocker ? lastBlocker : error;
          const elapsedMs = this.#services.now() - startedAt;
          throw new ElementResolutionError(
            `${actionName} timed out after ${elapsedMs}ms: ${blocker.message}`,
            "transient"
          );
        }
        lastBlocker = error;
        await this.#services.sleep(
          Math.min(PAGE_ACTION_RESOLUTION_RETRY_MS, remainingMs)
        );
      }
    }
  }
  async #runRawAction(operation) {
    const page = await this.#resolve();
    try {
      await this.#runInputBoundary(page, operation);
    } catch (error) {
      if (isPageDialogOpenedError(error)) return;
      throw error;
    }
  }
  async #runObservedAction(operation) {
    const page = await this.#resolve();
    const { receipt } = await this.#runActionBoundary(page, operation, {
      guardFileChooser: true
    });
    return receipt;
  }
  async #handleJavaScriptDialog(accept, promptText) {
    const page = await this.#resolve();
    return this.#services.gate.withPage(page, async ({ sessionId }) => {
      try {
        await this.#services.cdp(
          "Page.handleJavaScriptDialog",
          {
            accept,
            ...promptText === void 0 ? {} : { promptText }
          },
          sessionId
        );
        await this.#invalidateRefs(page);
        return true;
      } catch (error) {
        if (isNoJavaScriptDialogError(error)) return false;
        throw error;
      }
    });
  }
  async #runInputBoundary(page, operation) {
    return this.#withPage(page, async ({ sessionId }) => {
      await this.#activate(page.targetId);
      return operation(sessionId);
    });
  }
  async #runActionBoundary(page, operation, {
    guardFileChooser = false,
    // Navigation already waits on page lifecycle; only input actions need
    // the ordering round trip to see a popup created by the input itself.
    inputAction = true,
    sessionTimeoutMs
  } = {}) {
    const explicitDownload = this.#pendingDownload;
    const armedDownload = explicitDownload ? await explicitDownload.arm : void 0;
    if (armedDownload && armedDownload.page.targetId !== page.targetId) {
      throw new Error("download waiter belongs to a different Page");
    }
    const explicitFileChooser = guardFileChooser ? this.#pendingFileChooser : void 0;
    if (explicitFileChooser) {
      const armed = await explicitFileChooser.arm;
      if (armed.page.targetId !== page.targetId) {
        throw new Error("file chooser waiter belongs to a different Page");
      }
    }
    return this.#withPage(
      page,
      async ({ sessionId }) => {
        await this.#activate(page.targetId);
        await armedDownload?.interception.ready(sessionId);
        const fileChooserGuard = guardFileChooser && !explicitFileChooser ? this.#services.prepareFileChooser(sessionId, {
          timeoutMs: 1e3,
          cancel: true
        }) : void 0;
        const popupWatch = await this.#watchPopups(inputAction, page.targetId);
        try {
          await fileChooserGuard?.ready;
          const fileInputProbe = fileChooserGuard ? await this.#installFileInputProbe(sessionId) : false;
          let actionError;
          let value;
          try {
            value = await operation(sessionId);
          } catch (error) {
            actionError = error;
          }
          if (isPageDialogOpenedError(actionError)) {
            const dialog = this.#services.pendingDialog(sessionId) || actionError.dialog;
            return {
              value: void 0,
              receipt: { dialog }
            };
          }
          if (!inputAction) {
            await this.#services.sleep(NAVIGATION_FRAME_SETTLE_MS);
          }
          let popupError;
          let popups = [];
          try {
            popups = await popupWatch.collect(sessionId);
          } catch (error) {
            popupError = error;
          }
          if (fileChooserGuard && !fileChooserGuard.peek()) {
            const clickedFileInput = fileInputProbe ? await this.#readFileInputProbe(sessionId) : null;
            if (clickedFileInput !== false) {
              await Promise.race([
                fileChooserGuard.event.catch(() => {
                }),
                this.#services.sleep(
                  clickedFileInput ? FILE_CHOOSER_OPEN_WAIT_MS : FILE_CHOOSER_SETTLE_MS
                )
              ]);
            }
          }
          if (fileChooserGuard?.peek()) {
            throw unhandledFileChooserError();
          }
          if (actionError) throw actionError;
          if (popupError) throw popupError;
          return {
            value,
            receipt: popups.length > 0 ? { popups } : {}
          };
        } finally {
          popupWatch.dispose();
          await fileChooserGuard?.dispose();
        }
      },
      // Navigation only waits on the page: other Pages of the space may load
      // at the same time. Input needs the space to itself.
      { sessionTimeoutMs, mode: inputAction ? "exclusive" : "shared" }
    );
  }
  /**
   * Start observing popups for one action. With target discovery the watch
   * records Target.targetCreated events and costs nothing when no popup
   * opens; without it the watch falls back to diffing the tab list.
   */
  /**
   * Pages of one space may act in parallel, so only tabs this Page opened
   * belong to its receipt. A tab whose opener is unknown is still reported,
   * as before.
   */
  async #watchPopups(inputAction, openerTargetId) {
    const discovering = await this.#services.ensureTargetDiscovery(
      this.spaceId
    );
    if (!discovering) return this.#pollingPopupWatch(openerTargetId);
    const created = /* @__PURE__ */ new Map();
    const stop = this.#services.subscribeBrowserEvents((event) => {
      const info = event?.params?.targetInfo;
      if (event?.method !== "Target.targetCreated" || info?.type !== "page" || typeof info.targetId !== "string" || openedElsewhere(info.openerId, openerTargetId)) {
        return;
      }
      created.set(info.targetId, typeof info.url === "string" ? info.url : "");
    });
    return {
      dispose: stop,
      collect: async (sessionId) => {
        if (created.size === 0 && inputAction) {
          await this.#syncWithPage(sessionId);
        }
        if (created.size === 0) return [];
        return this.#adoptCreatedPopups(created, openerTargetId);
      }
    };
  }
  async #pollingPopupWatch(openerTargetId) {
    const before = new Set(
      (await this.#services.listTabs()).map((tab) => tab.targetId)
    );
    return {
      dispose: () => {
      },
      collect: async () => {
        await this.#services.sleep(POPUP_POLL_SETTLE_MS);
        const created = /* @__PURE__ */ new Map();
        for (const tab of await this.#services.listTabs()) {
          if (!before.has(tab.targetId) && !openedElsewhere(tab.openerId, openerTargetId)) {
            created.set(tab.targetId, tab.url);
          }
        }
        if (created.size === 0) return [];
        return this.#adoptCreatedPopups(created, openerTargetId);
      }
    };
  }
  /** Returns true when the main document accepted the file-input click probe. */
  async #installFileInputProbe(sessionId) {
    try {
      const response = await this.#services.cdp(
        "Runtime.evaluate",
        { expression: FILE_INPUT_PROBE_INSTALL, returnByValue: true },
        sessionId,
        POPUP_SYNC_TIMEOUT_MS
      );
      return runtimeValue(response, FILE_INPUT_PROBE_INSTALL) === true;
    } catch {
      return false;
    }
  }
  /** Returns whether a click reached a file input, or null when unknown. */
  async #readFileInputProbe(sessionId) {
    try {
      const response = await this.#services.cdp(
        "Runtime.evaluate",
        { expression: FILE_INPUT_PROBE_READ, returnByValue: true },
        sessionId,
        POPUP_SYNC_TIMEOUT_MS
      );
      const value = runtimeValue(response, FILE_INPUT_PROBE_READ);
      return typeof value === "boolean" ? value : null;
    } catch {
      return null;
    }
  }
  async #syncWithPage(sessionId) {
    try {
      await this.#services.cdp(
        "Runtime.evaluate",
        { expression: "0", returnByValue: true },
        sessionId,
        POPUP_SYNC_TIMEOUT_MS
      );
    } catch {
    }
  }
  async #adoptCreatedPopups(created, openerTargetId) {
    let tabs = await this.#services.listTabs();
    for (let attempt = 0; attempt < POPUP_TAB_LIST_RETRIES; attempt += 1) {
      const known = new Set(tabs.map((tab) => tab.targetId));
      if ([...created.keys()].every((targetId) => known.has(targetId))) break;
      await this.#services.sleep(POPUP_TAB_LIST_RETRY_MS);
      tabs = await this.#services.listTabs();
    }
    const popups = [];
    for (const [targetId, eventUrl] of created) {
      const tab = tabs.find((candidate) => candidate.targetId === targetId);
      if (!tab || openedElsewhere(tab.openerId, openerTargetId)) continue;
      const url = tab.url || eventUrl;
      try {
        const managed = await this.#services.ledger.addPage(
          this.spaceId,
          targetId,
          { openedBy: "agent" }
        );
        recordDiscoveredPage(this.spaceId, managed, this.label, url);
        popups.push({ label: managed.label, targetId: managed.targetId });
      } catch (error) {
        const label = typeof this.#services.ledger.read === "function" ? labelForTarget(
          await this.#services.ledger.read(this.spaceId),
          targetId
        ) : void 0;
        if (!label) throw error;
        popups.push({ label, targetId });
      }
    }
    return popups;
  }
  /**
   * Frame discovery for this Page. Every call site goes through here so an
   * unresponsive Page is always reported with its label and recovery steps,
   * whichever step of an operation first ran into it.
   */
  /**
   * Run one public call on this Page. A renderer-bound command that the Page
   * never answered is the same condition frame discovery reports as an
   * unresponsive Page, so it is described the same way: the pending
   * navigation is stopped and the error names the Page and what it shows.
   */
  /** Page work that may overlap shared work on other Pages of the space. */
  #sharedPage(page, operation) {
    return this.#services.gate.withPage(page, operation, SHARED);
  }
  #withSharedPage(page, operation) {
    return this.#withPage(page, operation, SHARED);
  }
  async #withPage(page, operation, options = {}) {
    let activeSessionId;
    try {
      return await this.#services.gate.withPage(
        page,
        (context) => {
          activeSessionId = context.sessionId;
          return operation(context);
        },
        options
      );
    } catch (error) {
      if (!isCdpRequestTimeoutError(error) || isPageUnresponsiveError(error) || isBrowserLevelMethod(error.method)) {
        throw error;
      }
      throw await this.#describeUnresponsivePage(
        new PageUnresponsiveError(
          error.method,
          error.timeoutMs,
          page.targetId,
          error.sessionId ?? activeSessionId
        ),
        page
      );
    }
  }
  async #frameSessions(page, timeoutMs) {
    try {
      return await this.#services.ensureFrameSessions(page.targetId, timeoutMs);
    } catch (error) {
      if (!isPageUnresponsiveError(error)) throw error;
      throw await this.#describeUnresponsivePage(error, page);
    }
  }
  /**
   * Replace the runtime's generic "did not answer" error with one that names
   * this Page and what happened next. A renderer that still answers
   * JavaScript has no pending navigation (a screenshot of a Page that has not
   * rendered yet, for example), so nothing is stopped. Otherwise the wait that
   * just ran out was this call's whole budget, so a main-frame navigation that
   * did not commit in it is stopped here, as goto does at its own timeout: the Page then answers
   * again instead of costing every later call another full wait. Thrown from
   * here so the stack shows the public call instead of a transport timer.
   */
  async #describeUnresponsivePage(error, page) {
    let url;
    try {
      const response = await this.#services.cdp(
        "Target.getTargetInfo",
        { targetId: page.targetId },
        void 0,
        PAGE_UNRESPONSIVE_URL_TIMEOUT_MS
      );
      const info = response?.result?.targetInfo || response?.targetInfo;
      if (typeof info?.url === "string" && info.url.length > 0) url = info.url;
    } catch {
    }
    const described = new PageUnresponsiveError(
      error.method,
      error.waitedMs,
      page.targetId,
      error.sessionId
    );
    const head = `Page ${this.label}${url ? ` (${url})` : ""} did not answer ${error.method} within ${error.waitedMs}ms`;
    const readyState = error.sessionId ? await probeRendererReadyState(this.#services, error.sessionId) : void 0;
    if (readyState !== void 0) {
      described.message = `${head}, but it still answers JavaScript (document.readyState is "${readyState}"), so no navigation is pending and nothing was stopped. ` + (error.method === "Page.captureScreenshot" ? "A screenshot waits for the Page to render a frame, and it has not rendered one yet, usually because render-blocking resources such as stylesheets, fonts or synchronous scripts are still loading. Wait with page.waitForLoadState() and retry at most once; page.snapshot() and page.evaluate() work meanwhile, and page.evaluate() can read a canvas through canvas.toDataURL('image/png')." : "Retry the call once the Page has finished loading (page.waitForLoadState()), use page.snapshot() or page.evaluate() meanwhile, or continue on a new Page from task.newPage().");
      return described;
    }
    const recovered = error.sessionId ? await this.#stopPendingNavigation(error.sessionId) : "unknown";
    if (recovered === "hung") {
      described.message = `${head}, and still did not answer after Page.stopLoading, so its renderer is probably hung or blocked by an open JavaScript dialog. If a dialog may be open from an earlier step, call page.acceptDialog() or page.dismissDialog(); otherwise continue on a new Page from task.newPage(), or close this Page and open it again.`;
    } else if (recovered === "unknown") {
      described.message = `${head}. Chromium suspends every renderer command while a main-frame navigation has started but not committed, and a hung renderer behaves the same way. Retry once the pending navigation commits, call page.goto(url, { timeout }) with a longer timeout, stop the pending navigation with page.cdp("Page.stopLoading"), or continue on a new Page from task.newPage().`;
    } else {
      described.stopped = true;
      described.currentUrl = recovered.url;
      described.message = `${head}: a main-frame navigation had started but not committed. It was stopped once that wait ran out, so the Page answers again${recovered.url ? ` and shows ${recovered.url}` : ""}. Retry the call to continue on that document; to load the pending one, call page.goto(url, { timeout }) with a longer timeout.`;
    }
    return described;
  }
  async #stopPendingNavigation(sessionId) {
    return stopPendingNavigationInSession(this.#services, sessionId);
  }
  async #refMapForAction(page, sessionId, selectors, mode) {
    if (!selectors.some((selector) => parseRef(selector))) {
      return { refMap: this.#services.pageRefs.forTarget(page.targetId) };
    }
    const stored = await this.#loadRefs(page, mode);
    const registry = this.#services.pageRefs;
    const changed = registry.invalidateChangedDocuments(
      page.targetId,
      (await this.#pageDocuments(page, sessionId)).documents
    );
    if (changed) await this.#saveRefs(stored);
    const refs = registry.forTarget(page.targetId);
    for (const selector of selectors) {
      const refId = parseRef(selector);
      if (!refId) continue;
      if (registry.isInvalidated(page.targetId, refId)) {
        throw new ElementResolutionError(
          `Stale ref: @${refId}; take a new snapshot`,
          "permanent"
        );
      }
      if (!refs.get(refId)) {
        throw new ElementResolutionError(
          `Unknown ref: ${refId}; take a new snapshot`,
          "permanent"
        );
      }
    }
    return { refMap: refs, stored };
  }
  async #pageDocuments(page, sessionId) {
    const iframeSessions = await this.#frameSessions(page);
    const readTree = async (session) => {
      const response = await this.#services.cdp(
        "Page.getFrameTree",
        {},
        session
      );
      return (response.result || response).frameTree;
    };
    const tree = await readTree(sessionId);
    const documents = /* @__PURE__ */ new Map();
    const visit = (node) => {
      if (typeof node?.frame?.id !== "string" || typeof node.frame.loaderId !== "string")
        return;
      documents.set(
        node.frame.id,
        JSON.stringify([
          tree.frame.id,
          tree.frame.loaderId,
          node.frame.id,
          node.frame.loaderId
        ])
      );
      for (const child of node.childFrames || []) visit(child);
    };
    visit(tree);
    const root = documents.get(tree?.frame?.id);
    if (!root)
      throw new ElementResolutionError(
        "Cannot verify Page document; take a new snapshot",
        "transient"
      );
    const frames = await Promise.all(
      [...new Set(iframeSessions.values())].filter((session) => session !== sessionId).map(readTree)
    );
    for (const frame of frames) visit(frame);
    documents.set("", root);
    return { documents, iframeSessions };
  }
  async #loadRefs(page, mode) {
    const stored = await this.#services.ledger.getPage(
      page.spaceId,
      this.label,
      "snapshot"
    );
    if (stored.targetId !== page.targetId) {
      throw new ElementResolutionError(
        "Page changed during snapshot; take a new snapshot",
        "transient"
      );
    }
    this.#services.pageRefs.restore(page.targetId, stored.refs, mode);
    return stored;
  }
  async #saveRefs(stored) {
    const refs = this.#services.pageRefs.exportState(stored.targetId);
    if (refs) {
      await this.#services.ledger.setPageRefs(
        this.spaceId,
        this.label,
        refs,
        stored
      );
      stored.refs = refs;
    }
  }
  async #invalidateRefs(page) {
    const stored = await this.#loadRefs(page, "snapshot");
    this.#services.pageRefs.invalidate(page.targetId);
    await this.#saveRefs(stored);
  }
  async #registerSnapshotRefs(page, result, replace, invalidated, stored) {
    const nativeRefs = result?.refs || [];
    if (result && (result.snapshotVersion !== 2 || nativeRefs.length > 0 && result.pageRefIds !== null)) {
      throw new Error(
        "page.snapshot: this ego lite does not return snapshot protocol 2; update ego lite to the version that matches this SDK"
      );
    }
    const dirty = this.#services.pageRefs.registerSnapshot(
      page.targetId,
      nativeRefs,
      replace,
      nativeRefs.length > 0 ? result : void 0
    );
    if (invalidated || dirty) await this.#saveRefs(stored);
  }
  async #snapshotHeader(page) {
    try {
      const [tabs, ledger] = await Promise.all([
        this.#services.listTabs(),
        this.#services.ledger.read(this.spaceId, "snapshot")
      ]);
      return snapshotSourceHeader({
        currentLabel: this.label,
        currentTargetId: page.targetId,
        ledger,
        pageBudget: this.#services.pageBudget,
        tabs
      });
    } catch {
      return `[${this.label}]`;
    }
  }
  async #activate(targetId) {
    await this.#services.cdp("Target.activateTarget", { targetId });
    this.#services.setPreferredTarget(targetId);
  }
}
function pageSnapshotOptionsError(message) {
  const signature = publicApiEntry("Page.snapshot")?.signature;
  return new TypeError(`${message}. Expected: ${signature}`);
}
function snapshotSourceHeader(input) {
  const current = input.tabs.find(
    (tab) => tab.targetId === input.currentTargetId
  );
  const title = compactPageTitle(current?.title || current?.url || "untitled");
  const budgeted = budgetedPageCount(input.ledger);
  const budget = budgeted >= input.pageBudget - 1 ? ` | budget ${budgeted}/${input.pageBudget}` : "";
  return `[${input.currentLabel} ${JSON.stringify(title)}${budget}]`;
}
async function evaluateInSession(services, sessionId, expression, hasArgument, serializedArgument, timeoutMs, executionTimeoutMs) {
  const startedAt = services.now();
  if (typeof expression === "string") {
    let response2;
    try {
      response2 = await services.cdp(
        "Runtime.evaluate",
        {
          expression,
          returnByValue: true,
          awaitPromise: true,
          ...executionTimeoutMs === void 0 ? {} : { timeout: executionTimeoutMs }
        },
        sessionId,
        timeoutMs
      );
    } catch (error) {
      throw normalizeProtocolExecutionTimeout(
        error,
        services.now() - startedAt,
        executionTimeoutMs
      );
    }
    return runtimeValue(response2, expression);
  }
  const source = expression.toString();
  let response;
  try {
    response = await services.cdp(
      "Runtime.evaluate",
      {
        expression: `(async function __egoPageEvaluate() {
        return await ${pageFunctionCallExpression(
          source,
          hasArgument,
          serializedArgument
        )};
      })()`,
        returnByValue: true,
        awaitPromise: true,
        ...executionTimeoutMs === void 0 ? {} : { timeout: executionTimeoutMs }
      },
      sessionId,
      timeoutMs
    );
  } catch (error) {
    throw normalizeProtocolExecutionTimeout(
      error,
      services.now() - startedAt,
      executionTimeoutMs
    );
  }
  return runtimeValue(response, source);
}
function validateEvaluateInput(apiName, expression, hasArgument, argument) {
  if (typeof expression !== "string" && typeof expression !== "function") {
    throw new TypeError(`${apiName} expects a function or string expression`);
  }
  if (typeof expression === "string") {
    if (expression.length === 0) {
      throw new TypeError(`${apiName} expression must not be empty`);
    }
    if (hasArgument) {
      throw new TypeError(
        `${apiName} string expression does not accept an argument`
      );
    }
    return void 0;
  }
  return hasArgument ? serializeEvaluateArgument(apiName, argument) : void 0;
}
function serializeEvaluateArgument(apiName, argument) {
  return serializeJsonValue(
    argument,
    `${apiName} argument must be JSON-serializable`
  );
}
function waitForFunctionExpression(expression, hasArgument, serializedArgument) {
  if (typeof expression === "string") {
    return `(async function __egoWaitForFunction() { return { matched: Boolean(await (${expression})), url: location.href, title: document.title }; })()`;
  }
  const source = expression.toString();
  return `(async function __egoWaitForFunction() { return { matched: Boolean(await ${pageFunctionCallExpression(
    source,
    hasArgument,
    serializedArgument
  )}), url: location.href, title: document.title }; })()`;
}
function pageFunctionCallExpression(source, hasArgument, serializedArgument) {
  if (!hasArgument) return `(${source})()`;
  const json = JSON.stringify(serializedArgument);
  return `(${source})(JSON.parse(${JSON.stringify(json)}))`;
}
function isWaitForFunctionState(value) {
  if (!value || typeof value !== "object") return false;
  const state2 = value;
  return typeof state2.matched === "boolean" && typeof state2.url === "string" && typeof state2.title === "string";
}
function waitForFunctionTimeoutError(spaceId, pageLabel, timeoutMs, lastUrl, lastTitle) {
  const title = lastTitle ? `; last title was ${JSON.stringify(lastTitle)}` : "";
  const popup = peekUnhandledPageNotices().find(
    (notice) => notice.spaceId === spaceId && notice.openerLabel === pageLabel
  );
  const popupHint = popup ? ` Popup ${popup.label} opened from ${pageLabel} at ${JSON.stringify(popup.url)}; inspect task.page(${JSON.stringify(popup.label)}) before retrying the preceding action.` : "";
  return new Error(
    `page.waitForFunction timed out after ${timeoutMs}ms on page ${pageLabel}; last URL was ${JSON.stringify(lastUrl)}${title}.${popupHint}`
  );
}
function isRetryablePageEvaluationError(error) {
  return isExecutionContextLostError(error);
}
function isRuntimeEvaluateTransportTimeout(error) {
  return isCdpRequestTimeoutError(error) && error.method === "Runtime.evaluate" || error instanceof Error && error.message.includes("CDP request timed out: Runtime.evaluate");
}
function isEvaluationExecutionDeadlineError(error) {
  return error instanceof Error && error.code === "EGO_PAGE_EXECUTION_DEADLINE";
}
function isProtocolExecutionTimeout(error, elapsedMs, timeoutMs) {
  return error instanceof Error && (/Execution was terminated|Script execution timed out/i.test(
    error.message
  ) || error.message === "Internal error" && timeoutMs !== void 0 && elapsedMs !== void 0 && elapsedMs >= timeoutMs - 100);
}
function normalizeProtocolExecutionTimeout(error, elapsedMs, timeoutMs) {
  if (!isProtocolExecutionTimeout(error, elapsedMs, timeoutMs)) return error;
  if (error instanceof Error) {
    error.code = "EGO_PAGE_EXECUTION_DEADLINE";
  }
  return error;
}
function evaluationExecutionDeadlineError(apiName, timeoutMs) {
  return new PageEvaluationTimeoutError(
    `${apiName} exceeded its ${timeoutMs}ms page-execution safety limit. The current JavaScript execution was stopped and the Page is ready for another command, but work scheduled earlier may still produce late side effects. Reload or close the Page when that would be unsafe.`,
    {
      timeoutMs,
      executionStopped: true,
      mayHaveLateEffects: true,
      pageResponsive: true
    }
  );
}
async function recoverPageEvaluationTimeout(services, sessionId, apiName, timeoutMs, label) {
  if (await pageEvaluationHealthProbe(services, sessionId)) {
    return new PageEvaluationTimeoutError(
      `${apiName} timed out after ${timeoutMs}ms while waiting for page JavaScript. The Page is responsive, but the evaluation is still pending and may produce late side effects. Reload or close the Page when that would be unsafe.`,
      {
        timeoutMs,
        executionStopped: false,
        mayHaveLateEffects: true,
        pageResponsive: true
      }
    );
  }
  let terminationSent = false;
  try {
    await services.cdp(
      "Runtime.terminateExecution",
      {},
      sessionId,
      PAGE_EVALUATE_TERMINATE_TIMEOUT_MS
    );
    terminationSent = true;
  } catch (error) {
    if (!isCdpRequestTimeoutError(error)) throw error;
  }
  if (terminationSent && await pageEvaluationHealthProbe(services, sessionId)) {
    return new PageEvaluationTimeoutError(
      `${apiName} timed out after ${timeoutMs}ms and the renderer stopped responding. The current execution was stopped and the Page recovered, but work scheduled earlier may still produce late side effects. Reload or close the Page when that would be unsafe.`,
      {
        timeoutMs,
        executionStopped: true,
        mayHaveLateEffects: true,
        pageResponsive: true
      }
    );
  }
  const recovered = await stopPendingNavigationInSession(services, sessionId);
  if (recovered !== "hung") {
    const error = new PageEvaluationTimeoutError(
      `${apiName}${label ? ` on Page ${label}` : ""} timed out after ${timeoutMs}ms: a main-frame navigation had started but not committed, so the Page answered nothing. It was stopped once that wait ran out, so the Page answers again${recovered.url ? ` and shows ${recovered.url}` : ""}; the evaluation may still run late on that document. Reload or close the Page when that would be unsafe. Otherwise retry the call to continue on that document; to load the pending one, call page.goto(url, { timeout }) with a longer timeout.`,
      {
        timeoutMs,
        executionStopped: false,
        mayHaveLateEffects: true,
        pageResponsive: true
      }
    );
    error.stopped = true;
    error.currentUrl = recovered.url;
    return error;
  }
  return new PageEvaluationTimeoutError(
    `${apiName}${label ? ` on Page ${label}` : ""} timed out after ${timeoutMs}ms and the Page is still unresponsive, even after Page.stopLoading, so its renderer is probably hung. Execution could not be confirmed stopped; continue on a new Page from task.newPage(), or close this Page and open it again.`,
    {
      timeoutMs,
      executionStopped: false,
      mayHaveLateEffects: true,
      pageResponsive: false
    }
  );
}
async function stopPendingNavigationInSession(services, sessionId) {
  try {
    await services.cdp(
      "Page.stopLoading",
      {},
      sessionId,
      PAGE_UNRESPONSIVE_STOP_TIMEOUT_MS
    );
    const response = await services.cdp(
      "Page.getFrameTree",
      {},
      sessionId,
      PAGE_UNRESPONSIVE_STOP_TIMEOUT_MS
    );
    const frame = response?.result?.frameTree?.frame || response?.frameTree?.frame;
    return {
      ...typeof frame?.url === "string" && frame.url.length > 0 ? { url: frame.url } : {}
    };
  } catch {
    return "hung";
  }
}
async function probeRendererReadyState(services, sessionId) {
  try {
    const response = await services.cdp(
      "Runtime.evaluate",
      {
        expression: "document.readyState",
        returnByValue: true,
        awaitPromise: false
      },
      sessionId,
      PAGE_UNRESPONSIVE_PROBE_TIMEOUT_MS
    );
    const value = response?.result?.value ?? response?.result?.result?.value;
    return typeof value === "string" && value.length > 0 ? value : void 0;
  } catch {
    return void 0;
  }
}
function isBrowserLevelMethod(method) {
  return method.startsWith("Target.") || method.startsWith("Browser.");
}
async function pageEvaluationHealthProbe(services, sessionId) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const startedAt = services.now();
    try {
      const response = await services.cdp(
        "Runtime.evaluate",
        {
          expression: "1",
          returnByValue: true,
          awaitPromise: false,
          timeout: PAGE_EVALUATE_HEALTH_EXECUTION_TIMEOUT_MS
        },
        sessionId,
        PAGE_EVALUATE_HEALTH_TIMEOUT_MS
      );
      return response?.result?.value === 1;
    } catch (error) {
      if (isRuntimeEvaluateTransportTimeout(error)) return false;
      if (attempt === 0 && isProtocolExecutionTimeout(
        error,
        services.now() - startedAt,
        PAGE_EVALUATE_HEALTH_EXECUTION_TIMEOUT_MS
      )) {
        continue;
      }
      throw error;
    }
  }
  return false;
}
function enrichPageCallbackReferenceError(error, apiName) {
  if (!(error instanceof Error) || !/\bReferenceError: .* is not defined/.test(error.message) || error.message.includes("cannot access variables from the Node.js script")) {
    return error;
  }
  error.message += `
${apiName}() callbacks run inside the Page and cannot access variables from the Node.js script. Define the value inside the callback or pass JSON data as the second argument.`;
  return error;
}
function serializeJsonValue(value, message) {
  try {
    const json = JSON.stringify(value, (_key, item) => {
      if (typeof item === "bigint" || typeof item === "number" && !Number.isFinite(item)) {
        throw new TypeError("unsupported value");
      }
      return item;
    });
    if (json === void 0) throw new TypeError("unsupported value");
    return JSON.parse(json);
  } catch (error) {
    throw new TypeError(message, { cause: error });
  }
}
function assertAbsoluteFilePath(path, label) {
  if (typeof path !== "string" || path.length === 0 || !isAbsolute(path)) {
    throw new TypeError(`${label} must be an absolute file path`);
  }
}
function pageFetchPayload(url, options) {
  validatePublicApiOptions("Page.fetch", options);
  const { timeout = 2e4, saveAs, ...requestOptions } = options;
  if (saveAs !== void 0) {
    assertAbsoluteFilePath(saveAs, "page.fetch saveAs");
  }
  return {
    payload: {
      url,
      options: serializeJsonValue(
        requestOptions,
        "page.fetch options must be JSON-serializable"
      ),
      timeoutMs: timeout,
      responseType: saveAs ? "base64" : "text"
    },
    ...saveAs ? { saveAs } : {}
  };
}
async function fetchInPage({
  url,
  options,
  timeoutMs,
  responseType
}) {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await window.fetch(url, {
      ...options,
      signal: controller.signal
    });
    const headers = {};
    response.headers.forEach((value, key) => {
      headers[key] = value;
    });
    const metadata = {
      ok: response.ok,
      status: response.status,
      statusText: response.statusText,
      url: response.url,
      headers
    };
    if (responseType === "text") {
      return { ...metadata, body: await response.text() };
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    let binary = "";
    for (let offset = 0; offset < bytes.length; offset += 32768) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 32768));
    }
    return { ...metadata, bodyBase64: btoa(binary) };
  } catch (error) {
    if (controller.signal.aborted) {
      return { fetchError: `page.fetch timed out after ${timeoutMs}ms` };
    }
    let requestUrl = url;
    let crossOrigin = false;
    try {
      const resolved = new URL(url, window.location.href);
      requestUrl = resolved.href;
      crossOrigin = resolved.origin !== window.location.origin;
    } catch {
    }
    const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    const hint = crossOrigin ? ". Navigate to that origin first or open the URL with page.goto() instead." : "";
    return {
      fetchError: `page.fetch uses window.fetch and obeys browser CORS. Request ${JSON.stringify(requestUrl)} from ${JSON.stringify(window.location.origin)} failed: ${detail}${hint}`
    };
  } finally {
    window.clearTimeout(timer);
  }
}
function looksLikeWaitForFunctionOptions(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length > 0 && keys.every((key) => key === "timeout" || key === "polling");
}
function isNoJavaScriptDialogError(error) {
  if (!(error instanceof Error)) return false;
  return /no (?:javascript )?dialog (?:is showing|is open|to handle)/i.test(
    error.message
  );
}
function validateSelectOptionChoice(choice, index) {
  const path = `page.selectOption valueOrValues[${index}]`;
  if (typeof choice === "string") return;
  if (!choice || typeof choice !== "object" || Array.isArray(choice)) {
    throw new TypeError(
      `${path} must be a string or an object with value, label, or index`
    );
  }
  const keys = Object.keys(choice);
  const unknown = keys.find(
    (key) => key !== "value" && key !== "label" && key !== "index"
  );
  if (unknown) {
    throw new TypeError(`${path} has unknown field ${JSON.stringify(unknown)}`);
  }
  if (choice.value === void 0 && choice.label === void 0 && choice.index === void 0) {
    throw new TypeError(`${path} must specify value, label, or index`);
  }
  if (choice.value !== void 0 && typeof choice.value !== "string") {
    throw new TypeError(`${path}.value must be a string`);
  }
  if (choice.label !== void 0 && typeof choice.label !== "string") {
    throw new TypeError(`${path}.label must be a string`);
  }
  if (choice.index !== void 0 && (!Number.isInteger(choice.index) || choice.index < 0)) {
    throw new TypeError(`${path}.index must be a non-negative integer`);
  }
}
function assertUrl(url) {
  if (typeof url !== "string" || url.length === 0) {
    throw new TypeError("page URL must be a non-empty string");
  }
}
function asError(value) {
  return value instanceof Error ? value : new Error(String(value));
}
function unhandledFileChooserError() {
  const error = new Error(
    "This action opened a file chooser, which was cancelled before the system dialog appeared. Use page.setInputFiles() for an existing file input, or call page.waitForFileChooser() before the action when the input is created dynamically."
  );
  error.code = "EGO_FILE_CHOOSER_OPENED";
  return error;
}
function matchingPopupWaitError(spaceId, openerLabel, lastUrl, matches) {
  const popup = peekUnhandledPageNotices().find(
    (notice) => notice.spaceId === spaceId && notice.openerLabel === openerLabel && typeof notice.url === "string" && matches(notice.url)
  );
  if (!popup) return void 0;
  const error = new Error(
    `page ${openerLabel} did not navigate from ${JSON.stringify(lastUrl)}, but popup ${popup.label} opened from it at ${JSON.stringify(popup.url)}. The triggering action already succeeded; do not repeat it. Continue with task.page(${JSON.stringify(popup.label)}).`
  );
  error.code = "EGO_URL_OPENED_IN_POPUP";
  return error;
}
function assertCdpCall(apiName, method, params, options) {
  if (typeof method !== "string" || method.length === 0) {
    throw new TypeError("cdp method must be a non-empty string");
  }
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    throw new TypeError("cdp params must be an object");
  }
  assertNoSessionIdInParams(
    apiName,
    method,
    params,
    `${apiName} selects its own session and cannot route to another one.`
  );
  validatePublicApiOptions(apiName, options);
}
async function waitForTargetToDisappear(services, targetId, timeoutMs) {
  const deadline = services.now() + timeoutMs;
  while (true) {
    const tabs = await services.listTabs();
    if (!tabs.some((tab) => tab.targetId === targetId)) return true;
    const remaining = deadline - services.now();
    if (remaining <= 0) return false;
    await services.sleep(Math.min(PAGE_CLOSE_CONFIRM_INTERVAL_MS, remaining));
  }
}
function tabInventory(task, services, ledger, tabs) {
  const managedByTarget = new Map(
    Object.entries(ledger.pages).map(([label, entry]) => [
      entry.targetId,
      { label, entry }
    ])
  );
  return tabs.map((tab) => {
    const managed = managedByTarget.get(tab.targetId);
    if (!managed) {
      const openedBy = ledger.unmanagedTargets[tab.targetId] || "unknown";
      return {
        targetId: tab.targetId,
        page: new UnmanagedPage(
          task,
          tab.targetId,
          openedBy,
          unmanagedPageConstructorToken
        ),
        title: tab.title || "",
        url: tab.url || "",
        active: Boolean(tab.active),
        openedBy
      };
    }
    const entry = { label: managed.label, ...managed.entry };
    return {
      targetId: tab.targetId,
      label: managed.label,
      page: new Page(task, managed.label, services, entry),
      title: tab.title || "",
      url: tab.url || "",
      active: Boolean(tab.active),
      openedBy: entry.openedBy
    };
  });
}
function isThenable(value) {
  return value !== null && (typeof value === "object" || typeof value === "function") && typeof value.then === "function";
}
function pageBudgetError(task, limit, ledger, tabs) {
  const tabsByTarget = new Map(tabs.map((tab) => [tab.targetId, tab]));
  const entries = Object.entries(ledger.pages).filter(
    ([, page]) => page.createdInTask
  );
  const lines = entries.map(([label, page]) => {
    const tab = tabsByTarget.get(page.targetId);
    const title = compactPageTitle(tab?.title || tab?.url || "untitled");
    return `  ${label.padEnd(6)} ${JSON.stringify(title)}${tab?.active ? " active" : ""}`;
  });
  const suggestion = entries[0]?.[0] || "p1";
  return new PageBudgetError(
    task.id,
    limit,
    [
      `Page budget reached (${entries.length}/${limit}) in space ${JSON.stringify(task.name)}.`,
      "",
      ...lines,
      "",
      `Reuse: await task.page('${suggestion}').goto(url)`,
      `Close: await task.page('${suggestion}').close()`
    ].join("\n")
  );
}
function taskSpaceLocatorText(space) {
  return space.name ? JSON.stringify(space.name) : String(space.id);
}
function blankTabIds(tabs) {
  return tabs.filter((tab) => !tab.url || tab.url === "about:blank").map((tab) => tab.targetId);
}
function budgetedPageCount(ledger) {
  return Object.values(ledger.pages).filter((page) => page.createdInTask).length;
}
function compactPageTitle(value) {
  const compact = value.replace(/\s+/g, " ").trim();
  return compact.length > 80 ? `${compact.slice(0, 77)}...` : compact;
}
function configuredPageBudget() {
  const configured = Number(process.env.EGO_BROWSER_PAGE_BUDGET || 8);
  return Number.isInteger(configured) && configured > 0 ? configured : 8;
}
const REPEATED_HOST_TIMEOUT_THRESHOLD = 2;
const MAX_HOST_TIMEOUT_ENTRIES = 200;
function navigationTimeoutHost(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return void 0;
    }
    return parsed.host.toLowerCase() || void 0;
  } catch {
    return void 0;
  }
}
function recordHostNavigationTimeout(tracker, spaceId, host) {
  if (!tracker) return 0;
  const key = `${spaceId}\0${host}`;
  const count = (tracker.get(key) ?? 0) + 1;
  tracker.delete(key);
  if (tracker.size >= MAX_HOST_TIMEOUT_ENTRIES) {
    const oldest = tracker.keys().next().value;
    if (oldest !== void 0) tracker.delete(oldest);
  }
  tracker.set(key, count);
  return count;
}
function clearHostNavigationTimeout(tracker, spaceId, host) {
  tracker?.delete(`${spaceId}\0${host}`);
}
function clearSpaceHostNavigationTimeouts(tracker, spaceId) {
  if (!tracker || tracker.size === 0) return;
  const prefix = `${spaceId}\0`;
  for (const key of tracker.keys()) {
    if (key.startsWith(prefix)) tracker.delete(key);
  }
}
export {
  PageEvaluationTimeoutError,
  captureTaskSpaceUserBoundary,
  createTaskSpaceHandle,
  initializeTaskSpaceHandle,
  rollbackCreatedTaskSpace,
  touchTaskSpaceForRound
};
