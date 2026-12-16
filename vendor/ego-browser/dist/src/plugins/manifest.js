import { createHash } from "node:crypto";
import { posix } from "node:path";
const PLUGIN_API_VERSION = 1;
const MANIFEST_FILE = "ego-plugin.json";
const ID_PATTERN = /^[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*$/;
const COMMAND_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;
function entryFile(entry) {
  return posix.normalize(entry.replace(/\\/g, "/"));
}
function validateManifest(value, source = MANIFEST_FILE) {
  const fail = (message) => {
    throw new Error(`invalid plugin manifest ${source}: ${message}`);
  };
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    fail("expected a JSON object");
  }
  const manifest = value;
  if (typeof manifest.id !== "string" || !ID_PATTERN.test(manifest.id)) {
    fail(
      'id must be lowercase letters, digits, "-" and "." (for example "x" or "example.blog")'
    );
  }
  if (typeof manifest.version !== "string" || !VERSION_PATTERN.test(manifest.version)) {
    fail("version must be MAJOR.MINOR.PATCH");
  }
  if (!Array.isArray(manifest.domains) || manifest.domains.length === 0 || manifest.domains.some(
    (domain) => typeof domain !== "string" || !/^[a-z0-9.-]+(?:\/[A-Za-z0-9._~-]+)*$/.test(domain)
  )) {
    fail(
      "domains must be a non-empty array of lowercase hostnames, each optionally with a path prefix such as google.com/maps"
    );
  }
  const api = manifest.engines?.egoPluginApi;
  if (api !== void 0 && (!Number.isInteger(api) || api < 1)) {
    fail("engines.egoPluginApi must be a positive integer");
  }
  if (!manifest.commands || typeof manifest.commands !== "object" || Object.keys(manifest.commands).length === 0) {
    fail("commands must declare at least one command");
  }
  for (const [name, command] of Object.entries(manifest.commands)) {
    if (!COMMAND_PATTERN.test(name)) {
      fail(
        `command name ${JSON.stringify(name)} must be lowercase letters, digits and "-"`
      );
    }
    if (!command || typeof command !== "object") {
      fail(`command ${name} must be an object`);
    }
    if (typeof command.entry !== "string" || !/\.m?js$/.test(command.entry) || command.entry.startsWith("/") || command.entry.split(/[\\/]/).includes("..")) {
      fail(
        `command ${name} entry must be a relative .js or .mjs path inside the plugin`
      );
    }
    if (typeof command.description !== "string" || !command.description) {
      fail(`command ${name} needs a description`);
    }
    for (const key of ["args", "returns"]) {
      const schema = command[key];
      if (schema !== void 0 && (typeof schema !== "object" || !schema)) {
        fail(`command ${name} ${key} must be a JSON Schema object`);
      }
    }
  }
  return manifest;
}
function isApiCompatible(manifest) {
  return (manifest.engines?.egoPluginApi ?? 1) <= PLUGIN_API_VERSION;
}
function apiIncompatibility(manifest) {
  if (isApiCompatible(manifest)) return void 0;
  return `${manifest.id}@${manifest.version} needs plugin API ${manifest.engines?.egoPluginApi}; this ego-browser supports API ${PLUGIN_API_VERSION}`;
}
function compareVersions(left, right) {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  for (let index = 0; index < 3; index += 1) {
    const difference = (a[index] || 0) - (b[index] || 0);
    if (difference !== 0) return Math.sign(difference);
  }
  return 0;
}
function bundleIntegrity(bundle) {
  const canonical = stableStringify({
    format: bundle.format,
    manifest: bundle.manifest,
    files: bundle.files
  });
  return `sha256-${createHash("sha256").update(canonical).digest("hex")}`;
}
function stableStringify(value) {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map(
      (key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`
    ).join(",")}}`;
  }
  return JSON.stringify(value);
}
function siteMatches(url, domains) {
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  return domains.some((domain) => {
    const slash = domain.indexOf("/");
    const domainHost = slash === -1 ? domain : domain.slice(0, slash);
    if (host !== domainHost && !host.endsWith(`.${domainHost}`)) return false;
    if (slash === -1) return true;
    const prefix = domain.slice(slash);
    return url.pathname === prefix || url.pathname.startsWith(`${prefix}/`);
  });
}
function webUrl(url) {
  if (!url) return void 0;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return void 0;
    }
    return parsed;
  } catch {
    return void 0;
  }
}
function assertPluginId(id, api) {
  if (typeof id !== "string" || !ID_PATTERN.test(id)) {
    throw new TypeError(
      `${api} expects a plugin id such as "x" or "example.blog", got ${JSON.stringify(id)}`
    );
  }
}
function parseCommandRef(ref) {
  if (typeof ref !== "string") {
    throw new TypeError(
      'page.runPlugin expects "pluginId/command" as its first argument, for example page.runPlugin("x/timeline", { user: "nasa" })'
    );
  }
  const slash = ref.lastIndexOf("/");
  const id = slash > 0 ? ref.slice(0, slash) : "";
  const command = slash > 0 ? ref.slice(slash + 1) : "";
  if (!ID_PATTERN.test(id) || !COMMAND_PATTERN.test(command)) {
    throw new TypeError(
      `page.runPlugin expects "pluginId/command", got ${JSON.stringify(ref)}`
    );
  }
  return { id, command };
}
export {
  MANIFEST_FILE,
  PLUGIN_API_VERSION,
  apiIncompatibility,
  assertPluginId,
  bundleIntegrity,
  compareVersions,
  entryFile,
  isApiCompatible,
  parseCommandRef,
  siteMatches,
  validateManifest,
  webUrl
};
