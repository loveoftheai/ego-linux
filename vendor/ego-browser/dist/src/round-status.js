const REFRESH_TIMEOUT_MS = 1500;
const REUSE_HINT_PAGE_COUNT = 5;
const touched = /* @__PURE__ */ new Map();
const statuses = /* @__PURE__ */ new Map();
const refreshFailures = /* @__PURE__ */ new Map();
function touchRoundSpace(spaceId, name, refresh) {
  touched.set(spaceId, { name, refresh });
}
function recordRoundSpaceStatus(spaceId, status) {
  if (refreshFailures.has(spaceId)) return;
  statuses.set(spaceId, status);
}
function forgetRoundSpaceStatus(spaceId) {
  statuses.delete(spaceId);
  refreshFailures.delete(spaceId);
}
function addRoundStatusPage(spaceId, page) {
  const status = statuses.get(spaceId);
  if (status?.state !== "ready" || !status.pages) return;
  status.pages = sortPages([
    ...status.pages.filter((item) => item.label !== page.label),
    page
  ]);
}
function removeRoundStatusPage(spaceId, label) {
  const status = statuses.get(spaceId);
  if (status?.state !== "ready" || !status.pages) return;
  status.pages = status.pages.filter((item) => item.label !== label);
}
async function refreshRoundStatus(timeoutMs = REFRESH_TIMEOUT_MS) {
  const pending = [...touched].filter(([spaceId, space]) => {
    const state = statuses.get(spaceId)?.state;
    return space.refresh && (state === void 0 || state === "ready");
  });
  if (pending.length === 0) return;
  const deadline = Date.now() + timeoutMs;
  for (const [spaceId, space] of pending) {
    const remaining = deadline - Date.now();
    const controller = new AbortController();
    let status;
    let checkFailed = false;
    if (remaining > 0) {
      try {
        status = await withTimeout(
          space.refresh(controller.signal),
          remaining
        );
      } catch {
        checkFailed = true;
      }
    }
    if (!status) {
      controller.abort();
      refreshFailures.set(
        spaceId,
        checkFailed ? "status check failed" : "round status deadline reached"
      );
    }
    statuses.set(spaceId, status ?? { state: "unknown", pages: null });
  }
}
function roundStatusPageUrl(spaceId, targetId) {
  return statuses.get(spaceId)?.pages?.find((page) => page.targetId === targetId)?.url;
}
function roundStatusNeedsRefresh() {
  return [...touched].some(([spaceId, space]) => {
    const state = statuses.get(spaceId)?.state;
    return space.refresh && (state === void 0 || state === "ready");
  });
}
function formatRoundStatus(notices) {
  if (touched.size === 0) return { line: "", remainingNotices: notices };
  const noticeByTarget = new Map(
    notices.map((notice) => [
      noticeKey(notice.spaceId, notice.targetId),
      notice
    ])
  );
  const folded = /* @__PURE__ */ new Set();
  const parts = [...touched].map(([spaceId, space]) => {
    const status = statuses.get(spaceId) ?? { state: "unknown", pages: null };
    const head = `${spaceId} ${JSON.stringify(space.name)} ${status.state}`;
    if (status.state === "unknown") {
      const reason = refreshFailures.get(spaceId) ?? "status not verified before exit";
      return `${head} (${reason}, check listTaskSpaces())`;
    }
    const pages = (status.pages ?? []).map((page) => {
      const notice = noticeByTarget.get(noticeKey(spaceId, page.targetId));
      if (notice) folded.add(notice);
      const tags = pageTags(page, notice);
      return `${page.label} ${JSON.stringify(page.title)}${tags.length > 0 ? ` (${tags.join(", ")})` : ""}`;
    });
    return `${pages.length > 0 ? `${head}: ${pages.join(", ")}` : head}${reuseHint(status)}${keptHint(status)}`;
  });
  return {
    line: `[${parts.join("; ")}]
`,
    remainingNotices: notices.filter((notice) => !folded.has(notice))
  };
}
function resetRoundStatus() {
  touched.clear();
  statuses.clear();
  refreshFailures.clear();
}
function sortPages(pages) {
  return [...pages].sort((a, b) => labelNumber(a.label) - labelNumber(b.label));
}
function reuseHint(status) {
  if (status.state !== "ready") return "";
  const own = (status.pages ?? []).filter((page) => page.createdInTask);
  if (own.length < REUSE_HINT_PAGE_COUNT) return "";
  const labels = own.map((page) => page.label).join(", ");
  return ` | you opened ${own.length} Pages (${labels}); to save RAM, consider reusing ones you have already used with goto() or closing them with page.close()`;
}
function keptHint(status) {
  if (status.state !== "finished" || status.createdByUser) return "";
  const kept = (status.pages ?? []).filter((page) => page.openedBy === "agent");
  if (kept.length === 0) return "";
  const labels = kept.map((page) => page.label).join(", ");
  return ` | kept ${labels} for the user; when the user is done with ${kept.length === 1 ? "it" : "them"}, claim the space and call finish({ keep: [] })`;
}
function pageTags(page, notice) {
  const tags = [];
  if (page.openedBy !== "agent") tags.push("user");
  if (notice) {
    tags.push(notice.openerLabel ? `new from ${notice.openerLabel}` : "new");
  }
  return tags;
}
function labelNumber(label) {
  const match = /^p(\d+)$/.exec(label);
  return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
}
function noticeKey(spaceId, targetId) {
  return `${spaceId}:${targetId}`;
}
function withTimeout(promise, timeoutMs) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(void 0), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
export {
  addRoundStatusPage,
  forgetRoundSpaceStatus,
  formatRoundStatus,
  recordRoundSpaceStatus,
  refreshRoundStatus,
  removeRoundStatusPage,
  resetRoundStatus,
  roundStatusNeedsRefresh,
  roundStatusPageUrl,
  sortPages,
  touchRoundSpace
};
