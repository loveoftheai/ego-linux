import { compareVersions } from "./manifest.js";
import {
  downloadOfficialBundle,
  installBundleIf,
  installedBundleIntact,
  isDelisted,
  loadOfficialCatalog,
  pickOfficialVersion,
  pluginPaths,
  readJsonFile,
  readLock,
  refreshOfficialIndex,
  scanLocalPlugins,
  uninstallDelisted,
  writeJsonFile
} from "./store.js";
const INDEX_TIMEOUT_MS = 3e4;
const BUNDLE_TIMEOUT_MS = 6e4;
function readMaintenanceState() {
  return readJsonFile(pluginPaths().maintenance) || {};
}
function writeMaintenanceState(state) {
  try {
    writeJsonFile(pluginPaths().maintenance, state);
  } catch {
  }
}
async function maintainPlugins() {
  const startedAt = Date.now();
  writeMaintenanceState({ ...readMaintenanceState(), startedAt });
  const results = [];
  let error;
  try {
    const refreshed = await refreshOfficialIndex(INDEX_TIMEOUT_MS);
    if (!refreshed.ok) error = refreshed.error;
    const catalog = loadOfficialCatalog();
    const local = new Set(
      scanLocalPlugins().plugins.map((plugin) => plugin.manifest.id)
    );
    for (const id of catalog.plugins.keys()) {
      if (local.has(id)) continue;
      const lock = readLock();
      const entry = lock.plugins[id];
      if (!entry && lock.removed?.includes(id)) continue;
      if (entry && entry.source !== "official") continue;
      const step = nextOfficialStep(catalog, id, entry);
      if (!step) continue;
      try {
        const applied = installBundleIf(
          await downloadOfficialBundle(step.version, BUNDLE_TIMEOUT_MS),
          { source: "official" },
          entry ?? null
        );
        if (applied) {
          results.push({
            id,
            from: entry?.version,
            to: step.version.version,
            status: step.status
          });
        }
      } catch (installError) {
        results.push({
          id,
          from: entry?.version,
          status: "failed",
          error: installError?.message || String(installError)
        });
      }
    }
    for (const [id, entry] of Object.entries(readLock().plugins)) {
      if (!isDelisted(catalog, id, entry)) continue;
      try {
        if (uninstallDelisted(id, entry)) {
          results.push({ id, from: entry.version, status: "removed" });
        }
      } catch (removeError) {
        results.push({
          id,
          from: entry.version,
          status: "failed",
          error: removeError?.message || String(removeError)
        });
      }
    }
  } catch (unexpected) {
    error = unexpected?.message || String(unexpected);
  } finally {
    writeMaintenanceState({
      startedAt,
      finishedAt: Date.now(),
      results,
      error
    });
  }
  return results;
}
function nextOfficialStep(catalog, id, entry) {
  const newest = pickOfficialVersion(catalog, id);
  if (!entry) return newest && { version: newest, status: "installed" };
  if (!installedBundleIntact(id, entry)) {
    const repair = newest && compareVersions(newest.version, entry.version) > 0 ? newest : pickOfficialVersion(catalog, id, { exact: entry.version }) || newest;
    return repair && { version: repair, status: "repaired" };
  }
  if (newest && compareVersions(newest.version, entry.version) > 0) {
    return { version: newest, status: "updated" };
  }
  return void 0;
}
export {
  maintainPlugins,
  nextOfficialStep,
  readMaintenanceState,
  writeMaintenanceState
};
