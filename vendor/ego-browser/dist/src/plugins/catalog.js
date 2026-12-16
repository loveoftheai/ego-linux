import {
  schemaCallExample,
  schemaOptionalArgs,
  schemaResultShape
} from "./json-schema.js";
import { siteMatches, webUrl } from "./manifest.js";
import {
  isDelisted,
  loadOfficialCatalog,
  pickOfficialVersion,
  readLock,
  resolveInstalled,
  scanLocalPlugins
} from "./store.js";
function knownPlugins() {
  const catalog = loadOfficialCatalog();
  const lock = readLock();
  const local = scanLocalPlugins();
  const out = /* @__PURE__ */ new Map();
  for (const plugin of local.plugins) {
    out.set(plugin.manifest.id, {
      id: plugin.manifest.id,
      source: "local",
      installed: true,
      manifest: plugin.manifest,
      installedVersion: plugin.manifest.version,
      dir: plugin.dir
    });
  }
  for (const id of Object.keys(lock.plugins)) {
    if (out.has(id)) continue;
    const entry = lock.plugins[id];
    if (isDelisted(catalog, id, entry)) continue;
    let installed;
    let error;
    try {
      installed = resolveInstalled(id);
      if (!installed) error = "installed files are missing; run updatePlugin()";
    } catch (cause) {
      error = cause.message;
    }
    out.set(id, {
      id,
      source: entry.source,
      installed: true,
      manifest: installed?.manifest,
      installedVersion: entry.version,
      latestVersion: entry.source === "official" ? pickOfficialVersion(catalog, id)?.version : void 0,
      dir: installed?.dir,
      error
    });
  }
  for (const id of catalog.plugins.keys()) {
    if (out.has(id)) continue;
    const latest = pickOfficialVersion(catalog, id);
    if (!latest) continue;
    out.set(id, {
      id,
      source: "official",
      installed: false,
      manifest: latest.manifest,
      latestVersion: latest.version
    });
  }
  const scanErrors = local.errors.map((entry) => ({
    id: entry.dir,
    source: "local",
    installed: false,
    dir: entry.dir,
    error: entry.error
  }));
  return [...out.values(), ...scanErrors];
}
function describePlugin(plugin) {
  const manifest = plugin.manifest;
  const info = {
    id: plugin.id,
    name: manifest?.name,
    description: manifest?.description,
    source: plugin.source,
    installed: plugin.installed,
    version: plugin.installedVersion,
    latestVersion: plugin.latestVersion && plugin.latestVersion !== plugin.installedVersion ? plugin.latestVersion : void 0,
    domains: manifest?.domains || [],
    commands: Object.entries(manifest?.commands || {}).map(
      ([name, command]) => ({
        ref: `${plugin.id}/${name}`,
        call: schemaCallExample(`${plugin.id}/${name}`, command.args),
        optional: schemaOptionalArgs(command.args),
        returns: schemaResultShape(command.returns),
        description: command.description,
        // Only an explicit declaration counts, as for SITE_CHANGED retries.
        readOnly: command.readOnly === true,
        args: command.args?.properties
      })
    ),
    error: plugin.error,
    dir: plugin.source === "local" ? plugin.dir : void 0
  };
  for (const key of Object.keys(info)) {
    if (info[key] === void 0) delete info[key];
  }
  return info;
}
function filterPlugins(plugins, filter) {
  if (filter === void 0 || filter === null) return plugins;
  const options = typeof filter === "string" ? { url: filter } : filter;
  if (typeof options !== "object") {
    throw new TypeError(
      "plugins() takes a URL or hostname string, or { query?, url? }"
    );
  }
  let result = plugins;
  if (options.url) {
    const url = webUrl(options.url) || webUrl(`https://${options.url.replace(/^\/+/, "")}`);
    if (!url)
      throw new TypeError(
        `plugins() could not read a hostname from ${options.url}`
      );
    result = result.filter(
      (plugin) => plugin.manifest && siteMatches(url, plugin.manifest.domains)
    );
  }
  if (options.query) {
    const needle = options.query.toLowerCase();
    result = result.filter(
      (plugin) => JSON.stringify([
        plugin.id,
        plugin.manifest?.name,
        plugin.manifest?.description,
        plugin.manifest?.domains,
        Object.entries(plugin.manifest?.commands || {}).map(
          ([name, command]) => [name, command.description]
        )
      ]).toLowerCase().includes(needle)
    );
  }
  return result;
}
export {
  describePlugin,
  filterPlugins,
  knownPlugins
};
