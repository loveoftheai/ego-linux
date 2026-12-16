// Virtual native-binding layer (route B): implements `globalThis.ego` —
// the API the closed-source ego lite app injects natively — on top of a
// stock Chromium driven over CDP.
//
// Implemented per repo/docs/native-bindings-api.md:
//   getBrowserVersion, getFeatures, listProfiles, createTaskSpace, listTaskSpaces,
//   claimTaskSpace, useTaskSpace, closeTaskSpace, completeTaskSpace,
//   handOffTaskSpace, takeOverTaskSpace, setAgentTaskState, createTab,
//   listTabs, snapshot, animationHighlightMouseToPosition,
//   sendCDPMessage / onCDPMessage / onSendCDPMessageError.
//
// Task spaces are binding-layer state (target groups in one shared
// Chromium profile), persisted to disk so short-lived CLI processes see
// the same spaces across rounds, like the original.

import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

import { PROFILES_DIR } from "./chromium.js";
import { buildSnapshot } from "./snapshot.js";

const APP_VERSION = "0.6.0.16";
const BUILTIN_PROFILE = { id: "Default", name: "Personal", isDefault: true };
const SRC_DIR = dirname(fileURLToPath(import.meta.url));

function invalidArgument(message) {
  const error = new TypeError(message);
  error.error_code = "EGO_INVALID_ARGUMENT";
  return error;
}

function egoError(message, errorCode) {
  const error = new Error(message);
  error.error_code = errorCode;
  return error;
}

function errorObject(message, errorCode) {
  return { error: message, error_code: errorCode };
}

const USER_IN_CONTROL = () =>
  errorObject("manual_takeover", "EGO_TASK_SPACE_USER_IN_CONTROL");

/**
 * Whether commands are blocked on this space: the user is in control either
 * because it is their own space ("user") or because an agent-owned space was
 * handed off / taken over in the UI ("agentDelegatedToUser"). Both states
 * report EGO_TASK_SPACE_USER_IN_CONTROL on the blocked command set, matching
 * docs/native-bindings-api.md. takeOverTaskSpace/claimTaskSpace stay
 * unblocked: they are the recovery path back to agent control.
 */
const isUserControlled = (space) =>
  space.ownership === "user" || space.ownership === "agentDelegatedToUser";

/**
 * Chromium's built-in PDF viewer (chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/).
 * Its Download button saves through chrome.fileSystem.chooseEntry — a native
 * save dialog that writes the file directly, so no download-manager item is
 * ever created and the SDK's waitForEvent("download") can never resolve.
 */
const PDF_VIEWER_URL_PREFIX =
  "chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/";

/**
 * Viewer-side half of the PDF download shim (see #installPdfViewerSupport):
 * redirect the viewer's save-file picker to post the PDF URL to the parent
 * tab, where the listener below turns it into a genuine download-manager
 * download. The viewer callback is deliberately never called: the viewer
 * waits for a file entry that never comes, while the download proceeds.
 */
const PDF_VIEWER_PATCH_SOURCE = `(() => {
  if (window.__egoPdfDownloadPatched) return 'already';
  var posted = false;
  var postUrl = function () {
    if (posted) return;
    try {
      var el = document.querySelector('#viewer');
      var url = (el && el.originalUrl) || '';
      if (url) window.parent.postMessage({ __egoPdfDownload: url }, new URL(url).origin);
      window.__egoPdfDownloadPosted = url;
      posted = true;
    } catch (e) { window.__egoPdfDownloadError = String(e); }
  };
  var fs = window.chrome && chrome.fileSystem;
  var have = false;
  if (fs && typeof fs.chooseEntry === 'function') {
    fs.chooseEntry = function (options, callback) {
      postUrl();
    };
    have = true;
  }
  // Chrome 153's viewer sets pdfUseShowSaveFilePicker_ = true (loadTimeData)
  // and saves via window.showSaveFilePicker instead of chrome.fileSystem.
  // Chrome 155 sets it false and uses chooseEntry. Patch both so the
  // download fires on either version: the fake handle swallows the
  // viewer's write/close calls while the real download happens in the
  // parent tab via the postMessage above.
  if (typeof window.showSaveFilePicker === 'function') {
    window.showSaveFilePicker = async function (options) {
      postUrl();
      var name = (options && options.suggestedName) || 'document.pdf';
      var writable = {
        write: async function () {},
        seek: async function () {},
        truncate: async function () {},
        close: async function () {},
        abort: async function () {}
      };
      return {
        kind: 'file',
        name: name,
        createWritable: async function () { return writable; },
        getFile: async function () { return new File([], name, { type: 'application/pdf' }); }
      };
    };
    have = true;
  }
  if (!have) return 'no-chooseEntry';
  window.__egoPdfDownloadPatched = true;
  return 'patched';
})()`;

/**
 * Tab-side half of the PDF download shim: an inert message listener that
 * turns a viewer download post into a same-origin <a download> click, i.e.
 * a genuine download-manager download of the same URL (same origin, so the
 * download attribute is honored and the event carries the real URL and the
 * Content-Disposition filename). Only reacts to posts from the viewer
 * extension origin.
 */
const PDF_DOWNLOAD_LISTENER_SOURCE = `(() => {
  if (window.__egoPdfDownloadListener) return 'already';
  window.__egoPdfDownloadListener = true;
  window.addEventListener('message', function (event) {
    var data = event && event.data;
    if (!data || typeof data.__egoPdfDownload !== 'string') return;
    if (event.origin !== 'chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai') return;
    try {
      var a = document.createElement('a');
      a.href = data.__egoPdfDownload;
      a.setAttribute('download', '');
      (document.body || document.documentElement).appendChild(a);
      a.click();
      a.remove();
    } catch (e) { /* the download simply does not happen */ }
  });
  return 'installed';
})()`;

/**
 * Linux equivalent of the original's browser-side update signal.
 * The stock SDK prints "[ego-browser:notice] Ego Lite update is available …
 * run `ego-browser upgrade`" exactly when getBrowserVersion() reports
 * updateAvailable: true (src/update-notice.ts). Here the signal is: the repo
 * checkout has fetched upstream commits that are not in the local HEAD.
 * FETCH_HEAD is rewritten by every `git fetch` (including upgrade's check),
 * so this is a local, network-free read. Never throws; any doubt reports
 * false (no notice) rather than a wrong true.
 */
function isUpdateAvailable() {
  try {
    const repoDir = process.env.EGO_REPO_DIR || join(SRC_DIR, "..", "..", "repo");
    if (!existsSync(join(repoDir, ".git"))) return false;
    const read = (args) => {
      const r = spawnSync("git", args, {
        cwd: repoDir,
        encoding: "utf8",
        timeout: 5000,
        stdio: ["ignore", "pipe", "ignore"],
      });
      if (r.status !== 0) return null;
      return (r.stdout || "").trim() || null;
    };
    const head = read(["rev-parse", "HEAD"]);
    const fetched = read(["rev-parse", "FETCH_HEAD"]);
    if (!head || !fetched || head === fetched) return false;
    // Strictly ahead: commits in FETCH_HEAD that HEAD does not have.
    // (A merge-base ancestor check would misfire with our local port commit
    // sitting on top of upstream.)
    const ahead = read(["rev-list", "--count", `${head}..${fetched}`]);
    return ahead !== null && /^\d+$/.test(ahead) && parseInt(ahead, 10) > 0;
  } catch {
    return false;
  }
}

export class EgoBindings {
  #pool;
  #statePath;
  #state;
  #selectedId = null;
  #sessions = new Map(); // `${profileId}::${targetId}` -> binding-owned CDP sessionId
  // Targets where the PDF download shim was registered with
  // Page.addScriptToEvaluateOnNewDocument, so a later navigation cannot
  // wipe it: `${profileId}::${targetId}` -> "listener" | "patch".
  #pdfInjected = new Set();
  // Viewer targets whose shim (listener in the parent tab + patch in the
  // viewer) is fully installed. The install is triggered by every target
  // event, but it must be a no-op for already-installed viewers: doing
  // the attach/evaluate round-trips on every unrelated target event
  // (an OOPIF appearing mid-load, say) starves the SDK's own CDP work
  // on the shared transport and can make networkidle return early.
  #pdfInstalledViewers = new Set();
  // Debounce timers for the PDF shim install, one per profile: target
  // events arrive in bursts (created, then info-changed once the URL is
  // set), and the install scans every target, so coalesce them.
  #pdfInstallTimers = new Map();
  // Sessions where ego lite's automation hooks are enabled: the native
  // browser's egoAutomated domain keeps the session's Runtime domain from
  // reporting console messages, and stock Chromium has no such domain (see
  // the egoAutomated emulation in sendCDPMessage below).
  #egoAutomationSessions = new Set();
  #saveQueue = Promise.resolve();
  #profilesCache = null;

  constructor(pool, statePath, state) {
    this.#pool = pool;
    this.#statePath = statePath;
    this.#state = state;
    pool.onRuntimeMessage = (text) => {
      if (typeof this.onCDPMessage === "function") {
        // Delivered asynchronously through the event loop, like the native
        // side. (The pool already defers via queueMicrotask.)
        if (!this.#isSuppressedAutomationEvent(text)) {
          this.onCDPMessage(text);
        }
      }
    };
    pool.onEvent = (message, profileId) => {
      if (message.method === "Target.targetDestroyed") {
        const targetId = message.params && message.params.targetId;
        if (targetId) {
          this.#sessions.delete(`${profileId}::${targetId}`);
          this.#forgetTarget(profileId, targetId);
        }
      }
      if (message.method === "Target.targetCreated") {
        const info = message.params && message.params.targetInfo;
        // Do NOT gate on the created target's URL: a target is created
        // before its URL is set (viewer iframes arrive with an empty URL
        // and only gain the extension URL via targetInfoChanged), so a
        // URL check here misses exactly the new viewers this shim is for.
        // The install scans every target itself and is idempotent, so
        // trigger it for any page/iframe creation and let it decide.
        if (info && (info.type === "page" || info.type === "iframe")) {
          this.#schedulePdfViewerInstall(profileId);
        }
      }
      if (message.method === "Target.targetInfoChanged") {
        const info = message.params && message.params.targetInfo;
        // A viewer gaining its extension URL, or a page navigating: the
        // install re-scans, so a document that arrived after the last
        // install still gets the listener/patch.
        if (info && (info.type === "page" || info.type === "iframe")) {
          this.#schedulePdfViewerInstall(profileId);
        }
      }
    };
    pool.onFirstConnect = (profileId) => this.#reconcileTargets(profileId);
  }

  static async create(pool, statePath) {
    let state = { nextId: 1, spaces: [] };
    if (existsSync(statePath)) {
      try {
        const parsed = JSON.parse(await readFile(statePath, "utf8"));
        if (parsed && Array.isArray(parsed.spaces)) state = parsed;
      } catch {
        // Corrupt state file: start fresh rather than failing every call.
      }
    }
    const bindings = new EgoBindings(pool, statePath, state);
    // Backfill: spaces recorded before profileId existed belong to Default.
    for (const space of state.spaces) {
      if (!space.profileId) space.profileId = "Default";
    }
    return bindings;
  }

  async #reconcileTargets(profileId) {
    let transport;
    try {
      transport = await this.#pool.forProfile(profileId);
    } catch {
      return;
    }
    let alive = new Set();
    try {
      const { targetInfos } = await transport.call("Target.getTargets");
      alive = new Set(
        (targetInfos || [])
          .filter((info) => info.type === "page")
          .map((info) => info.targetId),
      );
    } catch {
      return;
    }
    let changed = false;
    for (const space of this.#state.spaces) {
      if ((space.profileId || "Default") !== profileId) continue;
      const before = space.targetIds.length;
      space.targetIds = space.targetIds.filter((id) => alive.has(id));
      if (!space.targetIds.includes(space.activeTargetId)) {
        space.activeTargetId = space.targetIds[space.targetIds.length - 1];
      }
      if (space.targetIds.length !== before) changed = true;
    }
    if (changed) await this.#save();
    // Viewers created before this process attached (browser already
    // running): install the PDF download shim for them too.
    this.#schedulePdfViewerInstall(profileId);
  }

  /**
   * Coalesced trigger for #installPdfViewerSupport. Target events arrive
   * in bursts and the install scans every target, so wait 100ms for the
   * burst (and for a just-created target's URL/document) to settle, then
   * run once. Best-effort: never throws.
   */
  #schedulePdfViewerInstall(profileId) {
    const key = profileId || "Default";
    if (this.#pdfInstallTimers.has(key)) return;
    const timer = setTimeout(() => {
      this.#pdfInstallTimers.delete(key);
      void this.#installPdfViewerSupport(profileId);
    }, 100);
    // A pending timer must not keep the CLI process alive on its own.
    if (typeof timer.unref === "function") timer.unref();
    this.#pdfInstallTimers.set(key, timer);
  }

  /** Binding-layer transport for a profile (spawns that profile's browser). */
  #transportFor(profileId) {
    return this.#pool.forProfile(profileId || "Default");
  }

  /**
   * Drop a destroyed target from every space of the profile and keep the
   * active pointer sane. Tab closes issued through the raw CDP channel
   * (the SDK's closeTab helper sends Target.closeTarget directly) never
   * pass through the binding's close path, so the space model is healed
   * from the targetDestroyed event instead.
   */
  #forgetTarget(profileId, targetId) {
    let changed = false;
    for (const space of this.#state.spaces) {
      if ((space.profileId || "Default") !== profileId) continue;
      const i = space.targetIds.indexOf(targetId);
      if (i !== -1) {
        space.targetIds.splice(i, 1);
        changed = true;
      }
      if (space.activeTargetId === targetId) {
        space.activeTargetId = space.targetIds[space.targetIds.length - 1];
        changed = true;
      }
    }
    if (changed) this.#save().catch(() => {});
  }

  async #profiles() {
    if (this.#profilesCache) return this.#profilesCache;
    const profiles = [{ ...BUILTIN_PROFILE }];
    let entries;
    try {
      entries = await readdir(PROFILES_DIR, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      let meta = null;
      try {
        meta = JSON.parse(
          await readFile(join(PROFILES_DIR, entry.name, "profile.json"), "utf8"),
        );
      } catch {
        // A bare directory is still a usable profile store.
      }
      profiles.push({
        id: entry.name,
        name: (meta && meta.name) || entry.name,
        isDefault: false,
      });
    }
    profiles.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    this.#profilesCache = profiles;
    return profiles;
  }

  async #resolveProfile(profileId) {
    if (
      profileId === undefined ||
      profileId === "" ||
      profileId === "default"
    ) {
      return { ...BUILTIN_PROFILE };
    }
    const profiles = await this.#profiles();
    return profiles.find((candidate) => candidate.id === profileId) || null;
  }

  #save() {
    const snapshot = JSON.stringify(this.#state, null, 2);
    this.#saveQueue = this.#saveQueue.then(async () => {
      await mkdir(dirname(this.#statePath), { recursive: true });
      await writeFile(this.#statePath, snapshot);
    });
    return this.#saveQueue;
  }

  #spaceById(id) {
    return this.#state.spaces.find((space) => space.id === id);
  }

  #selectedSpace() {
    if (this.#selectedId === null) return null;
    return this.#spaceById(this.#selectedId) || null;
  }

  #requireSelectedSpace() {
    const space = this.#selectedSpace();
    if (!space) {
      return {
        error: errorObject(
          "Task space not selected",
          "EGO_TASK_SPACE_NOT_SELECTED",
        ),
      };
    }
    return { space };
  }

  /**
   * Whether a runtime event is a console message from a session whose
   * automation hooks are enabled. The native egoAutomated domain keeps such
   * messages from reaching the session (pages can observe CDP through
   * console serialization); the emulation drops them here, before the SDK
   * buffers them into page.events(). egoAutomated.disable clears the
   * session from the set, restoring the flow.
   */
  #isSuppressedAutomationEvent(text) {
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      return false;
    }
    return (
      message.method === "Runtime.consoleAPICalled" &&
      typeof message.sessionId === "string" &&
      this.#egoAutomationSessions.has(message.sessionId)
    );
  }

  /**
   * Emulate the ego lite browser's custom `egoAutomated` CDP domain, which
   * exists only in the original custom Chromium build. Stock Chromium
   * rejects it, so the SDK's enableEgoAutomation() falls back to a
   * new-document masking script — but then `egoAutomated.ping` fails and
   * console messages keep flowing, which the e2e suite asserts against.
   * The binding answers the domain itself:
   *   - enable: install the same masking script the SDK fallback would
   *     install, mark the session console-suppressed, report success;
   *   - ping: report { result: "pong" };
   *   - disable: clear the session's suppression, report success.
   * Any other egoAutomated.* method is forwarded to the browser, which
   * rejects it exactly as stock Chromium does today.
   */
  #handleEgoAutomated(parsed) {
    const method = parsed.method;
    const sessionId =
      typeof parsed.sessionId === "string" ? parsed.sessionId : undefined;
    const reply = (payload) => {
      const text = JSON.stringify({
        id: parsed.id,
        ...(sessionId ? { sessionId } : {}),
        ...payload,
      });
      queueMicrotask(() => {
        if (typeof this.onCDPMessage === "function") {
          try {
            this.onCDPMessage(text);
          } catch {
            // Response delivery must not break the sender.
          }
        }
      });
    };
    if (method === "egoAutomated.ping") {
      reply({ result: { result: "pong" } });
      return true;
    }
    if (method === "egoAutomated.enable" && sessionId) {
      // Same masking script as the SDK's fallback in browser-runtime.ts
      // (Linux port patch): modern Chromium sets navigator.webdriver
      // whenever a DevTools client is attached, and the console.debug
      // getter probe fires because Runtime.enable stays on.
      const space = this.#selectedSpace();
      const install = (transport) => {
        transport
          .call(
            "Page.addScriptToEvaluateOnNewDocument",
            {
              source:
                "Object.defineProperty(navigator,'webdriver',{get:()=>false,configurable:true});" +
                "try{Object.defineProperty(console,'debug',{value:console.debug,writable:true,configurable:false});" +
                "Object.defineProperty(console,'clear',{value:console.clear,writable:true,configurable:false});}catch(e){}" +
                // Full Chrome defines window.chrome (loadTimes/csi/app) but
                // no runtime; headless-shell leaves it undefined. Cover both
                // so window.chrome.runtime always exists, like the original.
                "if(!window.chrome){window.chrome={runtime:{}};}else if(!window.chrome.runtime){window.chrome.runtime={};}",
              runImmediately: true,
            },
            sessionId,
          )
          .catch(() => {});
      };
      const cached =
        space && this.#pool.cachedTransport(space.profileId || "Default");
      if (cached) install(cached);
      else if (space) {
        this.#transportFor(space.profileId).then(install, () => {});
      }
      this.#egoAutomationSessions.add(sessionId);
      reply({ result: {} });
      return true;
    }
    if (method === "egoAutomated.disable" && sessionId) {
      this.#egoAutomationSessions.delete(sessionId);
      reply({ result: {} });
      return true;
    }
    return false;
  }

  // ------------------------------------------------------------------
  // Browser version / profiles
  // ------------------------------------------------------------------

  async getBrowserVersion() {
    return { currentVersion: APP_VERSION, updateAvailable: isUpdateAvailable() };
  }

  /**
   * Browser feature switches (docs/site-plugins.md). Site plugins are off
   * by default, matching the original's chrome://flags switch; on Linux
   * the switch is the EGO_ENABLE_SITE_PLUGINS=1 environment variable the
   * launcher was started with.
   */
  async getFeatures() {
    const value = process.env.EGO_ENABLE_SITE_PLUGINS;
    return { sitePlugins: value === "1" || value === "true" };
  }

  async listProfiles(...args) {
    if (args.length > 0) {
      throw invalidArgument("ego.listProfiles() expects no arguments.");
    }
    const profiles = await this.#profiles();
    return { profiles: profiles.map((profile) => ({ ...profile })) };
  }

  // ------------------------------------------------------------------
  // Task spaces
  // ------------------------------------------------------------------

  async createTaskSpace(...args) {
    const [name, profileId] = args;
    if (
      args.length < 1 ||
      args.length > 2 ||
      typeof name !== "string" ||
      name.length === 0 ||
      (profileId !== undefined && typeof profileId !== "string")
    ) {
      throw invalidArgument(
        "ego.createTaskSpace(name, profileId?) expects a string task name and an optional profile id.",
      );
    }
    const profile = await this.#resolveProfile(profileId);
    if (!profile) {
      return errorObject("Profile not found", "EGO_PROFILE_NOT_FOUND");
    }
    const space = {
      id: this.#state.nextId++,
      taskId: name,
      name,
      createdBy: "agent",
      ownership: "agent",
      profileId: profile.id,
      targetIds: [],
      activeTargetId: undefined,
      stateText: undefined,
    };
    // A new task space starts with one managed blank page (the guide's
    // "p1"); navigation helpers attach to it instead of creating tabs.
    // The target is created in the Chromium instance backing this profile,
    // so spaces of the same profile share that profile's cookie jar, like
    // the original.
    try {
      const transport = await this.#transportFor(profile.id);
      const { targetId } = await transport.call("Target.createTarget", {
        url: "about:blank",
      });
      space.targetIds.push(targetId);
      space.activeTargetId = targetId;
    } catch {
      return errorObject("No active browser", "EGO_BROWSER_UNAVAILABLE");
    }
    this.#state.spaces.push(space);
    await this.#save();
    return { taskId: space.taskId, id: space.id, name: space.name };
  }

  async listTaskSpaces(...args) {
    if (args.length > 0) {
      throw invalidArgument("ego.listTaskSpaces() expects no arguments.");
    }
    // Merge target inventories across the profiles that currently have a
    // live browser; a listing must not spawn browsers as a side effect.
    const tabsByTarget = new Map();
    const profileIds = new Set(
      this.#state.spaces.map((space) => space.profileId || "Default"),
    );
    profileIds.add("Default");
    for (const profileId of profileIds) {
      const transport = this.#pool.cachedTransport(profileId);
      if (!transport) continue;
      for (const [targetId, info] of await this.#targetInfoMap(transport)) {
        tabsByTarget.set(targetId, info);
      }
    }
    return {
      taskSpaces: this.#state.spaces.map((space) => {
        const out = {
          taskId: space.taskId,
          id: space.id,
          name: space.name,
          createdBy: space.createdBy,
          ownership: space.ownership,
          recentTabTitles: space.targetIds
            .map((id) => tabsByTarget.get(id))
            .filter((info) => info && info.title)
            .map((info) => info.title),
        };
        if (space.profileId) out.profileId = space.profileId;
        return out;
      }),
    };
  }

  async claimTaskSpace(...args) {
    const [id, name] = args;
    if (
      args.length < 1 ||
      args.length > 2 ||
      typeof id !== "number" ||
      (name !== undefined && typeof name !== "string")
    ) {
      throw invalidArgument(
        "ego.claimTaskSpace(id, name?) expects a numeric task space id and an optional name.",
      );
    }
    const space = this.#spaceById(id);
    if (!space) {
      return errorObject(
        `Task space not found: ${id}`,
        "EGO_TASK_SPACE_NOT_FOUND",
      );
    }
    if (name !== undefined) {
      space.name = name;
      space.taskId = name;
    }
    space.createdBy = "agent";
    space.ownership = "agent";
    await this.#save();
    return { taskId: space.taskId, id: space.id, name: space.name };
  }

  useTaskSpace(...args) {
    const [id] = args;
    if (args.length !== 1 || typeof id !== "number") {
      throw invalidArgument("ego.useTaskSpace(id) expects a numeric task id.");
    }
    // Per native-bindings-api.md: selecting the local context only — no
    // creation, no validation, and no ownership gating. Operations performed
    // afterwards enforce ownership themselves; useTaskSpace must never fail
    // with EGO_TASK_SPACE_USER_IN_CONTROL, otherwise takeOverTaskSpace(id)
    // could never select a user-held space to take over.
    this.#selectedId = id;
    return id;
  }

  async closeTaskSpace(...args) {
    if (args.length > 0) {
      throw invalidArgument("ego.closeTaskSpace() expects no arguments.");
    }
    const { space, error } = this.#requireSelectedSpace();
    if (error) return error;
    if (isUserControlled(space)) return USER_IN_CONTROL();
    const transport = await this.#transportFor(space.profileId);
    for (const targetId of [...space.targetIds]) {
      await transport.call("Target.closeTarget", { targetId }).catch(() => {});
      this.#sessions.delete(`${space.profileId || "Default"}::${targetId}`);
    }
    this.#state.spaces = this.#state.spaces.filter((s) => s.id !== space.id);
    const id = space.id;
    if (this.#selectedId === id) this.#selectedId = null;
    await this.#save();
    return `${id} task space closed.`;
  }

  async completeTaskSpace(...args) {
    if (args.length > 0) {
      throw invalidArgument("ego.completeTaskSpace() expects no arguments.");
    }
    const { space, error } = this.#requireSelectedSpace();
    if (error) return error;
    if (isUserControlled(space)) return USER_IN_CONTROL();
    space.ownership = "user";
    space.createdBy = "user";
    await this.#save();
    return `${space.id} task space completed.`;
  }

  async handOffTaskSpace(...args) {
    if (args.length > 0) {
      throw invalidArgument("ego.handOffTaskSpace() expects no arguments.");
    }
    const { space, error } = this.#requireSelectedSpace();
    if (error) return error;
    // An agent-owned space handed to the user becomes "agentDelegatedToUser"
    // (still agent-owned, control temporarily with the user — see the
    // ownership policy in the SDK's helpers.ts). A user's own space stays
    // "user". Both states block the command set with
    // EGO_TASK_SPACE_USER_IN_CONTROL until takeOverTaskSpace().
    if (space.ownership !== "user") space.ownership = "agentDelegatedToUser";
    await this.#save();
    return `${space.id} has been handed off to the user.`;
  }

  async takeOverTaskSpace(...args) {
    if (args.length > 0) {
      throw invalidArgument("ego.takeOverTaskSpace() expects no arguments.");
    }
    const { space, error } = this.#requireSelectedSpace();
    if (error) return error;
    space.ownership = "agent";
    await this.#save();
    return `${space.id} has been taken over by the agent.`;
  }

  async setAgentTaskState(...args) {
    const [stateText] = args;
    if (args.length !== 1 || typeof stateText !== "string") {
      throw invalidArgument(
        "ego.setAgentTaskState(state) expects a string state.",
      );
    }
    const { space, error } = this.#requireSelectedSpace();
    if (error) return error;
    if (isUserControlled(space)) return USER_IN_CONTROL();
    space.stateText = stateText;
    await this.#save();
    return `${space.id} state updated.`;
  }

  // ------------------------------------------------------------------
  // Tabs
  // ------------------------------------------------------------------

  async #targetInfoMap(transport) {
    const map = new Map();
    try {
      const { targetInfos } = await transport.call("Target.getTargets");
      for (const info of targetInfos || []) map.set(info.targetId, info);
    } catch {
      // Browser unavailable: callers surface empty inventories.
    }
    return map;
  }

  async createTab(...args) {
    const [url] = args;
    if (args.length !== 1 || typeof url !== "string") {
      throw invalidArgument("ego.createTab(url) expects a string url.");
    }
    const { space, error } = this.#requireSelectedSpace();
    if (error) return error;
    if (isUserControlled(space)) return USER_IN_CONTROL();
    const transport = await this.#transportFor(space.profileId);
    const { targetId } = await transport.call("Target.createTarget", {
      url,
    });
    space.targetIds.push(targetId);
    space.activeTargetId = targetId;
    await this.#save();
    return { targetId };
  }

  async listTabs(...args) {
    if (args.length > 0) {
      throw invalidArgument("ego.listTabs() expects no arguments.");
    }
    const { space, error } = this.#requireSelectedSpace();
    if (error) return error;
    if (isUserControlled(space)) return USER_IN_CONTROL();
    const transport = await this.#transportFor(space.profileId);
    if (space.targetIds.length === 0) {
      // Heal spaces created before initial-tab support (or whose tabs all
      // died): a task space always has its managed blank page.
      const { targetId } = await transport.call("Target.createTarget", {
        url: "about:blank",
      });
      space.targetIds.push(targetId);
      space.activeTargetId = targetId;
      await this.#save();
    }
    const infos = await this.#targetInfoMap(transport);
    // Adopt popup targets opened by this space's pages. A window.open() /
    // target=_blank target is created by Chromium outside the binding's own
    // createTab path, so it is not in space.targetIds yet — but the native
    // binding reports it as a tab of the opener's space (TargetInfo.openerId
    // names the opener), and the SDK's popup receipts, popup waiter and
    // background discovery all require it to appear in listTabs(). Without
    // this, popups were invisible to task.tabs() and could never be adopted.
    // Scoping is by opener chain only: a target with no opener, or an opener
    // from another space, is never claimed. Repeat to a fixpoint so a popup
    // opened by a popup is adopted in the same pass.
    let adoptedAny = false;
    let adopted = true;
    while (adopted) {
      adopted = false;
      for (const info of infos.values()) {
        if (info.type !== "page") continue;
        if (space.targetIds.includes(info.targetId)) continue;
        if (info.openerId && space.targetIds.includes(info.openerId)) {
          space.targetIds.push(info.targetId);
          adopted = true;
          adoptedAny = true;
        }
      }
    }
    if (adoptedAny) await this.#save();
    const tabs = [];
    space.targetIds.forEach((targetId, index) => {
      const info = infos.get(targetId);
      if (!info) return;
      tabs.push({
        index,
        targetId,
        url: info.url,
        title: info.title,
        active: targetId === space.activeTargetId,
      });
    });
    return { tabs };
  }

  // ------------------------------------------------------------------
  // Snapshot / UI helpers
  // ------------------------------------------------------------------

  async #sessionFor(profileId, targetId, transport = null) {
    const key = `${profileId || "Default"}::${targetId}`;
    const existing = this.#sessions.get(key);
    if (existing) return existing;
    const t = transport ?? (await this.#transportFor(profileId));
    const { sessionId } = await t.call("Target.attachToTarget", {
      targetId,
      flatten: true,
    });
    this.#sessions.set(key, sessionId);
    return sessionId;
  }

  /**
   * PDF viewer download shim (Linux port stopgap — see README Known gaps).
   *
   * Stock Chromium's built-in PDF viewer saves through
   * chrome.fileSystem.chooseEntry, a native save dialog that writes the file
   * directly: no download-manager item is ever created, so the SDK's
   * waitForEvent("download") can never resolve — headless it auto-cancels
   * ("User cancelled"), headed it waits on a human. The original app's
   * viewer download goes through the download manager instead, which is
   * what the official e2e suite asserts (URL, filename, bytes, hash).
   *
   * The shim makes stock Chrome behave that way, without touching the
   * viewer or the test: when a viewer target appears, its chooseEntry is
   * redirected to post the PDF URL to the parent tab, and every page tab
   * carries an inert listener that turns that post into a same-origin
   * <a download> click — a genuine download-manager download of the same
   * URL, with the real URL and Content-Disposition filename in the event.
   *
   * Both installs are idempotent (window flags) and best-effort: a failure
   * here must never break normal browsing. Runs on viewer-target creation
   * and on first connect (viewers created before this process attached).
   * Each half is also registered with Page.addScriptToEvaluateOnNewDocument,
   * because a plain evaluate races navigation: the popup tab is still
   * navigating when its target is created, and a listener evaluated into
   * the pre-navigation document is wiped before the PDF document arrives.
   * TODO(browser): remove when the viewer download goes through the
   * download manager natively.
   */
  async #installPdfViewerSupport(profileId) {
    // Use the cached transport only: this shim must never resurrect a
    // browser connection. The CLI closes the pool when the script ends
    // (pool.closeAll), and a debounced install firing after that would
    // otherwise re-create the transport — a live WebSocket that keeps the
    // process from exiting. No live transport means nothing to install
    // into, so just return.
    const transport = this.#pool.cachedTransport(profileId);
    if (!transport) return;
    let targetInfos;
    try {
      ({ targetInfos } = await transport.call("Target.getTargets"));
    } catch {
      return;
    }
    const viewers = (targetInfos || []).filter(
      (info) =>
        typeof info.url === "string" &&
        info.url.startsWith(PDF_VIEWER_URL_PREFIX),
    );
    // Only new viewers need work. Unrelated target events (an OOPIF
    // appearing, a tab navigating) must not re-run the install for
    // viewers that are already done.
    const newViewers = viewers.filter(
      (viewer) => !this.#pdfInstalledViewers.has(viewer.targetId),
    );
    if (newViewers.length === 0) return;
    // Tab listeners first: the viewer patch can fire as soon as it is in.
    // A plain Runtime.evaluate is not enough: the tab that opens a PDF is
    // still navigating when its target is created, so a listener evaluated
    // into the pre-navigation document is wiped by the navigation and the
    // viewer post then has nobody to hear it (the viewer patch, by
    // contrast, lives in the viewer document, which is created by the
    // navigation). Register the listener with
    // Page.addScriptToEvaluateOnNewDocument as well, so every document the
    // tab ever loads — including the PDF document that arrives after the
    // install — carries it. The immediate evaluate covers documents that
    // are already loaded (first-connect reconcile, pre-existing tabs).
    //
    // Install the listener ONLY in the tab that hosts each viewer (the
    // viewer iframe's parent target). Attaching to every page tab breaks
    // the SDK's per-page session tracking: the SDK resolves a page's
    // network sessions from a session it registered itself, and console
    // suppression is per session, so a binding-owned session on an
    // unrelated page corrupts both (Page load states, Page automation
    // hooks). The install must touch nothing but the PDF tab.
    const byId = new Map(
      (targetInfos || []).map((info) => [info.targetId, info]),
    );
    for (const viewer of newViewers) {
      const parent =
        viewer.parentId !== undefined && viewer.parentId !== null
          ? byId.get(viewer.parentId)
          : undefined;
      let listenerOk = false;
      if (parent && parent.type === "page") {
        listenerOk = await this.#installPdfListener(
          transport,
          profileId,
          parent,
        );
      } else {
        // Fallback for a viewer with no parent link: PDF tabs by URL.
        for (const info of targetInfos || []) {
          if (
            info.type === "page" &&
            typeof info.url === "string" &&
            /\.pdf($|[?#])/i.test(info.url)
          ) {
            listenerOk =
              (await this.#installPdfListener(transport, profileId, info)) ||
              listenerOk;
          }
        }
      }
      const patchOk = await this.#installViewerPatch(
        transport,
        profileId,
        viewer.targetId,
      );
      // Only mark fully installed when both halves landed; a failure
      // leaves the viewer for a later trigger to retry.
      if (listenerOk && patchOk) {
        this.#pdfInstalledViewers.add(viewer.targetId);
      }
    }
  }

  /**
   * Install the download listener in one page tab (the PDF tab hosting a
   * viewer). Returns true when the listener is in place (installed or
   * already there). Best-effort: never throws.
   */
  async #installPdfListener(transport, profileId, info) {
    try {
      const sessionId = await this.#sessionFor(
        profileId,
        info.targetId,
        transport,
      );
      const evaluated = await transport.call(
        "Runtime.evaluate",
        { expression: PDF_DOWNLOAD_LISTENER_SOURCE, returnByValue: true },
        sessionId,
      );
      const value = evaluated && evaluated.result && evaluated.result.value;
      const injectKey = `${profileId || "Default"}::${info.targetId}::listener`;
      if (!this.#pdfInjected.has(injectKey)) {
        try {
          await transport.call(
            "Page.addScriptToEvaluateOnNewDocument",
            { source: PDF_DOWNLOAD_LISTENER_SOURCE },
            sessionId,
          );
          this.#pdfInjected.add(injectKey);
        } catch {
          // The immediate evaluate above is the fallback; a failed
          // registration only loses future navigations of this tab.
        }
      }
      return value === "installed" || value === "already";
    } catch {
      // Best effort; a missing listener only loses this viewer download.
      return false;
    }
  }

  /**
   * Install the chooseEntry redirect in one viewer target. The viewer
   * document may not exist yet at targetCreated time, so retry until the
   * patch reports installed or the window closes.
   */
  async #installViewerPatch(transport, profileId, targetId) {
    // Register the patch for every future viewer document too, so a viewer
    // reload cannot drop it (same navigation hazard as the tab listener).
    const injectKey = `${profileId || "Default"}::${targetId}::patch`;
    if (!this.#pdfInjected.has(injectKey)) {
      try {
        const sessionId = await this.#sessionFor(
          profileId,
          targetId,
          transport,
        );
        await transport.call(
          "Page.addScriptToEvaluateOnNewDocument",
          { source: PDF_VIEWER_PATCH_SOURCE },
          sessionId,
        );
        this.#pdfInjected.add(injectKey);
      } catch {
        // The retry loop below is the fallback for the current document.
      }
    }
    for (let attempt = 0; attempt < 40; attempt++) {
      try {
        const sessionId = await this.#sessionFor(
          profileId,
          targetId,
          transport,
        );
        const evaluated = await transport.call(
          "Runtime.evaluate",
          { expression: PDF_VIEWER_PATCH_SOURCE, returnByValue: true },
          sessionId,
        );
        const value =
          evaluated && evaluated.result && evaluated.result.value;
        if (value === "patched" || value === "already") return true;
      } catch {
        // Target gone or context not ready yet; retry below.
      }
      // Unref'd: a stuck retry must not keep the CLI process alive after
      // the script ends (the install is best-effort).
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 200);
        if (typeof timer.unref === "function") timer.unref();
      });
    }
    return false;
  }

  async snapshot(...args) {
    const [options] = args;
    if (
      args.length > 1 ||
      (options !== undefined &&
        (typeof options !== "object" || options === null))
    ) {
      throw invalidArgument(
        "ego.snapshot(options?) expects an options object with scope 'only_within_viewport', 'full_page', or 'subtree'.",
      );
    }
    const space = this.#selectedSpace();
    if (!space) {
      throw egoError("Task space not selected", "EGO_TASK_SPACE_NOT_SELECTED");
    }
    if (isUserControlled(space)) {
      throw egoError(
        "The task is under user control",
        "EGO_TASK_SPACE_USER_IN_CONTROL",
      );
    }
    // Page.snapshot pins the capture to its Page by targetId (protocol 2);
    // the tab must belong to the selected task space.
    let targetId = space.activeTargetId || space.targetIds[0];
    if (options && options.targetId !== undefined) {
      if (
        typeof options.targetId !== "string" ||
        !space.targetIds.includes(options.targetId)
      ) {
        throw egoError(
          "Snapshot target does not belong to the current task space",
          "EGO_WEB_CONTENTS_UNAVAILABLE",
        );
      }
      targetId = options.targetId;
    }
    if (!targetId) {
      throw egoError(
        "No web contents in the current task space",
        "EGO_WEB_CONTENTS_UNAVAILABLE",
      );
    }
    let sessionId;
    try {
      sessionId = await this.#sessionFor(space.profileId, targetId);
    } catch (error) {
      throw egoError(error.message, "EGO_WEB_CONTENTS_UNAVAILABLE");
    }
    const transport = await this.#transportFor(space.profileId);
    return buildSnapshot(transport, sessionId, options || {});
  }

  async animationHighlightMouseToPosition(...args) {
    const [x, y] = args;
    if (
      args.length !== 2 ||
      typeof x !== "number" ||
      typeof y !== "number"
    ) {
      throw invalidArgument(
        "ego.animationHighlightMouseToPosition(x, y) expects two numeric coordinates.",
      );
    }
    const { space, error } = this.#requireSelectedSpace();
    if (error) return error;
    if (isUserControlled(space)) return USER_IN_CONTROL();
    // Headless Linux has no compositor overlay yet; the call is accepted so
    // scripts behave identically. Tracked as a known gap in progress.md.
    return `${space.id} mouse highlight shown.`;
  }

  // ------------------------------------------------------------------
  // Raw CDP channel
  // ------------------------------------------------------------------

  sendCDPMessage(...args) {
    const [message] = args;
    if (args.length !== 1 || typeof message !== "string") {
      throw invalidArgument(
        "ego.sendCDPMessage(message) expects a string message.",
      );
    }
    const fail = (errorMessage, errorCode) => {
      queueMicrotask(() => {
        if (typeof this.onSendCDPMessageError === "function") {
          try {
            this.onSendCDPMessageError(errorMessage, errorCode);
          } catch {
            // Error callbacks must not break the sender.
          }
        }
      });
    };
    const space = this.#selectedSpace();
    if (this.#selectedId === null || !space) {
      fail("Task space not selected", "EGO_TASK_SPACE_NOT_SELECTED");
      return undefined;
    }
    if (isUserControlled(space)) {
      fail(
        "The task is under user control",
        "EGO_TASK_SPACE_USER_IN_CONTROL",
      );
      return undefined;
    }
    // The egoAutomated domain is emulated by the binding itself (stock
    // Chromium has no such domain); answer it here instead of forwarding
    // the call to the browser, where it would fail with "wasn't found".
    try {
      const parsed = JSON.parse(message);
      if (
        parsed &&
        typeof parsed.method === "string" &&
        parsed.method.startsWith("egoAutomated.") &&
        this.#handleEgoAutomated(parsed)
      ) {
        return undefined;
      }
    } catch {
      // Not JSON or an unexpected shape: forward unchanged.
    }
    // Keep the space's tab model in sync with tab switches issued through
    // the raw CDP channel: the SDK's switchTab helper sends
    // Target.activateTarget directly, bypassing the binding's tab APIs.
    // The native binding owns the tab model; the virtual layer must too,
    // or listTabs().active drifts from what the agent just activated.
    try {
      const parsed = JSON.parse(message);
      if (
        parsed &&
        parsed.method === "Target.activateTarget" &&
        parsed.params &&
        typeof parsed.params.targetId === "string" &&
        space.targetIds.includes(parsed.params.targetId)
      ) {
        space.activeTargetId = parsed.params.targetId;
        this.#save().catch(() => {});
      }
    } catch {
      // Not JSON or an unexpected shape: forward unchanged.
    }
    // The binding surface is synchronous, but the profile's browser may
    // not be connected yet in this process. A cached transport is the
    // common case (every async binding call warms it); otherwise connect
    // in the background and deliver the message once the channel is up,
    // mirroring the native "requires a CDP channel" error only when the
    // channel is actually gone.
    const cached = this.#pool.cachedTransport(space.profileId);
    if (cached) {
      if (cached.closed) {
        const error = new TypeError(
          "ego.sendCDPMessage(message) requires a CDP channel.",
        );
        error.error_code = "EGO_CDP_CHANNEL_UNAVAILABLE";
        throw error;
      }
      cached.sendRuntimeMessage(message);
      return undefined;
    }
    this.#transportFor(space.profileId).then(
      (transport) => transport.sendRuntimeMessage(message),
      (error) => fail(error.message || String(error), "EGO_CDP_SEND_FAILED"),
    );
    return undefined;
  }
}
