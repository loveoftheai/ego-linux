import { execFileSync, spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  writeFileSync
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { registerRoundFinalizer } from "../output-sink.js";
import { sitePluginsEnabled } from "./feature.js";
import { readMaintenanceState, writeMaintenanceState } from "./maintenance.js";
import {
  INDEX_RETRY_MS,
  officialIndexIsStale,
  officialIndexUrl,
  pluginPaths,
  withStoreLock
} from "./store.js";
const RUN_EXPIRES_MS = 10 * 60 * 1e3;
const MIN_INTERVAL_MS = 60 * 1e3;
const VERSION_PROBE_MS = 500;
const SERVER_NAME = /^[A-Za-z0-9._-]{1,64}$/;
let requested = false;
let runtime;
let launching = Promise.resolve();
let launchOverrides = {};
const __testing = {
  setLaunch(overrides = {}) {
    launchOverrides = overrides;
  }
};
function installBackgroundMaintenance(ego) {
  runtime = ego;
  if (!ego) return;
  registerRoundFinalizer(async () => {
    await scheduleBackgroundMaintenance(ego);
    return void 0;
  });
}
function requestPluginMaintenance() {
  requested = true;
  if (runtime) launching = scheduleBackgroundMaintenance(runtime);
}
function maintenanceLaunched() {
  return launching;
}
function pluginMaintenanceRequested() {
  return requested;
}
function resetPluginMaintenanceRequest() {
  requested = false;
  runtime = void 0;
  launching = Promise.resolve();
}
function backgroundMaintenanceEnabled() {
  const value = process.env.EGO_BROWSER_PLUGIN_AUTO_UPDATE;
  if (value && ["0", "off", "false"].includes(value.toLowerCase())) {
    return false;
  }
  return officialIndexUrl() !== void 0;
}
async function scheduleBackgroundMaintenance(ego, {
  now = Date.now(),
  findLaunch = launchOverrides.findLaunch ?? hostLaunch,
  start = launchOverrides.start ?? startDetached
} = {}) {
  try {
    if (!backgroundMaintenanceEnabled()) return false;
    if (!await sitePluginsEnabled(ego)) return false;
    if (!requested && !officialIndexIsStale(now) && !retryDue(now)) {
      return false;
    }
    if (!mayStart(now)) return false;
    const launch = await findLaunch(ego);
    if (!launch) return false;
    const claimed = withStoreLock(
      () => {
        if (!mayStart(now)) return false;
        writeMaintenanceState({ ...readMaintenanceState(), startedAt: now });
        return true;
      },
      { waitMs: 0 }
    );
    if (!claimed) return false;
    start(launch);
    requested = false;
    return true;
  } catch {
    return false;
  }
}
function retryDue(now) {
  const { startedAt = 0, finishedAt, results, error } = readMaintenanceState();
  if (startedAt > (finishedAt ?? 0) && now - startedAt >= RUN_EXPIRES_MS) {
    return true;
  }
  const failed = error !== void 0 || (results || []).some((result) => result.status === "failed");
  return failed && finishedAt !== void 0 && now - finishedAt >= INDEX_RETRY_MS;
}
function mayStart(now) {
  const { startedAt = 0, finishedAt = 0 } = readMaintenanceState();
  const running = startedAt > finishedAt && now - startedAt < RUN_EXPIRES_MS;
  return !running && now - startedAt >= MIN_INTERVAL_MS;
}
async function hostLaunch(ego) {
  const exe = process.execPath;
  if (process.platform === "win32") {
    const version = await browserVersion(ego);
    if (!version) return void 0;
    const cli2 = [
      join(dirname(exe), version, "ego-browser.exe"),
      join(dirname(exe), "ego-browser.exe")
    ].find((path) => existsSync(path));
    if (!cli2) return void 0;
    const server = windowsServer(version, exe);
    return server && { cli: cli2, globalArgs: server };
  }
  const cli = process.platform === "darwin" ? join(dirname(dirname(dirname(dirname(exe)))), "ego-browser") : [
    process.env.EGO_BROWSER_CLI_PATH,
    join(dirname(exe), "ego-browser"),
    join(homedir(), ".local", "bin", "ego-browser")
  ].find((path) => path !== void 0 && existsSync(path));
  if (!cli) return void 0;
  const parent = execFileSync(
    "ps",
    ["-o", "args=", "-p", String(process.ppid)],
    { encoding: "utf8", timeout: 2e3 }
  );
  const name = /(?:^|\s)--ego-server-name[= ](\S+)/.exec(parent)?.[1];
  if (name !== void 0 && !SERVER_NAME.test(name)) return void 0;
  return { cli, globalArgs: name ? [`--ego-server-name=${name}`] : [] };
}
function windowsServer(version, exe) {
  const product = /ego lite/i.test(exe) ? "egolite" : "ego";
  return windowsServerArgs(readdirSync("\\\\.\\pipe\\"), product, version);
}
function windowsServerArgs(pipes, product, version) {
  const pattern = new RegExp(
    `^mojo\\.[^.]+\\.${product}\\.${version.replace(/\./g, "\\.")}(?:\\.(.+))?$`
  );
  const instances = pipes.map((pipe) => pattern.exec(pipe)).filter((match) => match !== null).map((match) => match[1]);
  if (instances.length !== 1) return void 0;
  const [name] = instances;
  if (name === void 0) return [];
  return SERVER_NAME.test(name) ? [`--ego-server-name=${name}`] : void 0;
}
async function browserVersion(ego) {
  if (typeof ego?.getBrowserVersion !== "function") return void 0;
  const info = await Promise.race([
    ego.getBrowserVersion(),
    delay(VERSION_PROBE_MS, void 0, { ref: false })
  ]);
  const version = info?.currentVersion;
  return typeof version === "string" && /^\d+(?:\.\d+){3}$/.test(version) ? version : void 0;
}
function startDetached({ cli, globalArgs }) {
  const paths = pluginPaths();
  mkdirSync(paths.home, { recursive: true });
  const job = join(paths.home, "maintenance-job.js");
  writeFileSync(job, "await runPluginMaintenance();\n");
  const input = openSync(job, "r");
  const output = openSync(join(paths.home, "maintenance.log"), "w");
  try {
    const child = spawn(cli, [...globalArgs, "nodejs"], {
      detached: true,
      windowsHide: true,
      stdio: [input, output, output]
    });
    child.on("error", () => {
    });
    child.unref();
  } finally {
    closeSync(input);
    closeSync(output);
  }
}
export {
  __testing,
  backgroundMaintenanceEnabled,
  installBackgroundMaintenance,
  maintenanceLaunched,
  pluginMaintenanceRequested,
  requestPluginMaintenance,
  resetPluginMaintenanceRequest,
  scheduleBackgroundMaintenance,
  windowsServerArgs
};
