import { PluginError } from "./errors.js";
const FEATURES_PROBE_MS = 500;
const answers = /* @__PURE__ */ new WeakMap();
function sitePluginsEnabled(ego = globalThis.ego) {
  if (!ego || typeof ego !== "object") return Promise.resolve(false);
  let answer = answers.get(ego);
  if (!answer) {
    answer = readSwitch(ego);
    answers.set(ego, answer);
  }
  return answer;
}
async function readSwitch(ego) {
  if (typeof ego.getFeatures !== "function") return false;
  let timer;
  try {
    const features = await Promise.race([
      ego.getFeatures(),
      new Promise((resolve) => {
        timer = setTimeout(resolve, FEATURES_PROBE_MS);
      })
    ]);
    return features?.sitePlugins === true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
async function requireSitePlugins() {
  if (await sitePluginsEnabled()) return;
  throw new PluginError(
    "PLUGINS_DISABLED",
    "site plugins are not enabled in this browser"
  );
}
export {
  requireSitePlugins,
  sitePluginsEnabled
};
