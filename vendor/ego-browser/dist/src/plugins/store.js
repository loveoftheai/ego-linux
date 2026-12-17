import { execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync
} from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { pluginHomeDir } from "../env.js";
import { PluginError } from "./errors.js";
import {
  assertPluginId,
  MANIFEST_FILE,
  bundleIntegrity,
  compareVersions,
  entryFile,
  isApiCompatible,
  validateManifest
} from "./manifest.js";
const DEFAULT_OFFICIAL_INDEX_URL = "https://plugins.ego.app/index.json";
const INDEX_MAX_AGE_MS = 24 * 60 * 60 * 1e3;
const INDEX_RETRY_MS = 10 * 60 * 1e3;
const MAX_BUNDLE_BYTES = 2 * 1024 * 1024;
function pluginPaths(home = pluginHomeDir()) {
  return {
    home,
    installed: join(home, "installed"),
    local: join(home, "local"),
    lock: join(home, "lock.json"),
    indexCache: join(home, "index-cache.json"),
    hints: join(home, "hints-seen.json"),
    maintenance: join(home, "maintenance.json"),
    localSnapshots: join(home, "cache", "local")
  };
}
function ensureHome() {
  const paths = pluginPaths();
  mkdirSync(paths.installed, { recursive: true });
  mkdirSync(paths.local, { recursive: true });
  const packageJson = join(paths.home, "package.json");
  if (!existsSync(packageJson)) {
    writeFileSync(packageJson, '{ "type": "module" }\n');
  }
  return paths;
}
function readJsonFile(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return void 0;
  }
}
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
const HELD_OPEN_CODES = /* @__PURE__ */ new Set(["EPERM", "EACCES", "EBUSY"]);
const RENAME_RETRY_DELAYS_MS = [5, 10, 20, 40, 80, 160, 250, 250, 250, 250];
function writeJsonFile(path, value, rename = renameSync) {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}
`);
  for (let attempt = 0; ; attempt += 1) {
    try {
      rename(temporary, path);
      return;
    } catch (error) {
      const code = error.code;
      const delay = RENAME_RETRY_DELAYS_MS[attempt];
      if (!code || !HELD_OPEN_CODES.has(code) || delay === void 0) {
        rmSync(temporary, { force: true });
        throw error;
      }
      sleepSync(delay);
    }
  }
}
function readLock() {
  const lock = readJsonFile(pluginPaths().lock);
  const plugins = /* @__PURE__ */ Object.create(null);
  if (!lock || lock.format !== 1 || typeof lock.plugins !== "object") {
    return { format: 1, plugins };
  }
  return { ...lock, plugins: Object.assign(plugins, lock.plugins) };
}
function writeLock(lock) {
  ensureHome();
  writeJsonFile(pluginPaths().lock, lock);
}
const STORE_LOCK_WAIT_MS = 15e3;
const STORE_LOCK_STALE_MS = 6e4;
let storeLockDepth = 0;
function withStoreLock(fn, { waitMs = STORE_LOCK_WAIT_MS } = {}) {
  if (storeLockDepth > 0) {
    storeLockDepth += 1;
    try {
      return fn();
    } finally {
      storeLockDepth -= 1;
    }
  }
  ensureHome();
  const path = `${pluginPaths().lock}.lock`;
  const deadline = Date.now() + waitMs;
  for (; ; ) {
    try {
      mkdirSync(path);
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      try {
        if (Date.now() - statSync(path).mtimeMs > STORE_LOCK_STALE_MS) {
          rmSync(path, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `the plugin store is locked by another ego-browser process (${path})`
        );
      }
      sleepSync(25);
    }
  }
  storeLockDepth = 1;
  try {
    return fn();
  } finally {
    storeLockDepth = 0;
    rmSync(path, { recursive: true, force: true });
  }
}
function officialIndexUrl() {
  const configured = process.env.EGO_BROWSER_PLUGIN_INDEX;
  if (configured === void 0 || configured === "") {
    return DEFAULT_OFFICIAL_INDEX_URL;
  }
  if (["0", "off", "false", "none"].includes(configured.toLowerCase())) {
    return void 0;
  }
  return configured;
}
function readIndexCache() {
  return readJsonFile(pluginPaths().indexCache) || {};
}
function officialIndexIsStale(now = Date.now()) {
  if (!officialIndexUrl()) return false;
  const cache = readIndexCache();
  if (cache.url !== officialIndexUrl() || !cache.attemptedAt) return true;
  const maxAge = cache.error ? INDEX_RETRY_MS : INDEX_MAX_AGE_MS;
  return now - cache.attemptedAt > maxAge;
}
function officialIndexUnavailable() {
  const url = officialIndexUrl();
  if (!url) return "the official plugin index is disabled";
  const cache = readIndexCache();
  if (cache.url === url && cache.index) return void 0;
  return cache.url === url && cache.error ? `the official plugin index could not be fetched (${cache.error})` : "the official plugin index has not been fetched yet";
}
async function refreshOfficialIndex(timeoutMs) {
  const url = officialIndexUrl();
  if (!url) return { ok: false, error: "the official index is disabled" };
  const attemptedAt = Date.now();
  const update = (change) => {
    try {
      withStoreLock(() => {
        const current = readIndexCache();
        writeJsonFile(
          pluginPaths().indexCache,
          change(current.url === url ? current : {})
        );
      });
    } catch {
    }
  };
  try {
    const text = await readUrlText(url, timeoutMs);
    const index = parseIndex(JSON.parse(text), url);
    const fetchedAt = Date.now();
    update(
      (current) => (current.requestedAt ?? current.fetchedAt ?? 0) > attemptedAt ? current : { url, attemptedAt, requestedAt: attemptedAt, fetchedAt, index }
    );
    return { ok: true };
  } catch (error) {
    const message = error?.message || String(error);
    update((current) => ({
      ...current,
      url,
      attemptedAt: Math.max(current.attemptedAt ?? 0, attemptedAt),
      error: message
    }));
    return { ok: false, error: message };
  }
}
function loadOfficialCatalog() {
  const catalog = { plugins: /* @__PURE__ */ new Map(), indexed: false };
  const cache = readIndexCache();
  if (!cache.index || !cache.url || cache.url !== officialIndexUrl()) {
    return catalog;
  }
  catalog.indexed = true;
  const base = toUrl(cache.url);
  for (const plugin of cache.index.plugins) {
    catalog.plugins.set(plugin.id, {
      ...plugin,
      versions: plugin.versions.map((version) => ({
        ...version,
        bundleUrl: new URL(version.bundle, base).href
      }))
    });
  }
  return catalog;
}
function parseIndex(value, source) {
  const index = value;
  if (!index || index.format !== 1 || !Array.isArray(index.plugins)) {
    throw new Error(`${source} is not a plugin index (format 1)`);
  }
  for (const plugin of index.plugins) {
    if (typeof plugin?.id !== "string" || !Array.isArray(plugin.versions)) {
      throw new Error(`${source} has an invalid plugin entry`);
    }
    for (const version of plugin.versions) {
      validateManifest(
        version.manifest,
        `${source} ${plugin.id}@${version.version}`
      );
    }
    plugin.versions.sort((a, b) => compareVersions(b.version, a.version));
  }
  return index;
}
function pickOfficialVersion(catalog, id, { exact } = {}) {
  const plugin = catalog.plugins.get(id);
  if (!plugin) return void 0;
  return plugin.versions.find(
    (version) => isApiCompatible(version.manifest) && (exact === void 0 || version.version === exact)
  );
}
async function downloadOfficialBundle(version, timeoutMs) {
  const url = version.bundleUrl;
  const bundle = parseBundle(await readUrlText(url, timeoutMs), url);
  if (bundleIntegrity(bundle) !== version.integrity) {
    throw new Error(
      `${url} does not match the integrity recorded in the official index`
    );
  }
  return bundle;
}
function installedVersionDir(id, version, integrity) {
  return join(
    pluginPaths().installed,
    id,
    installedDirName(version, integrity)
  );
}
function installedDirName(version, integrity) {
  return `${version}+${integrity.replace(/^sha256-/, "").slice(0, 16)}`;
}
function installBundle(bundle, options) {
  return installBundleIf(bundle, options, void 0);
}
function installBundleIf(bundle, { source, origin }, expect) {
  ensureHome();
  const { id, version } = bundle.manifest;
  const integrity = bundleIntegrity(bundle);
  const target = installedVersionDir(id, version, integrity);
  const staging = join(
    pluginPaths().home,
    ".staging",
    `${id}-${process.pid}-${Date.now()}`
  );
  rmSync(staging, { recursive: true, force: true });
  try {
    writeStaging(staging, bundle);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
  return withStoreLock(() => {
    if (expect !== void 0) {
      const lock2 = readLock();
      const current2 = lock2.plugins[id];
      const unchanged = expect === null ? current2 === void 0 && !lock2.removed?.includes(id) : current2 !== void 0 && current2.version === expect.version && current2.integrity === expect.integrity;
      if (!unchanged) {
        rmSync(staging, { recursive: true, force: true });
        return void 0;
      }
    }
    if (installedDirIntact(target, integrity)) {
      rmSync(staging, { recursive: true, force: true });
    } else {
      const old = `${target}.old-${process.pid}-${Date.now()}`;
      mkdirSync(dirname(target), { recursive: true });
      if (existsSync(target)) renameSync(target, old);
      renameSync(staging, target);
      rmSync(old, { recursive: true, force: true });
    }
    const lock = readLock();
    const current = lock.plugins[id];
    const entry = {
      version,
      source,
      integrity,
      origin: origin ?? current?.origin,
      // The replaced content stays on disk (pruning keeps it) while a round
      // that loaded it may still be running.
      previous: current && (current.version !== version || current.integrity !== integrity) ? { version: current.version, integrity: current.integrity } : current?.previous,
      installedAt: (/* @__PURE__ */ new Date()).toISOString()
    };
    if (!entry.origin) delete entry.origin;
    if (!entry.previous) delete entry.previous;
    lock.plugins[id] = entry;
    if (lock.removed) lock.removed = lock.removed.filter((name) => name !== id);
    writeLock(lock);
    pruneVersions(id, [
      installedDirName(version, integrity),
      entry.previous && installedDirName(entry.previous.version, entry.previous.integrity)
    ]);
    return entry;
  });
}
function installedDirIntact(dir, integrity) {
  try {
    return bundleIntegrity(bundleFromDirectory(dir)) === integrity;
  } catch {
    return false;
  }
}
function writeStaging(staging, bundle) {
  for (const [path, content] of Object.entries(bundle.files)) {
    const destination = resolve(staging, path);
    if (!destination.startsWith(staging + sep)) {
      throw new Error(`bundle file ${path} escapes the plugin directory`);
    }
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, content);
  }
  writeFileSync(
    join(staging, MANIFEST_FILE),
    `${JSON.stringify(bundle.manifest, null, 2)}
`
  );
}
const LOCAL_SNAPSHOTS_KEPT = 3;
function pruneLocalSnapshots(root) {
  const entries = readdirSync(root).filter((name) => !name.includes(".staging-")).map((name) => ({ name, time: statSync(join(root, name)).mtimeMs })).sort((a, b) => b.time - a.time);
  for (const { name, time } of entries.slice(LOCAL_SNAPSHOTS_KEPT)) {
    if (Date.now() - time < PRUNE_GRACE_MS) continue;
    rmSync(join(root, name), { recursive: true, force: true });
  }
}
function snapshotLocalPlugin(dir) {
  const bundle = bundleFromDirectory(dir);
  const integrity = bundleIntegrity(bundle);
  const root = join(pluginPaths().localSnapshots, bundle.manifest.id);
  const target = join(root, integrity.replace(/^sha256-/, "").slice(0, 16));
  if (existsSync(join(target, MANIFEST_FILE))) {
    markInstalledDirUsed(target);
    return target;
  }
  const staging = `${target}.staging-${process.pid}-${Date.now()}`;
  try {
    writeStaging(staging, bundle);
    withStoreLock(() => {
      if (existsSync(join(target, MANIFEST_FILE))) {
        markInstalledDirUsed(target);
        return;
      }
      rmSync(target, { recursive: true, force: true });
      renameSync(staging, target);
      pruneLocalSnapshots(root);
    });
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  return target;
}
function pruneVersions(id, keep) {
  const dir = join(pluginPaths().installed, id);
  let names = [];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (keep.includes(name)) continue;
    const path = join(dir, name);
    try {
      if (Date.now() - statSync(path).mtimeMs < PRUNE_GRACE_MS) continue;
    } catch {
      continue;
    }
    rmSync(path, { recursive: true, force: true });
  }
}
const PRUNE_GRACE_MS = 60 * 6e4;
function markInstalledDirUsed(dir) {
  try {
    const now = /* @__PURE__ */ new Date();
    utimesSync(dir, now, now);
  } catch {
  }
}
function removeInstalled(id) {
  assertPluginId(id, "removePlugin");
  const root = resolve(pluginPaths().installed);
  const dir = resolve(root, id);
  if (dirname(dir) !== root) {
    throw new TypeError(`removePlugin refuses to delete ${dir}`);
  }
  return withStoreLock(() => {
    const lock = readLock();
    const existed = Boolean(lock.plugins[id]);
    const official = lock.plugins[id] ? lock.plugins[id].source === "official" : Boolean(officialIndexUnavailable()) || loadOfficialCatalog().plugins.has(id);
    if (official) {
      lock.removed = [.../* @__PURE__ */ new Set([...lock.removed || [], id])];
    }
    delete lock.plugins[id];
    writeLock(lock);
    rmSync(dir, { recursive: true, force: true });
    return existed;
  });
}
function isDelisted(catalog, id, entry) {
  return entry?.source === "official" && catalog.indexed && !catalog.plugins.has(id);
}
function uninstallDelisted(id, examined) {
  assertPluginId(id, "uninstallDelisted");
  const root = resolve(pluginPaths().installed);
  const dir = resolve(root, id);
  if (dirname(dir) !== root) {
    throw new TypeError(`uninstallDelisted refuses to delete ${dir}`);
  }
  return withStoreLock(() => {
    const lock = readLock();
    const current = lock.plugins[id];
    if (!current || current.source !== examined.source || current.version !== examined.version || current.integrity !== examined.integrity) {
      return false;
    }
    delete lock.plugins[id];
    writeLock(lock);
    rmSync(dir, { recursive: true, force: true });
    return true;
  });
}
function readInstalledBundle(id, version, integrity) {
  return bundleFromDirectory(installedVersionDir(id, version, integrity));
}
function resolveInstalled(id) {
  const entry = readLock().plugins[id];
  if (!entry) return void 0;
  const dir = installedVersionDir(id, entry.version, entry.integrity);
  const manifest = readJsonFile(join(dir, MANIFEST_FILE));
  if (!manifest) {
    throw new Error(`${join(dir, MANIFEST_FILE)} is missing or unreadable`);
  }
  const validated = validateManifest(manifest, join(dir, MANIFEST_FILE));
  if (validated.id !== id || validated.version !== entry.version) {
    throw new Error(
      `${join(dir, MANIFEST_FILE)} declares ${validated.id}@${validated.version}, but ${id}@${entry.version} is installed`
    );
  }
  return {
    manifest: validated,
    dir,
    source: entry.source,
    integrity: entry.integrity,
    lock: entry
  };
}
function scanLocalPlugins() {
  const scan = { plugins: [], errors: [] };
  const root = pluginPaths().local;
  let names = [];
  try {
    names = readdirSync(root);
  } catch {
    return scan;
  }
  const seen = /* @__PURE__ */ new Map();
  for (const name of names.sort()) {
    if (name.startsWith(".")) continue;
    const dir = join(root, name);
    const manifestPath = join(dir, MANIFEST_FILE);
    if (!existsSync(manifestPath)) continue;
    try {
      const manifest = validateManifest(
        JSON.parse(readFileSync(manifestPath, "utf8")),
        manifestPath
      );
      const duplicate = seen.get(manifest.id);
      if (duplicate) {
        throw new Error(
          `plugin id ${manifest.id} is also defined in ${duplicate}; plugin ids must be unique`
        );
      }
      seen.set(manifest.id, dir);
      scan.plugins.push({ manifest, dir, source: "local" });
    } catch (error) {
      scan.errors.push({ dir, error: error.message });
    }
  }
  return scan;
}
const SKIPPED_NAMES = /* @__PURE__ */ new Set(["node_modules", ".git", "test", "tests"]);
const BUNDLE_FILE = /\.(m?js|json|txt)$/;
function isBundlePath(name) {
  const parts = name.split("/");
  return name !== MANIFEST_FILE && BUNDLE_FILE.test(name) && parts.every(
    (part) => part !== "" && part !== ".." && !part.startsWith(".") && !SKIPPED_NAMES.has(part)
  );
}
function bundleFromDirectory(dir) {
  const manifestPath = join(dir, MANIFEST_FILE);
  if (!existsSync(manifestPath)) {
    throw new Error(`${dir} has no ${MANIFEST_FILE}`);
  }
  const manifest = validateManifest(
    JSON.parse(readFileSync(manifestPath, "utf8")),
    manifestPath
  );
  const files = {};
  let total = 0;
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || SKIPPED_NAMES.has(entry.name)) continue;
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(path);
        continue;
      }
      if (!entry.isFile()) continue;
      const name = relative(dir, path).split(sep).join("/");
      if (!isBundlePath(name)) continue;
      total += statSync(path).size;
      if (total > MAX_BUNDLE_BYTES) {
        throw new Error(`${dir} is larger than ${MAX_BUNDLE_BYTES} bytes`);
      }
      files[name] = readFileSync(path, "utf8");
    }
  };
  walk(dir);
  for (const [name, command] of Object.entries(manifest.commands)) {
    if (files[entryFile(command.entry)] === void 0) {
      throw new Error(
        `${manifestPath}: command ${name} entry ${command.entry} does not exist`
      );
    }
  }
  return { format: 1, manifest, files };
}
function parseBundle(text, source) {
  if (text.length > MAX_BUNDLE_BYTES * 2) {
    throw new Error(`${source} is too large for a plugin bundle`);
  }
  const bundle = JSON.parse(text);
  if (!bundle || bundle.format !== 1 || typeof bundle.files !== "object") {
    throw new Error(`${source} is not a plugin bundle (format 1)`);
  }
  validateManifest(bundle.manifest, source);
  for (const [name, content] of Object.entries(bundle.files)) {
    if (!isBundlePath(name) || typeof content !== "string") {
      throw new Error(
        `${source}: ${JSON.stringify(name)} is not a file a plugin bundle may contain (.js, .mjs, .json, .md, .txt outside hidden and test directories)`
      );
    }
  }
  let total = 0;
  for (const content of Object.values(bundle.files)) {
    total += Buffer.byteLength(content, "utf8");
  }
  if (total > MAX_BUNDLE_BYTES) {
    throw new Error(`${source} is larger than ${MAX_BUNDLE_BYTES} bytes`);
  }
  for (const [name, command] of Object.entries(bundle.manifest.commands)) {
    if (typeof bundle.files[entryFile(command.entry)] !== "string") {
      throw new Error(
        `${source}: command ${name} entry ${command.entry} is missing`
      );
    }
  }
  return bundle;
}
function parseThirdPartyOrigin(source) {
  const github = /^github:([\w.-]+)\/([\w.-]+)((?:\/[\w.-]+)*)(?:#(.+))?$/.exec(
    source
  );
  if (github) {
    return {
      kind: "git",
      url: `https://github.com/${github[1]}/${github[2]}.git`,
      subdir: github[3] ? github[3].slice(1) : void 0,
      ref: github[4]
    };
  }
  if (/^git\+/.test(source) || /\.git(#.*)?$/.test(source)) {
    const [url, ref] = source.replace(/^git\+/, "").split("#");
    return { kind: "git", url, ref };
  }
  if (/^https?:\/\//.test(source)) {
    const repo = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)\/?$/.exec(
      source
    );
    if (repo) {
      return {
        kind: "git",
        url: `https://github.com/${repo[1]}/${repo[2]}.git`
      };
    }
    return { kind: "bundle", url: source };
  }
  if (source.startsWith("file:")) {
    return { kind: "directory", path: fileURLToPath(source) };
  }
  const expanded = source.startsWith("~") ? join(process.env.HOME || process.env.USERPROFILE || "", source.slice(1)) : source;
  if (isAbsolute(expanded)) return { kind: "directory", path: expanded };
  throw new Error(
    `cannot install ${JSON.stringify(source)}: use an official plugin id, an absolute directory path, a bundle URL, a .git URL, or github:owner/repo[/path][#ref]`
  );
}
async function bundleFromOrigin(origin, timeoutMs) {
  if (origin.kind === "directory") return bundleFromDirectory(origin.path);
  if (origin.kind === "bundle") {
    return parseBundle(await readUrlText(origin.url, timeoutMs), origin.url);
  }
  const work = await mkdtemp(join(tmpdir(), "ego-plugin-"));
  try {
    const args = ["clone", "--depth", "1"];
    if (origin.ref) args.push("--branch", origin.ref);
    args.push(origin.url, join(work, "repo"));
    await promisify(execFile)("git", args, { timeout: timeoutMs });
    return bundleFromDirectory(join(work, "repo", origin.subdir || ""));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
async function readUrlText(url, timeoutMs) {
  if (url.startsWith("file:")) return readFileSync(fileURLToPath(url), "utf8");
  if (isAbsolute(url)) return readFileSync(url, "utf8");
  const response = await fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { accept: "application/json" }
  });
  if (!response.ok) {
    throw new Error(`GET ${url} failed: HTTP ${response.status}`);
  }
  return response.text();
}
function toUrl(location) {
  return isAbsolute(location) ? pathToFileURL(location).href : location;
}
function installFailure(id, error) {
  if (error instanceof PluginError) return error;
  return new PluginError(
    "PLUGIN_INSTALL_FAILED",
    `could not install ${id}: ${error?.message || String(error)}`,
    { plugin: id, cause: error }
  );
}
function installedBundleIntact(id, entry) {
  try {
    return bundleIntegrity(
      readInstalledBundle(id, entry.version, entry.integrity)
    ) === entry.integrity;
  } catch {
    return false;
  }
}
export {
  DEFAULT_OFFICIAL_INDEX_URL,
  INDEX_MAX_AGE_MS,
  INDEX_RETRY_MS,
  bundleFromDirectory,
  bundleFromOrigin,
  downloadOfficialBundle,
  installBundle,
  installBundleIf,
  installFailure,
  installedBundleIntact,
  installedVersionDir,
  isDelisted,
  loadOfficialCatalog,
  markInstalledDirUsed,
  officialIndexIsStale,
  officialIndexUnavailable,
  officialIndexUrl,
  parseThirdPartyOrigin,
  pickOfficialVersion,
  pluginPaths,
  readInstalledBundle,
  readJsonFile,
  readLock,
  refreshOfficialIndex,
  removeInstalled,
  resolveInstalled,
  scanLocalPlugins,
  snapshotLocalPlugin,
  uninstallDelisted,
  withStoreLock,
  writeJsonFile,
  writeLock
};
