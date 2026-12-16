import { AsyncLocalStorage } from "node:async_hooks";
let runner;
let pageTouched;
function setPluginRunner(next) {
  runner = next;
}
function pluginRunner() {
  if (!runner) {
    throw new Error("site plugins are not available in this ego-browser build");
  }
  return runner;
}
function setPageTouchedListener(next) {
  pageTouched = next;
}
function notifyPageTouched(page, task) {
  if (!pageTouched) return;
  try {
    pageTouched(page, task);
  } catch {
  }
}
const ambientAbort = new AsyncLocalStorage();
function runWithAbortSignal(signal, fn) {
  return ambientAbort.run(signal, fn);
}
function ambientAbortSignal() {
  return ambientAbort.getStore();
}
function throwIfAmbientAborted() {
  const signal = ambientAbort.getStore();
  if (signal?.aborted) throw signal.reason;
}
function abortableSleep(ms) {
  const signal = ambientAbort.getStore();
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
function abortableWait(promise) {
  const signal = ambientAbort.getStore();
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {
    });
    return Promise.reject(signal.reason);
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      }
    );
  });
}
const abortCleanups = /* @__PURE__ */ new WeakMap();
const cleanedUp = /* @__PURE__ */ new WeakSet();
function onAmbientCleanup(cleanup) {
  const signal = ambientAbort.getStore();
  if (!signal) return () => {
  };
  if (cleanedUp.has(signal)) {
    void runWithoutAbortSignal(() => Promise.resolve().then(cleanup)).catch(
      () => {
      }
    );
    return () => {
    };
  }
  let cleanups = abortCleanups.get(signal);
  if (!cleanups) abortCleanups.set(signal, cleanups = /* @__PURE__ */ new Set());
  cleanups.add(cleanup);
  return () => {
    cleanups.delete(cleanup);
  };
}
async function runAmbientCleanups(signal, timeoutMs = 3e3) {
  cleanedUp.add(signal);
  const cleanups = abortCleanups.get(signal);
  if (!cleanups) return;
  abortCleanups.delete(signal);
  await runWithoutAbortSignal(
    () => Promise.allSettled(
      [...cleanups].map((cleanup) => {
        let timer;
        return Promise.race([
          Promise.resolve().then(cleanup),
          new Promise((resolve) => {
            timer = setTimeout(resolve, timeoutMs);
          })
        ]).finally(() => clearTimeout(timer));
      })
    )
  );
}
const inputResets = /* @__PURE__ */ new WeakMap();
function onAmbientInputPressed(reset) {
  const signal = ambientAbort.getStore();
  if (!signal) return () => {
  };
  if (signal.aborted) {
    reset();
    return () => {
    };
  }
  let resets = inputResets.get(signal);
  if (!resets) inputResets.set(signal, resets = /* @__PURE__ */ new Set());
  resets.add(reset);
  return () => {
    resets.delete(reset);
  };
}
function resetAmbientInput(signal) {
  const resets = inputResets.get(signal);
  if (!resets) return;
  inputResets.delete(signal);
  for (const reset of resets) {
    try {
      reset();
    } catch {
    }
  }
}
function runWithoutAbortSignal(fn) {
  return ambientAbort.exit(fn);
}
const pluginRunContext = new AsyncLocalStorage();
function runAsSharedWork(fn) {
  return pluginRunContext.exit(() => ambientAbort.exit(fn));
}
export {
  abortableSleep,
  abortableWait,
  ambientAbortSignal,
  notifyPageTouched,
  onAmbientCleanup,
  onAmbientInputPressed,
  pluginRunContext,
  pluginRunner,
  resetAmbientInput,
  runAmbientCleanups,
  runAsSharedWork,
  runWithAbortSignal,
  runWithoutAbortSignal,
  setPageTouchedListener,
  setPluginRunner,
  throwIfAmbientAborted
};
