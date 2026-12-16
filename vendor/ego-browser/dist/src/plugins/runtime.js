import {
  createHook
} from "node:async_hooks";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createRoundConsole } from "../output-sink.js";
import { validatePublicApiOptions } from "../public-api-schema.js";
import {
  browserCdp,
  heldInputEntries,
  markInputCleanedUp,
  markInputReleased
} from "../browser-runtime.js";
import { withPage } from "../native-gate.js";
import {
  pluginRunContext,
  resetAmbientInput,
  runAmbientCleanups,
  runWithAbortSignal,
  runWithoutAbortSignal
} from "../plugin-hooks.js";
import { PluginError, attributePluginError } from "./errors.js";
import {
  formatSchemaIssues,
  schemaCallExample,
  schemaCallShape,
  schemaResultShape,
  validateJsonSchema
} from "./json-schema.js";
import {
  apiIncompatibility,
  entryFile,
  parseCommandRef
} from "./manifest.js";
import { notePluginUsed } from "./hints.js";
import {
  installedBundleIntact,
  isDelisted,
  loadOfficialCatalog,
  officialIndexUnavailable,
  readLock,
  resolveInstalled,
  markInstalledDirUsed,
  snapshotLocalPlugin,
  scanLocalPlugins
} from "./store.js";
import { maintenanceLaunched, requestPluginMaintenance } from "./background.js";
const DEFAULT_PLUGIN_TIMEOUT_MS = 12e4;
let helperContextFactory = () => ({});
function setPluginHelperContext(factory) {
  helperContextFactory = factory;
}
async function runPluginCommand(page, task, ref, args = {}, options = {}) {
  const { id, command } = parseCommandRef(ref);
  const timeoutMs = readTimeout(options);
  const deadline = Date.now() + timeoutMs;
  try {
    const plugin = resolveForRun(id);
    notePluginUsed(page.spaceId, task.name, id);
    try {
      return await executeCommand(
        plugin,
        command,
        args,
        page,
        task,
        timeoutMs,
        deadline
      );
    } catch (error) {
      if (error instanceof PluginError && error.code === "SITE_CHANGED" && plugin.source === "official") {
        requestPluginMaintenance();
      }
      throw error;
    }
  } catch (error) {
    await maintenanceLaunched();
    throw error;
  }
}
function readTimeout(options) {
  if (options === void 0) return DEFAULT_PLUGIN_TIMEOUT_MS;
  validatePublicApiOptions("Page.runPlugin", options);
  return options.timeout ?? DEFAULT_PLUGIN_TIMEOUT_MS;
}
function resolveForRun(id) {
  const plugin = resolveSource(id);
  const incompatible = apiIncompatibility(plugin.manifest);
  if (incompatible) {
    throw new PluginError("PLUGIN_BROKEN", incompatible, {
      plugin: id,
      nextStep: "Update Ego Lite, or use a version of the plugin written for this API."
    });
  }
  return plugin;
}
const DELISTED_NEXT_STEP = "Fall back to page.snapshot() and hand-written page code for this task.";
function delistedError(id) {
  requestPluginMaintenance();
  return new PluginError(
    "PLUGIN_NOT_FOUND",
    `official plugin ${id} was removed from the official plugin index`,
    { plugin: id, nextStep: DELISTED_NEXT_STEP }
  );
}
const BACKGROUND_NEXT_STEP = "Ego downloads official plugins in the background; fall back to page.snapshot() and hand-written page code for this task, and use the plugin in a later round.";
function resolveSource(id) {
  const local = scanLocalPlugins().plugins.find(
    (plugin) => plugin.manifest.id === id
  );
  const catalog = loadOfficialCatalog();
  if (local) return local;
  if (isDelisted(catalog, id, readLock().plugins[id])) {
    throw delistedError(id);
  }
  let installed;
  try {
    installed = resolveInstalled(id);
  } catch (error) {
    const detail = error?.message || String(error);
    if (readLock().plugins[id]?.source === "official") {
      requestPluginMaintenance();
      throw new PluginError(
        "PLUGIN_BROKEN",
        `the installed files of ${id} are damaged and will be reinstalled: ${detail}`,
        { plugin: id, nextStep: BACKGROUND_NEXT_STEP, cause: error }
      );
    }
    throw new PluginError(
      "PLUGIN_BROKEN",
      `the installed files of ${id} are damaged: ${detail}`,
      {
        plugin: id,
        nextStep: `Reinstall it: removePlugin(${JSON.stringify(id)}), then installPlugin(source, { allowThirdParty: true }) if the user still wants it.`,
        cause: error
      }
    );
  }
  if (installed?.source === "third-party") {
    if (catalog.plugins.has(id)) {
      throw new PluginError(
        "PLUGIN_BROKEN",
        `third-party plugin ${id} uses the id of an official plugin; remove it with removePlugin(${JSON.stringify(id)}) and use the official one`,
        { plugin: id }
      );
    }
    assertIntact(installed);
    return installed;
  }
  if (installed) return checkOfficial(installed);
  const known = catalog.plugins.has(id);
  const unavailable = officialIndexUnavailable();
  if (known || unavailable) {
    requestPluginMaintenance();
    throw new PluginError(
      "PLUGIN_NOT_FOUND",
      known ? `official plugin ${id} is not downloaded yet` : `no plugin ${JSON.stringify(id)} is installed, and ${unavailable}`,
      { plugin: id, nextStep: BACKGROUND_NEXT_STEP }
    );
  }
  throw new PluginError(
    "PLUGIN_NOT_FOUND",
    `no plugin with id ${JSON.stringify(id)} is installed or published`,
    { plugin: id }
  );
}
function checkOfficial(installed) {
  const id = installed.manifest.id;
  const version = installed.manifest.version;
  if (!isIntact(installed)) {
    requestPluginMaintenance();
    throw new PluginError(
      "PLUGIN_BROKEN",
      `installed files of ${id}@${version} changed after installation and will be reinstalled (${installed.dir}). To edit a plugin, copy it into the local plugins directory instead`,
      { plugin: id, nextStep: BACKGROUND_NEXT_STEP }
    );
  }
  return installed;
}
function isIntact(plugin) {
  if (!plugin.integrity) return true;
  return installedBundleIntact(plugin.manifest.id, {
    version: plugin.manifest.version,
    integrity: plugin.integrity
  });
}
function assertIntact(plugin) {
  if (isIntact(plugin)) return;
  throw new PluginError(
    "PLUGIN_BROKEN",
    `installed files of ${plugin.manifest.id}@${plugin.manifest.version} changed after installation (${plugin.dir}). To edit a plugin, copy it into the local plugins directory instead`,
    {
      plugin: plugin.manifest.id,
      nextStep: `Reinstall it with installPlugin(...) or ${plugin.source === "official" ? `updatePlugin(${JSON.stringify(plugin.manifest.id)})` : "removePlugin()"}; meanwhile fall back to page.snapshot() and hand-written page code.`
    }
  );
}
async function executeCommand(plugin, commandName, rawArgs, page, task, timeoutMs, deadline) {
  const { manifest } = plugin;
  const ref = `${manifest.id}/${commandName}`;
  const command = Object.hasOwn(manifest.commands, commandName) ? manifest.commands[commandName] : void 0;
  if (!command) {
    throw new PluginError(
      "PLUGIN_NOT_FOUND",
      `${manifest.id} has no command ${JSON.stringify(commandName)}. Commands: ${commandList(manifest)}`,
      { plugin: ref, nextStep: "Call one of the listed commands." }
    );
  }
  const argsInput = rawArgs === void 0 ? {} : rawArgs;
  const { value: args, issues } = validateJsonSchema(
    command.args || { type: "object" },
    argsInput,
    { applyDefaults: true }
  );
  if (issues.length > 0) {
    throw new PluginError(
      "INVALID_ARGS",
      `${formatSchemaIssues(issues)}. Expected: ${schemaCallExample(ref, command.args)}; arguments: ${describeArgs(command.args)}`,
      { plugin: ref }
    );
  }
  if (Date.now() >= deadline) {
    throw new PluginError("TIMEOUT", `did not finish within ${timeoutMs} ms`, {
      plugin: ref
    });
  }
  if (plugin.source !== "local") markInstalledDirUsed(plugin.dir);
  const roundConsole = createRoundConsole();
  const controller = new AbortController();
  const finished = () => new PluginError(
    "PLUGIN_BROKEN",
    "the command already returned; work it left running may not use the browser",
    { plugin: ref }
  );
  const cancelled = () => new PluginError(
    "TIMEOUT",
    `stopped after ${timeoutMs} ms; the plugin may not use the Page any more`,
    { plugin: ref }
  );
  const guard = abortGuard(controller.signal, cancelled);
  const context = {
    ...guard.guardHelpers(helperContextFactory()),
    page: guard.guardObject(page),
    task: guard.guardObject(task),
    /** Aborted when the command times out; long loops can stop early. */
    signal: controller.signal,
    console: roundConsole,
    plugin: {
      id: manifest.id,
      version: manifest.version,
      command: commandName,
      source: plugin.source,
      dir: plugin.dir
    },
    PluginError,
    fail(code, message, details) {
      throw new PluginError(code, message, { plugin: ref, details });
    }
  };
  let timer;
  let result;
  const liveness = {
    signal: controller.signal,
    cancelled: false,
    handles: /* @__PURE__ */ new Map(),
    childCleanups: /* @__PURE__ */ new Set()
  };
  const parent = pluginRuns.getStore();
  if (parent?.signal.aborted) throw cancelled();
  let rejectOnParentAbort = () => {
  };
  const parentAborted = new Promise((_, reject) => {
    rejectOnParentAbort = reject;
  });
  parentAborted.catch(() => {
  });
  let finishChildCleanup = () => {
  };
  const onParentAbort = () => {
    parent.childCleanups.add(
      new Promise((resolve) => {
        finishChildCleanup = resolve;
      })
    );
    controller.abort(cancelled());
    rejectOnParentAbort(cancelled());
  };
  parent?.signal.addEventListener("abort", onParentAbort, { once: true });
  try {
    result = await Promise.race([
      parentAborted,
      // Loading counts toward the timeout: a stalled top-level await in the
      // entry or its imports must not hang the round.
      // Track the timers and handles the plugin creates, so a timed-out
      // plugin cannot keep the round's process alive.
      // Native operations the plugin queues are cancelled with it.
      trackPluginRun(
        liveness,
        () => runWithAbortSignal(
          controller.signal,
          () => loadEntry(plugin, commandName).then((run) => {
            if (controller.signal.aborted || Date.now() >= deadline) {
              throw cancelled();
            }
            return run(args, context);
          })
        )
      ),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(
            new PluginError(
              "TIMEOUT",
              `did not finish within ${timeoutMs} ms; the page may still be changing`,
              { plugin: ref }
            )
          ),
          Math.max(0, deadline - Date.now())
        );
      })
    ]);
    const checked = command.returns ? validateJsonSchema(command.returns, result) : void 0;
    if (Date.now() >= deadline) {
      throw new PluginError(
        "TIMEOUT",
        `did not finish within ${timeoutMs} ms; the page may still be changing`,
        { plugin: ref }
      );
    }
    if (command.returns && checked && checked.issues.length > 0) {
      throw new PluginError(
        "SITE_CHANGED",
        `the result no longer matches the declared ${schemaResultShape(command.returns)} shape (${formatSchemaIssues(checked.issues)})`,
        { plugin: ref, details: { issues: checked.issues } }
      );
    }
    controller.abort(finished());
    await releaseHeldInput(controller.signal);
    await runAmbientCleanups(controller.signal);
    await Promise.allSettled([...liveness.childCleanups]);
  } catch (error) {
    controller.abort(cancelled());
    await releaseHeldInput(controller.signal);
    await runAmbientCleanups(controller.signal);
    await Promise.allSettled([...liveness.childCleanups]);
    throw attributePluginError(error, ref);
  } finally {
    finishChildCleanup();
    clearTimeout(timer);
    parent?.signal.removeEventListener("abort", onParentAbort);
    releasePluginRun(liveness);
    endPluginRun(liveness);
  }
  return result;
}
const INPUT_RELEASE_TIMEOUT_MS = 3e3;
function releaseHeldInput(signal) {
  return runWithoutAbortSignal(() => releaseHeldInputNow(signal));
}
async function releaseHeldInputNow(signal) {
  markInputCleanedUp(signal);
  resetAmbientInput(signal);
  const entries = heldInputEntries(signal);
  if (entries.length === 0) return;
  const deadline = new AbortController();
  const release = async ([key, entry]) => {
    const { method, params, sessionId, spaceId, targetId } = entry;
    try {
      await browserCdp(method, params, sessionId, 1e3);
    } catch (error) {
      if (spaceId === void 0 || !targetId) throw error;
      await withPage(
        { spaceId, targetId },
        (scope) => {
          if (deadline.signal.aborted) throw deadline.signal.reason;
          return browserCdp(method, params, scope.sessionId, 2e3);
        },
        { sessionTimeoutMs: 2e3, signal: deadline.signal }
      );
    }
    markInputReleased(signal, key);
  };
  let timer;
  await Promise.race([
    Promise.allSettled(entries.map(release)),
    new Promise((resolve) => {
      timer = setTimeout(resolve, INPUT_RELEASE_TIMEOUT_MS);
    })
  ]);
  clearTimeout(timer);
  deadline.abort(new Error("input cleanup deadline passed"));
}
const pluginRuns = pluginRunContext;
const handleOwners = /* @__PURE__ */ new Map();
let livenessHook;
let activeRuns = 0;
let releasedRuns = 0;
function trackPluginRun(run, fn) {
  activeRuns += 1;
  if (!livenessHook) {
    livenessHook = createHook({
      init(asyncId, type, _trigger, resource) {
        if (type === "PROMISE") return;
        const current = pluginRuns.getStore();
        if (!current) return;
        const handle = resource;
        if (current.cancelled) {
          unrefHandle(handle);
          return;
        }
        current.handles.set(asyncId, handle);
        handleOwners.set(asyncId, current);
      },
      destroy(asyncId) {
        handleOwners.get(asyncId)?.handles.delete(asyncId);
        handleOwners.delete(asyncId);
      }
    });
  }
  livenessHook.enable();
  return pluginRuns.run(run, fn);
}
function releasePluginRun(run) {
  if (run.cancelled) return;
  run.cancelled = true;
  releasedRuns += 1;
  for (const [asyncId, handle] of run.handles) {
    unrefHandle(handle);
    handleOwners.delete(asyncId);
  }
  run.handles.clear();
}
function endPluginRun(run) {
  activeRuns -= 1;
  if (!run.cancelled) {
    for (const asyncId of run.handles.keys()) handleOwners.delete(asyncId);
    run.handles.clear();
  }
  if (activeRuns === 0 && releasedRuns === 0) livenessHook?.disable();
}
function unrefHandle(handle) {
  try {
    if (typeof handle?.unref === "function") handle.unref();
  } catch {
  }
}
const GUARDED_CLASSES = /* @__PURE__ */ new Set([
  "Page",
  "TaskSpace",
  "UnmanagedPage",
  "PageMouse",
  "PageKeyboard",
  "FileChooser",
  "Download"
]);
const SYNC_METHODS = /* @__PURE__ */ new Set([
  "TaskSpace.page",
  "TaskSpace.userPage",
  "PageKeyboard.modifierMask",
  "FileChooser.isMultiple",
  "Download.page",
  "Download.url",
  "Download.suggestedFilename"
]);
function abortGuard(signal, error) {
  const wrap = (value, depth = 0) => {
    if (!value || typeof value !== "object" || depth > 4) return value;
    if (GUARDED_CLASSES.has(value.constructor?.name)) {
      return guardObject(value);
    }
    if (Array.isArray(value)) {
      return value.map((item) => wrap(item, depth + 1));
    }
    if (Object.getPrototypeOf(value) === Object.prototype) {
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [
          key,
          wrap(item, depth + 1)
        ])
      );
    }
    return value;
  };
  const guardFunction = (fn, self, sync) => function guarded(...args) {
    if (signal.aborted) {
      const reason = signal.reason instanceof Error ? signal.reason : error();
      if (sync) throw reason;
      return Promise.reject(reason);
    }
    const result = fn.apply(self ?? this, args);
    if (!(result instanceof Promise)) return wrap(result);
    const guarded2 = result.then(wrap);
    guarded2.catch(() => {
    });
    return guarded2;
  };
  const guardObject = (target) => {
    if (!target || typeof target !== "object") return target;
    return new Proxy(target, {
      get(object, property) {
        const value = Reflect.get(object, property, object);
        return typeof value === "function" ? guardFunction(
          value,
          object,
          SYNC_METHODS.has(
            `${object.constructor?.name}.${String(property)}`
          )
        ) : wrap(value);
      }
    });
  };
  const guardHelpers = (helpers) => Object.fromEntries(
    Object.entries(helpers).map(([name, value]) => [
      name,
      typeof value === "function" ? guardFunction(
        value,
        void 0,
        // Helpers are async except the few that only read state.
        value.constructor?.name !== "AsyncFunction"
      ) : value
    ])
  );
  return { guardObject, guardHelpers };
}
async function loadEntry(plugin, commandName) {
  const { manifest } = plugin;
  const ref = `${manifest.id}/${commandName}`;
  const entry = entryFile(manifest.commands[commandName].entry);
  const path = join(plugin.dir, entry);
  let href = pathToFileURL(path).href;
  if (plugin.source === "local") {
    try {
      href = pathToFileURL(join(snapshotLocalPlugin(plugin.dir), entry)).href;
    } catch (error) {
      throw new PluginError(
        "PLUGIN_BROKEN",
        `could not read ${plugin.dir}: ${error?.message || String(error)}`,
        { plugin: ref, cause: error }
      );
    }
  }
  let module;
  try {
    module = await import(href);
  } catch (error) {
    throw new PluginError(
      "PLUGIN_BROKEN",
      `could not load ${path}: ${error?.message || String(error)}`,
      { plugin: ref, cause: error }
    );
  }
  const run = module.default ?? module.run;
  if (typeof run !== "function") {
    throw new PluginError(
      "PLUGIN_BROKEN",
      `${path} must export a default async function (args, context)`,
      { plugin: ref }
    );
  }
  return run;
}
function commandList(manifest) {
  return Object.entries(manifest.commands).map(([name, command]) => `${name} ${schemaCallShape(command.args)}`).join(", ");
}
function describeArgs(schema) {
  const properties = schema?.properties || {};
  const required = new Set(schema?.required || []);
  const parts = Object.entries(properties).map(([name, property]) => {
    const type = Array.isArray(property.type) ? property.type.join("|") : property.type;
    const extras = [];
    if (property.enum)
      extras.push(property.enum.map((v) => JSON.stringify(v)).join("|"));
    if (property.default !== void 0)
      extras.push(`default ${JSON.stringify(property.default)}`);
    if (property.minimum !== void 0 || property.maximum !== void 0) {
      extras.push(`${property.minimum ?? ""}..${property.maximum ?? ""}`);
    }
    return `${name}${required.has(name) ? "" : "?"}: ${type || "any"}${extras.length ? ` (${extras.join(", ")})` : ""}${property.description ? ` ${property.description}` : ""}`;
  });
  return parts.length ? parts.join("; ") : "none";
}
export {
  DEFAULT_PLUGIN_TIMEOUT_MS,
  resolveForRun,
  runPluginCommand,
  setPluginHelperContext
};
