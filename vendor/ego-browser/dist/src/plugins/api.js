import { setPageTouchedListener, setPluginRunner } from "../plugin-hooks.js";
import {
  describePlugin,
  filterPlugins,
  knownPlugins
} from "./catalog.js";
import { PluginError } from "./errors.js";
import {
  maintainPlugins,
  nextOfficialStep
} from "./maintenance.js";
import { requireSitePlugins } from "./feature.js";
import { notePageTouched } from "./hints.js";
import { apiIncompatibility } from "./manifest.js";
import {
  bundleFromOrigin,
  downloadOfficialBundle,
  installBundle,
  installBundleIf,
  installFailure,
  isDelisted,
  loadOfficialCatalog,
  parseThirdPartyOrigin,
  pickOfficialVersion,
  readLock,
  refreshOfficialIndex,
  removeInstalled,
  resolveInstalled,
  scanLocalPlugins,
  uninstallDelisted
} from "./store.js";
import { runPluginCommand, setPluginHelperContext } from "./runtime.js";
const INDEX_REFRESH_MS = 1e4;
const INSTALL_TIMEOUT_MS = 6e4;
function installPluginRuntime(helperContext) {
  setPluginHelperContext(helperContext);
  setPluginRunner(async (page, task, ref, args, options) => {
    await requireSitePlugins();
    return runPluginCommand(page, task, ref, args, options);
  });
  setPageTouchedListener(notePageTouched);
}
async function plugins(filter) {
  return filterPlugins(knownPlugins(), filter).map(describePlugin);
}
async function installPlugin(source, options = {}) {
  if (typeof source !== "string" || !source) {
    throw new TypeError(
      "installPlugin(source, { allowThirdParty? }) needs a source string"
    );
  }
  for (const key of Object.keys(options || {})) {
    if (key !== "allowThirdParty") {
      throw new TypeError(`installPlugin received unknown option: ${key}`);
    }
  }
  const refresh = await refreshOfficialIndex(INDEX_REFRESH_MS);
  const catalog = loadOfficialCatalog();
  if (catalog.plugins.has(source)) {
    const version = pickOfficialVersion(catalog, source);
    if (!version) {
      throw new PluginError(
        "PLUGIN_NOT_FOUND",
        `no version of ${source} runs on this ego-browser; update Ego Lite`,
        { plugin: source }
      );
    }
    try {
      installBundle(await downloadOfficialBundle(version, INSTALL_TIMEOUT_MS), {
        source: "official"
      });
    } catch (error) {
      throw installFailure(source, error);
    }
    return infoFor(source);
  }
  if (/^[a-z0-9][a-z0-9.-]*$/.test(source)) {
    if (!catalog.indexed) {
      throw new PluginError(
        "PLUGIN_INSTALL_FAILED",
        `the official plugin index is unavailable (${refresh.error ?? "not fetched"}), so ${source} cannot be installed now`,
        { plugin: source }
      );
    }
    throw new PluginError(
      "PLUGIN_NOT_FOUND",
      `${source} is not an official plugin id`,
      { plugin: source, nextStep: "Run plugins() to list official plugins." }
    );
  }
  if (options.allowThirdParty !== true) {
    throw new PluginError(
      "PLUGIN_INSTALL_FAILED",
      `${source} is a third-party plugin. It is not reviewed by Ego and runs with the same access as your own scripts, including the user's signed-in sites`,
      {
        plugin: source,
        nextStep: "Install it only if the user explicitly asked for this plugin, by calling installPlugin(source, { allowThirdParty: true })."
      }
    );
  }
  const origin = parseThirdPartyOrigin(source);
  let bundle;
  try {
    bundle = await bundleFromOrigin(origin, INSTALL_TIMEOUT_MS);
  } catch (error) {
    throw installFailure(source, error);
  }
  const id = bundle.manifest.id;
  if (catalog.plugins.has(id)) {
    throw new PluginError(
      "PLUGIN_INSTALL_FAILED",
      `${source} declares id ${id}, which belongs to an official plugin`,
      {
        plugin: id,
        nextStep: `Use the official plugin: installPlugin(${JSON.stringify(id)}).`
      }
    );
  }
  const incompatible = apiIncompatibility(bundle.manifest);
  if (incompatible) {
    throw new PluginError("PLUGIN_INSTALL_FAILED", incompatible, {
      plugin: id,
      nextStep: "Update Ego Lite, or install an older version of the plugin."
    });
  }
  if (scanLocalPlugins().plugins.some((plugin) => plugin.manifest.id === id)) {
    throw new PluginError(
      "PLUGIN_INSTALL_FAILED",
      `a local plugin already uses id ${id}; local plugins take precedence`,
      {
        plugin: id,
        nextStep: "Remove the local copy first if you want the installed version."
      }
    );
  }
  const existing = readLock().plugins[id];
  if (existing?.source === "official") {
    throw new PluginError(
      "PLUGIN_INSTALL_FAILED",
      `third-party plugin ${id} uses the id of an installed official plugin`,
      {
        plugin: id,
        nextStep: `Use the official ${id} plugin, or give the third-party plugin another id.`
      }
    );
  }
  if (existing && existing.source === "third-party" && existing.origin && existing.origin !== source) {
    throw new PluginError(
      "PLUGIN_INSTALL_FAILED",
      `plugin id ${id} is already installed from ${existing.origin}`,
      {
        plugin: id,
        nextStep: `Run removePlugin(${JSON.stringify(id)}) first if the user wants to replace it.`
      }
    );
  }
  installBundle(bundle, { source: "third-party", origin: source });
  return infoFor(id);
}
const CHANGED_WHILE_DOWNLOADING = "skipped: removed or changed while downloading";
async function updatePlugin(id) {
  const refresh = await refreshOfficialIndex(INDEX_REFRESH_MS);
  const catalog = loadOfficialCatalog();
  const lock = readLock();
  const ids = id ? [id] : Object.keys(lock.plugins);
  if (id && !lock.plugins[id]) {
    throw new PluginError("PLUGIN_NOT_FOUND", `${id} is not installed`, {
      plugin: id
    });
  }
  const results = [];
  for (const pluginId of ids) {
    const entry = lock.plugins[pluginId];
    try {
      if (entry.source === "official" && !refresh.ok) {
        results.push({
          id: pluginId,
          from: entry.version,
          status: `failed: the official index could not be refreshed: ${refresh.error}`
        });
        continue;
      }
      if (entry.source === "official") {
        if (isDelisted(catalog, pluginId, entry)) {
          results.push({
            id: pluginId,
            from: entry.version,
            status: uninstallDelisted(pluginId, entry) ? "removed" : "skipped: changed meanwhile"
          });
          continue;
        }
        const step = nextOfficialStep(catalog, pluginId, entry);
        if (!step) {
          results.push({
            id: pluginId,
            from: entry.version,
            status: "up to date"
          });
          continue;
        }
        const installed = installBundleIf(
          await downloadOfficialBundle(step.version, INSTALL_TIMEOUT_MS),
          { source: "official" },
          entry
        );
        results.push({
          id: pluginId,
          from: entry.version,
          to: installed ? step.version.version : void 0,
          status: installed ? step.status : CHANGED_WHILE_DOWNLOADING
        });
      } else {
        if (!entry.origin) {
          results.push({
            id: pluginId,
            from: entry.version,
            status: "no origin recorded"
          });
          continue;
        }
        const bundle = await bundleFromOrigin(
          parseThirdPartyOrigin(entry.origin),
          INSTALL_TIMEOUT_MS
        );
        if (bundle.manifest.id !== pluginId) {
          throw new Error(
            `${entry.origin} now declares id ${bundle.manifest.id}`
          );
        }
        const incompatible = apiIncompatibility(bundle.manifest);
        if (incompatible) throw new Error(incompatible);
        const next = installBundleIf(
          bundle,
          { source: "third-party", origin: entry.origin },
          entry
        );
        results.push({
          id: pluginId,
          from: entry.version,
          to: next?.version,
          status: !next ? CHANGED_WHILE_DOWNLOADING : next.integrity === entry.integrity ? "up to date" : "updated"
        });
      }
    } catch (error) {
      results.push({
        id: pluginId,
        from: entry.version,
        status: `failed: ${error?.message || String(error)}`
      });
    }
  }
  return results;
}
async function removePlugin(id) {
  return removeInstalled(id);
}
async function runPluginMaintenance() {
  return maintainPlugins();
}
function infoFor(id) {
  const known = knownPlugins().find((plugin) => plugin.id === id);
  if (known) return describePlugin(known);
  let installed;
  try {
    installed = resolveInstalled(id);
  } catch {
  }
  return describePlugin({
    id,
    source: installed?.source || "third-party",
    installed: Boolean(installed),
    manifest: installed?.manifest,
    installedVersion: installed?.manifest.version
  });
}
function gated(helper) {
  return async (...args) => {
    await requireSitePlugins();
    return helper(...args);
  };
}
const pluginHelpers = {
  plugins: gated(plugins),
  installPlugin: gated(installPlugin),
  updatePlugin: gated(updatePlugin),
  removePlugin: gated(removePlugin),
  runPluginMaintenance: gated(runPluginMaintenance)
};
export {
  installPlugin,
  installPluginRuntime,
  pluginHelpers,
  plugins,
  removePlugin,
  runPluginMaintenance,
  updatePlugin
};
