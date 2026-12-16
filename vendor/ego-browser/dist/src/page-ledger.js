import {
  mkdir,
  open,
  readFile,
  readdir,
  rm,
  stat,
  writeFile
} from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { runtimeStateDir } from "./env.js";
import {
  checkedPageRefState,
  validatePageRefState
} from "./page-ref-registry.js";
function freezePageRefs(state) {
  for (const ref of state.refs) Object.freeze(ref);
  Object.freeze(state.refs);
  return Object.freeze(state);
}
const DEFAULT_STALE_AFTER_MS = 30 * 24 * 60 * 60 * 1e3;
const MAX_WRITE_CONFLICTS = 8;
const REF_CONFLICT = "Page refs changed during registration; take a new snapshot";
const LEDGER_FILE_PATTERN = /^space-\d+(@[A-Za-z0-9_-]+)?(\.\d+)?\.json$/;
const LOCKED_CODES = /* @__PURE__ */ new Set(["EPERM", "EACCES", "EBUSY"]);
const LOCKED_READ_ATTEMPTS = 10;
const LOCKED_READ_BASE_MS = 20;
const LOCKED_READ_MAX_MS = 250;
class LedgerWriteConflict extends Error {
}
class LedgerLockedError extends Error {
  constructor(path, cause) {
    super(
      `cannot read page ledger ${path}: ${cause.message}. Another process holds the file open; the ledger was left unchanged`,
      { cause }
    );
    this.name = "LedgerLockedError";
  }
}
function runtimeInstanceId(parentPid = process.ppid) {
  const fromEnv = process.env.EGO_BROWSER_INSTANCE_ID;
  if (fromEnv !== void 0 && fromEnv.length > 0) return fromEnv;
  return `browser-host:${parentPid}`;
}
class PageLedgerStore {
  rootDir;
  #browserInstanceId;
  #staleAfterMs;
  #now;
  #remove;
  #read;
  #snapshot;
  #sleep;
  #resolvedBrowserInstanceId;
  #cleanup;
  constructor(options = {}) {
    this.rootDir = options.rootDir || runtimeStateDir();
    this.#browserInstanceId = options.browserInstanceId;
    this.#staleAfterMs = options.staleAfterMs === void 0 ? DEFAULT_STALE_AFTER_MS : options.staleAfterMs;
    this.#now = options.now || Date.now;
    this.#remove = options.remove || ((path) => rm(path, { force: true }));
    this.#read = options.read;
    this.#sleep = options.sleep || sleep;
    if (!Number.isFinite(this.#staleAfterMs) || this.#staleAfterMs < 0) {
      throw new TypeError("staleAfterMs must be a non-negative number");
    }
  }
  async read(spaceId, mode) {
    assertSpaceId(spaceId);
    return (await this.#load(spaceId, mode)).ledger;
  }
  /** Replace any stale state for a newly created space with its Agent-owned p1. */
  async initializeCreatedSpace(spaceId, targetId) {
    assertSpaceId(spaceId);
    assertTargetId(targetId);
    const browserInstanceId = await this.#currentBrowserInstanceId();
    await this.#cleanupExpiredLedgers(browserInstanceId);
    const ledger = emptyLedger(spaceId, browserInstanceId);
    const label = nextAutomaticLabel(ledger, /* @__PURE__ */ new Set());
    const entry = {
      targetId,
      openedBy: "agent",
      createdInTask: true
    };
    ledger.initialized = true;
    ledger.usedLabels.push(label);
    ledger.pages[label] = entry;
    await this.#writeLatest(spaceId, ledger);
    return { label, ...entry };
  }
  /**
   * Remove all Page-model state after its task space is finished or closed.
   * A version that another process still holds open stays behind; it is
   * expired like any other stale ledger.
   */
  async discard(spaceId) {
    assertSpaceId(spaceId);
    if (this.#snapshot?.ledger.spaceId === spaceId) this.#snapshot = void 0;
    const browserInstanceId = await this.#currentBrowserInstanceId();
    await this.#removeAll(await this.#listVersions(spaceId, browserInstanceId));
  }
  /**
   * End a task whose space stays open for the user. The Pages left open keep
   * their labels and origin, so a later claim continues with the same labels
   * and closes only the agent's own Pages. Label numbering continues, the
   * Pages stop counting against the budget, and tabs the user opens before
   * the next claim are recorded as unknown origin.
   */
  async retainForUser(spaceId) {
    await this.#update(spaceId, (ledger) => {
      for (const page of Object.values(ledger.pages)) {
        delete page.createdInTask;
      }
      ledger.retainedTargets = [];
      ledger.userControlPending = true;
    });
  }
  async getPage(spaceId, label, mode) {
    assertLabel(label);
    const ledger = await this.read(spaceId, mode);
    const entry = ledger.pages[label];
    if (entry) return { label, ...entry };
    if (ledger.releasedLabels.includes(label)) {
      throw new Error(`page ${label} was released`);
    }
    if (ledger.usedLabels.includes(label)) {
      throw new Error(`page ${label} was closed`);
    }
    throw new Error(`page label not found: ${label}`);
  }
  async addPage(spaceId, targetId, options = {}) {
    assertTargetId(targetId);
    let added;
    await this.#update(spaceId, (ledger) => {
      const existing = Object.entries(ledger.pages).find(
        ([, page]) => page.targetId === targetId
      );
      if (existing) {
        throw new Error(`target ${targetId} is already page ${existing[0]}`);
      }
      const label = nextAutomaticLabel(ledger, new Set(ledger.usedLabels));
      const openedBy = options.openedBy || "agent";
      const entry = {
        targetId,
        openedBy,
        ...openedBy === "agent" ? { createdInTask: true } : {}
      };
      ledger.initialized = true;
      delete ledger.unmanagedTargets[targetId];
      ledger.usedLabels.push(label);
      ledger.pages[label] = entry;
      added = { label, ...entry };
    });
    return added;
  }
  /** A guarded write takes ownership of the registry's detached export. */
  async setPageRefs(spaceId, label, refs, expected) {
    assertLabel(label);
    const next = expected ? freezePageRefs(checkedPageRefState(refs)) : validatePageRefState(refs);
    await this.#update(
      spaceId,
      (ledger) => {
        const page = ledger.pages[label];
        if (!page) throw new Error(`page label not found: ${label}`);
        if (expected && (expected.targetId !== page.targetId || expected.refs !== page.refs && JSON.stringify(expected.refs) !== JSON.stringify(page.refs))) {
          throw new Error(REF_CONFLICT);
        }
        ledger.pages[label] = { ...page, refs: next };
      },
      void 0,
      expected ? "refs" : void 0
    );
  }
  async closePage(spaceId, label) {
    assertLabel(label);
    let removed;
    await this.#update(spaceId, (ledger) => {
      const entry = ledger.pages[label];
      if (!entry) {
        if (ledger.releasedLabels.includes(label)) {
          throw new Error(`page ${label} was released`);
        }
        if (ledger.usedLabels.includes(label)) {
          throw new Error(`page ${label} was closed`);
        }
        throw new Error(`page label not found: ${label}`);
      }
      removed = { label, ...entry };
      delete ledger.pages[label];
    });
    return removed;
  }
  async keepUnmanaged(spaceId, targetId, openedBy = "unknown") {
    assertTargetId(targetId);
    if (!["agent", "unknown"].includes(openedBy)) {
      throw new TypeError(`invalid unmanaged page origin: ${openedBy}`);
    }
    await this.#update(spaceId, (ledger) => {
      const existing = Object.entries(ledger.pages).find(
        ([, page]) => page.targetId === targetId
      );
      if (existing) {
        throw new Error(`target ${targetId} is already page ${existing[0]}`);
      }
      ledger.initialized = true;
      ledger.unmanagedTargets[targetId] = openedBy;
    });
  }
  /** Mark the next reconciliation as crossing a user-control boundary. */
  async beginUserControl(spaceId) {
    await this.#update(spaceId, (ledger) => {
      ledger.userControlPending = true;
    });
  }
  /** Roll back a boundary marker when the native handoff itself fails. */
  async cancelUserControl(spaceId) {
    await this.#update(spaceId, (ledger) => {
      ledger.userControlPending = false;
    });
  }
  async reconcile(spaceId, liveTargetIds, options = {}) {
    const live = new Set(liveTargetIds);
    const current = await this.read(spaceId);
    options.signal?.throwIfAborted();
    const hasMissingPage = Object.values(current.pages).some(
      (page) => !live.has(page.targetId)
    );
    const hasMissingUnmanaged = Object.keys(current.unmanagedTargets).some(
      (targetId) => !live.has(targetId)
    );
    const blank = options.blankTargetIds ? new Set(options.blankTargetIds) : void 0;
    const atUserBoundary = (ledger) => !ledger.initialized || options.afterUserControl === true || ledger.userControlPending;
    const usedAnchors = (ledger) => blank && atUserBoundary(ledger) ? blank : void 0;
    const unlabeled = unlabeledTargets(current, live, usedAnchors(current));
    const needsLabels = options.assignLabels === true && (unlabeled.length > 0 || !current.initialized || current.userControlPending || current.retainedTargets.length > 0);
    if (!hasMissingPage && !hasMissingUnmanaged && !needsLabels) {
      return current;
    }
    return this.#update(
      spaceId,
      (ledger) => {
        for (const [label, page] of Object.entries(ledger.pages)) {
          if (!live.has(page.targetId)) delete ledger.pages[label];
        }
        for (const targetId of Object.keys(ledger.unmanagedTargets)) {
          if (!live.has(targetId)) delete ledger.unmanagedTargets[targetId];
        }
        ledger.retainedTargets = ledger.retainedTargets.filter(
          (targetId) => live.has(targetId)
        );
        if (!options.assignLabels) return;
        const fromUser = atUserBoundary(ledger);
        const retained = new Set(ledger.retainedTargets);
        const used = new Set(ledger.usedLabels);
        for (const targetId of unlabeledTargets(
          ledger,
          live,
          usedAnchors(ledger)
        )) {
          const legacyOrigin = ledger.unmanagedTargets[targetId];
          const openedBy = retained.has(targetId) ? "agent" : legacyOrigin === "unknown" || fromUser ? "unknown" : "agent";
          const createdInTask = openedBy === "agent" && !retained.has(targetId) && !fromUser;
          const label = nextAutomaticLabel(ledger, used);
          used.add(label);
          ledger.usedLabels.push(label);
          ledger.pages[label] = {
            targetId,
            openedBy,
            ...createdInTask ? { createdInTask: true } : {}
          };
          delete ledger.unmanagedTargets[targetId];
        }
        ledger.retainedTargets = [];
        ledger.initialized = true;
        ledger.userControlPending = false;
      },
      options.signal
    );
  }
  async #update(spaceId, mutate, signal, mode) {
    assertSpaceId(spaceId);
    for (let conflicts = 0; ; conflicts++) {
      const { ledger: current, files } = await this.#load(
        spaceId,
        mode ?? "write"
      );
      const ledger = mode ? { ...current, pages: { ...current.pages } } : current;
      signal?.throwIfAborted();
      mutate(ledger);
      try {
        await this.#write(spaceId, ledger, files);
        return ledger;
      } catch (error) {
        if (!(error instanceof LedgerWriteConflict) || conflicts >= MAX_WRITE_CONFLICTS) {
          throw error;
        }
      }
    }
  }
  /**
   * The current ledger plus every version file it was chosen from. A version
   * held open by another process is retried with backoff, then reported.
   */
  async #load(spaceId, mode) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.#loadOnce(spaceId, mode);
      } catch (error) {
        if (!(error instanceof LedgerLockedError || error instanceof LedgerWriteConflict) || attempt >= LOCKED_READ_ATTEMPTS) {
          throw error;
        }
        await this.#sleep(
          Math.min(LOCKED_READ_BASE_MS * 2 ** attempt, LOCKED_READ_MAX_MS)
        );
      }
    }
  }
  async #loadOnce(spaceId, mode) {
    const browserInstanceId = await this.#currentBrowserInstanceId();
    await this.#cleanupExpiredLedgers(browserInstanceId);
    const files = await this.#listVersions(spaceId, browserInstanceId);
    for (const file of files) {
      const ledger2 = await this.#readLedger(
        file.path,
        spaceId,
        browserInstanceId,
        file.seq && mode && mode !== "write" ? "snapshot" : void 0
      );
      if (ledger2) return { ledger: ledger2, files };
      if (mode === "refs") throw new Error(REF_CONFLICT);
      if (mode === "write")
        throw new LedgerWriteConflict(
          `Cannot update page ledger while ${file.path} is missing or incomplete`
        );
    }
    if (browserInstanceId === void 0 || files.length > 0) {
      return { ledger: emptyLedger(spaceId, browserInstanceId), files };
    }
    const legacyPath = this.#legacyPath(spaceId);
    const ledger = await this.#readLedger(
      legacyPath,
      spaceId,
      browserInstanceId,
      "legacy"
    );
    if (!ledger) {
      return { ledger: emptyLedger(spaceId, browserInstanceId), files };
    }
    ledger.browserInstanceId = browserInstanceId;
    const written = await this.#writeLatest(spaceId, ledger);
    await this.#remove(legacyPath).catch(() => {
    });
    return { ledger, files: written };
  }
  /** Write `ledger` as the next version, whatever versions exist right now. */
  async #writeLatest(spaceId, ledger) {
    const browserInstanceId = await this.#currentBrowserInstanceId();
    for (let conflicts = 0; ; conflicts++) {
      const files = await this.#listVersions(spaceId, browserInstanceId);
      try {
        return await this.#write(spaceId, ledger, files);
      } catch (error) {
        if (!(error instanceof LedgerWriteConflict) || conflicts >= MAX_WRITE_CONFLICTS) {
          throw error;
        }
      }
    }
  }
  /**
   * Create the version after `files` (the listing the ledger was loaded
   * from), then remove those superseded versions. Another writer that got
   * there first raises LedgerWriteConflict so the caller reloads instead of
   * overwriting its update.
   */
  async #write(spaceId, ledger, files) {
    await mkdir(this.rootDir, { recursive: true, mode: 448 });
    const seq = (files[0]?.seq ?? 0) + 1;
    const path = `${this.#base(spaceId, await this.#currentBrowserInstanceId())}.${seq}.json`;
    try {
      await writeFile(path, `${JSON.stringify(ledger)}
`, {
        encoding: "utf8",
        flag: "wx",
        mode: 384
      });
    } catch (error) {
      if (error?.code === "EEXIST") {
        throw new LedgerWriteConflict(
          `page ledger ${path} was written concurrently`
        );
      }
      throw error;
    }
    await this.#removeAll(files);
    return [{ seq, path }];
  }
  /** Best-effort removal: a version held open elsewhere is left behind. */
  async #removeAll(files) {
    await Promise.all(
      files.map((file) => this.#remove(file.path).catch(() => {
      }))
    );
  }
  /** Every version of one space's ledger, newest first; the unnumbered legacy file is version 0. */
  async #listVersions(spaceId, browserInstanceId) {
    let names;
    try {
      names = await readdir(this.rootDir);
    } catch (error) {
      if (error?.code === "ENOENT") return [];
      throw error;
    }
    const base = `space-${spaceId}${scopeSuffix(browserInstanceId)}`;
    const pattern = new RegExp(`^${base}(?:\\.(\\d+))?\\.json$`);
    return names.flatMap((name) => {
      const match = pattern.exec(name);
      if (!match) return [];
      return [
        {
          seq: match[1] ? Number(match[1]) : 0,
          path: join(this.rootDir, name)
        }
      ];
    }).sort((a, b) => b.seq - a.seq);
  }
  async #currentBrowserInstanceId() {
    this.#resolvedBrowserInstanceId ||= Promise.resolve(
      typeof this.#browserInstanceId === "function" ? this.#browserInstanceId() : this.#browserInstanceId
    ).then((value) => {
      if (value === void 0) return void 0;
      if (typeof value !== "string" || value.length === 0) {
        throw new TypeError("browserInstanceId must be a non-empty string");
      }
      return value;
    });
    return this.#resolvedBrowserInstanceId;
  }
  async #cleanupExpiredLedgers(browserInstanceId) {
    if (browserInstanceId === void 0) return;
    this.#cleanup ||= this.#removeExpiredLedgers(browserInstanceId);
    await this.#cleanup;
  }
  async #removeExpiredLedgers(browserInstanceId) {
    let names;
    try {
      names = await readdir(this.rootDir);
    } catch (error) {
      if (error?.code === "ENOENT") return;
      throw error;
    }
    await Promise.all(
      names.filter((name) => LEDGER_FILE_PATTERN.test(name)).map(async (name) => {
        const path = join(this.rootDir, name);
        const metadata = await stat(path).catch(() => void 0);
        if (!metadata || this.#now() - metadata.mtimeMs < this.#staleAfterMs) {
          return;
        }
        let storedInstanceId;
        try {
          storedInstanceId = ledgerBrowserInstanceId(
            JSON.parse(await readFile(path, "utf8"))
          );
        } catch {
        }
        if (storedInstanceId !== browserInstanceId) {
          await rm(path, { force: true });
        }
      })
    );
  }
  /**
   * Read one ledger document. Returns undefined when the file is gone or does
   * not parse: a version another process is still writing, or one left
   * truncated by a crash, must not shadow the version before it. A file that
   * exists but cannot be opened is reported instead, so a reader never
   * mistakes a locked current version for a missing one.
   */
  async #readLedger(path, spaceId, browserInstanceId, mode) {
    let raw;
    let version;
    try {
      if (mode === "snapshot" && !this.#read) {
        const file = await open(path, "r");
        try {
          const s = await file.stat({ bigint: true });
          version = [
            path,
            s.dev,
            s.ino,
            s.birthtimeNs,
            s.ctimeNs,
            s.mtimeNs,
            s.size
          ].join(":");
          if (this.#snapshot?.version === version) return this.#snapshot.ledger;
          raw = await file.readFile("utf8");
        } finally {
          await file.close();
        }
      } else {
        raw = await (this.#read ? this.#read(path) : readFile(path, "utf8"));
      }
    } catch (error) {
      if (error?.code === "ENOENT") return void 0;
      if (LOCKED_CODES.has(error?.code)) {
        throw new LedgerLockedError(path, error);
      }
      throw error;
    }
    let stored;
    try {
      stored = JSON.parse(raw);
    } catch {
      return void 0;
    }
    const ledger = ownedLedger(stored, spaceId, path, browserInstanceId);
    if (!ledger)
      return mode === "legacy" ? void 0 : emptyLedger(spaceId, browserInstanceId);
    if (version) {
      for (const page of Object.values(ledger.pages)) {
        if (page.refs) freezePageRefs(page.refs);
        Object.freeze(page);
      }
      Object.values(ledger).forEach(Object.freeze);
      this.#snapshot = { version, ledger: Object.freeze(ledger) };
    }
    return ledger;
  }
  #base(spaceId, browserInstanceId) {
    return join(
      this.rootDir,
      `space-${spaceId}${scopeSuffix(browserInstanceId)}`
    );
  }
  /** The shared, unnumbered file that SDKs before instance ids wrote. */
  #legacyPath(spaceId) {
    return `${this.#base(spaceId)}.json`;
  }
}
function scopeSuffix(browserInstanceId) {
  return browserInstanceId === void 0 ? "" : `@${browserInstanceId.replace(/[^A-Za-z0-9_-]/g, "-")}`;
}
function ownedLedger(value, spaceId, path, browserInstanceId) {
  const storedBrowserInstanceId = ledgerBrowserInstanceId(value);
  if (browserInstanceId !== void 0 && storedBrowserInstanceId !== void 0 && storedBrowserInstanceId !== browserInstanceId) {
    return void 0;
  }
  return validateLedger(value, spaceId, path);
}
function emptyLedger(spaceId, browserInstanceId) {
  return {
    ...browserInstanceId ? { browserInstanceId } : {},
    spaceId,
    nextLabel: 1,
    usedLabels: [],
    releasedLabels: [],
    initialized: false,
    userControlPending: false,
    unmanagedTargets: {},
    retainedTargets: [],
    budgetTracked: true,
    pages: {}
  };
}
function ledgerBrowserInstanceId(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return void 0;
  }
  const browserInstanceId = value.browserInstanceId;
  return typeof browserInstanceId === "string" && browserInstanceId.length > 0 ? browserInstanceId : void 0;
}
function unlabeledTargets(ledger, live, blankTargets) {
  const managed = new Set(
    Object.values(ledger.pages).map((page) => page.targetId)
  );
  const retained = new Set(ledger.retainedTargets);
  return [...live].filter(
    (targetId) => !managed.has(targetId) && (ledger.unmanagedTargets[targetId] !== "agent" || retained.has(targetId) || blankTargets !== void 0 && !blankTargets.has(targetId))
  );
}
function nextAutomaticLabel(ledger, used) {
  let sequence = ledger.nextLabel;
  let label = `p${sequence}`;
  while (used.has(label)) {
    sequence += 1;
    label = `p${sequence}`;
  }
  ledger.nextLabel = sequence + 1;
  return label;
}
function validateLedger(value, expectedSpaceId, path) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`invalid page ledger ${path}: expected an object`);
  }
  const stored = value;
  const releasedLabels = stored.releasedLabels ?? [];
  const initialized = stored.initialized ?? false;
  const legacyHandoffBaseline = stored.handoffBaseline;
  const userControlPending = stored.userControlPending ?? (legacyHandoffBaseline !== void 0 && legacyHandoffBaseline !== null);
  const unmanagedTargets = stored.unmanagedTargets ?? {};
  const retainedTargets = stored.retainedTargets ?? [];
  const legacyBudget = stored.budgetTracked !== true;
  if (stored.browserInstanceId !== void 0 && (typeof stored.browserInstanceId !== "string" || stored.browserInstanceId.length === 0) || stored.spaceId !== expectedSpaceId || !Number.isInteger(stored.nextLabel) || stored.nextLabel < 1 || !Array.isArray(stored.usedLabels) || stored.usedLabels.some((label) => typeof label !== "string") || !Array.isArray(releasedLabels) || releasedLabels.some(
    (label) => typeof label !== "string" || !stored.usedLabels.includes(label) || Object.hasOwn(stored.pages || {}, label)
  ) || typeof initialized !== "boolean" || typeof userControlPending !== "boolean" || legacyHandoffBaseline !== void 0 && legacyHandoffBaseline !== null && (!Array.isArray(legacyHandoffBaseline) || legacyHandoffBaseline.some(
    (targetId) => typeof targetId !== "string" || targetId.length === 0
  )) || !unmanagedTargets || typeof unmanagedTargets !== "object" || Array.isArray(unmanagedTargets) || Object.entries(unmanagedTargets).some(
    ([targetId, openedBy]) => targetId.length === 0 || !["agent", "user", "unknown"].includes(openedBy)
  ) || !Array.isArray(retainedTargets) || retainedTargets.some(
    (targetId) => typeof targetId !== "string" || targetId.length === 0
  ) || !stored.pages || typeof stored.pages !== "object" || Array.isArray(stored.pages)) {
    throw new Error(`invalid page ledger ${path}: schema mismatch`);
  }
  const pages = {};
  for (const [label, page] of Object.entries(stored.pages)) {
    if (!stored.usedLabels.includes(label) || !page || typeof page.targetId !== "string" || !["agent", "user", "unknown"].includes(page.openedBy) || page.createdInTask !== void 0 && typeof page.createdInTask !== "boolean") {
      throw new Error(`invalid page ledger ${path}: invalid page ${label}`);
    }
    if (Object.hasOwn(unmanagedTargets, page.targetId)) {
      throw new Error(
        `invalid page ledger ${path}: target ${page.targetId} is both managed and unmanaged`
      );
    }
    pages[label] = {
      targetId: page.targetId,
      openedBy: normalizePageOrigin(page.openedBy),
      ...page.createdInTask || legacyBudget && normalizePageOrigin(page.openedBy) === "agent" ? { createdInTask: true } : {},
      ...page.refs === void 0 ? {} : { refs: checkedPageRefState(page.refs) }
    };
  }
  const normalizedUnmanagedTargets = Object.fromEntries(
    Object.entries(unmanagedTargets).map(([targetId, openedBy]) => [
      targetId,
      normalizePageOrigin(openedBy)
    ])
  );
  return {
    ...stored.browserInstanceId ? { browserInstanceId: stored.browserInstanceId } : {},
    spaceId: stored.spaceId,
    nextLabel: stored.nextLabel,
    usedLabels: [...stored.usedLabels],
    releasedLabels: [...releasedLabels],
    initialized,
    userControlPending,
    unmanagedTargets: normalizedUnmanagedTargets,
    retainedTargets: [...retainedTargets],
    budgetTracked: true,
    pages
  };
}
function normalizePageOrigin(value) {
  return value === "agent" ? "agent" : "unknown";
}
function assertSpaceId(spaceId) {
  if (!Number.isInteger(spaceId) || spaceId < 0) {
    throw new TypeError("spaceId must be a non-negative integer");
  }
}
function assertTargetId(targetId) {
  if (typeof targetId !== "string" || targetId.length === 0) {
    throw new TypeError("targetId must be a non-empty string");
  }
}
function assertLabel(label) {
  if (typeof label !== "string" || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(label)) {
    throw new TypeError(
      "page label must start with a letter and contain only letters, numbers, _ or -"
    );
  }
}
export {
  PageLedgerStore,
  runtimeInstanceId
};
