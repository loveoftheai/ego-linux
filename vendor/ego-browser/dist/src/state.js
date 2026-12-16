import { writeFile } from "node:fs/promises";
import { agentWorkspace, loadEnv } from "./env.js";
import { abortableSleep } from "./plugin-hooks.js";
loadEnv();
const NAME = process.env.EGO_BROWSER_NAME || "default";
const state = {
  cdpOverride: null,
  now: () => Date.now(),
  sleep: abortableSleep,
  platform: process.platform,
  agentWorkspace: () => agentWorkspace(),
  writeFile,
  preferredTargetId: null,
  // Last observed Network domain state on the default session (tracked in cdp()).
  networkDomainEnabled: false
};
function setOverrides(overrides) {
  const previous = { ...state };
  Object.assign(state, overrides);
  return () => {
    Object.assign(state, previous);
  };
}
export {
  NAME,
  setOverrides,
  state
};
