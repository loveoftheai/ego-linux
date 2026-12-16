import {
  registerRoundFinalizer
} from "../output-sink.js";
import {
  schemaCallExample,
  schemaOptionalArgs,
  schemaResultShape
} from "./json-schema.js";
import {
  isApiCompatible,
  siteMatches,
  webUrl
} from "./manifest.js";
import {
  pluginPaths,
  readJsonFile,
  withStoreLock,
  writeJsonFile
} from "./store.js";
import { knownPlugins } from "./catalog.js";
import { sitePluginsEnabled } from "./feature.js";
import { runtimeInstanceId } from "../page-ledger.js";
import { roundStatusPageUrl } from "../round-status.js";
const MAX_PAGES = 5;
const MAX_COMMANDS = 3;
const SEEN_TTL_MS = 30 * 24 * 60 * 60 * 1e3;
const SEEN_MAX_ENTRIES = 1e3;
const touched = /* @__PURE__ */ new Map();
const usedThisRound = /* @__PURE__ */ new Set();
let finalizerRegistered = false;
function hintsEnabled() {
  const value = process.env.EGO_BROWSER_PLUGIN_HINTS;
  return !(value && ["0", "off", "false"].includes(value.toLowerCase()));
}
function notePageTouched(page, task) {
  if (!hintsEnabled()) return;
  const candidate = page;
  if (!candidate || typeof candidate.label !== "string") return;
  const key = `${candidate.spaceId}:${candidate.label}`;
  if (!touched.has(key) && touched.size >= MAX_PAGES) return;
  touched.set(key, { page: candidate, task });
  if (!finalizerRegistered) {
    finalizerRegistered = true;
    registerRoundFinalizer(
      async () => await sitePluginsEnabled() ? buildRoundHints() : void 0
    );
  }
}
function notePluginUsed(spaceId, taskName, pluginId) {
  usedThisRound.add(seenKey(spaceId, taskName, pluginId));
}
async function buildRoundHints(resolveUrl = targetUrl) {
  if (!hintsEnabled() || touched.size === 0) return void 0;
  const seenPath = pluginPaths().hints;
  const seenBefore = pruneSeen(readJsonFile(seenPath) || {});
  const hintable = knownPlugins().filter(
    (plugin) => plugin.manifest && plugin.installed && isApiCompatible(plugin.manifest)
  );
  const pages = [...touched.values()].filter(
    ({ page, task }) => hintable.some((plugin) => {
      const key = seenKey(page.spaceId, task.name, plugin.id);
      return !usedThisRound.has(key) && seenBefore[key] === void 0;
    })
  );
  const located = [];
  for (const { page, task } of pages) {
    const url = webUrl(await resolveUrl(page, task).catch(() => void 0));
    if (url) located.push({ page, task, url });
  }
  if (located.length === 0) return void 0;
  const plugins = hintable;
  const shown = {};
  const now = Date.now();
  const blocks = [];
  for (const { page, task, url } of located) {
    const host = url.hostname;
    const matches = plugins.filter(
      (plugin) => siteMatches(url, plugin.manifest.domains)
    );
    const fresh = matches.filter((plugin) => {
      const key = seenKey(page.spaceId, task.name, plugin.id);
      return !usedThisRound.has(key) && seenBefore[key] === void 0 && shown[key] === void 0;
    });
    if (fresh.length === 0) continue;
    for (const plugin of fresh)
      shown[seenKey(page.spaceId, task.name, plugin.id)] = now;
    blocks.push(
      formatHint(
        page.label,
        host,
        fresh.map((p) => p.manifest),
        siteFilter(
          url,
          fresh.map((p) => p.manifest)
        )
      )
    );
  }
  if (blocks.length === 0) return void 0;
  return {
    text: blocks.join(""),
    // Recorded only once the output accepted the hint: a hint computed after
    // the round's deadline is dropped and must be offered again next time.
    commit() {
      try {
        withStoreLock(
          () => {
            const current = pruneSeen(readJsonFile(seenPath) || {});
            writeJsonFile(seenPath, { ...current, ...shown });
          },
          { waitMs: 0 }
        );
      } catch {
      }
    }
  };
}
function siteFilter(url, manifests) {
  for (const manifest of manifests) {
    for (const domain of manifest.domains) {
      const slash = domain.indexOf("/");
      if (slash > 0 && siteMatches(url, [domain]))
        return `${url.hostname}${domain.slice(slash)}`;
    }
  }
  return url.hostname;
}
function formatHint(label, host, manifests, site = host) {
  const lines = [];
  let shown = 0;
  let total = 0;
  for (const manifest of manifests) {
    for (const [name, command] of Object.entries(manifest.commands)) {
      total += 1;
      if (shown >= MAX_COMMANDS) continue;
      shown += 1;
      const optional = schemaOptionalArgs(command.args);
      lines.push(
        `  ${schemaCallExample(`${manifest.id}/${name}`, command.args)} \u2192 ${schemaResultShape(command.returns)}  ${command.description}${optional ? ` Optional: ${optional}.` : ""}`
      );
    }
  }
  const more = total > shown ? ` (${total - shown} more)` : "";
  const ids = manifests.map((manifest) => manifest.id).join(", ");
  return `[ego-browser:plugins] Page ${label} is on ${host}. Site plugin ${ids} returns structured data without hand-written scraping; prefer it when it fits the task:
${lines.join("\n")}
  plugins(${JSON.stringify(site)}) shows every command and argument${more}. On a plugin error, follow its "Next:" line.
`;
}
async function targetUrl(page, task) {
  if (!page.targetId) return void 0;
  const known = roundStatusPageUrl(page.spaceId, page.targetId);
  if (known) return known;
  const result = await task.cdp(
    "Target.getTargetInfo",
    { targetId: page.targetId },
    { timeout: 1e3 }
  );
  return result?.targetInfo?.url;
}
function seenKey(spaceId, taskName, pluginId) {
  return `${runtimeInstanceId()}:${spaceId}:${taskName ?? ""}:${pluginId}`;
}
function pruneSeen(seen) {
  const now = Date.now();
  const entries = Object.entries(seen).filter(([, time]) => typeof time === "number" && now - time < SEEN_TTL_MS).sort((a, b) => b[1] - a[1]).slice(0, SEEN_MAX_ENTRIES);
  return Object.fromEntries(entries);
}
function resetHints() {
  touched.clear();
  usedThisRound.clear();
  finalizerRegistered = false;
}
export {
  buildRoundHints,
  formatHint,
  hintsEnabled,
  notePageTouched,
  notePluginUsed,
  resetHints,
  siteFilter
};
