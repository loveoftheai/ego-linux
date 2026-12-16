import { AsyncLocalStorage } from "node:async_hooks";
import {
  browserEgo,
  ensureSession,
  sessionAttachInProgress,
  setGateSpaceProvider
} from "./browser-runtime.js";
import { invokeEgo } from "./ego-errors.js";
import {
  ambientAbortSignal,
  runAsSharedWork,
  throwIfAmbientAborted
} from "./plugin-hooks.js";
class NativeOperationGate {
  #services;
  #ownership = new AsyncLocalStorage();
  #lease = null;
  #queue = [];
  constructor(services) {
    if (!services || typeof services.selectSpace !== "function") {
      throw new TypeError("NativeOperationGate requires selectSpace");
    }
    if (typeof services.ensureSession !== "function") {
      throw new TypeError("NativeOperationGate requires ensureSession");
    }
    this.#services = services;
  }
  withSpace(spaceId, operation, options = {}) {
    assertSpaceId(spaceId);
    if (typeof operation !== "function") {
      throw new TypeError("withSpace requires an operation function");
    }
    const nested = this.#nested(spaceId);
    if (nested) return nested.then(() => operation({ spaceId }));
    return this.#runInSpace(
      spaceId,
      void 0,
      options,
      () => operation({ spaceId })
    );
  }
  withPage(page, operation, options = {}) {
    if (!page || typeof page !== "object") {
      throw new TypeError("withPage requires a page target");
    }
    assertSpaceId(page.spaceId);
    if (typeof page.targetId !== "string" || page.targetId.length === 0) {
      throw new TypeError("withPage requires a non-empty targetId");
    }
    if (typeof operation !== "function") {
      throw new TypeError("withPage requires an operation function");
    }
    const inPage = async () => {
      let sessionId;
      try {
        sessionId = await this.#services.ensureSession(
          page.targetId,
          options.sessionTimeoutMs
        );
      } catch (error) {
        if (ambientAbortSignal()?.aborted) {
          const pending = this.#services.sessionAttachInProgress?.(
            page.targetId
          );
          const lease = this.#ownership.getStore()?.lease;
          if (pending && lease) this.#holdUntil(lease, pending);
        }
        throw error;
      }
      throwIfAmbientAborted();
      return operation({
        spaceId: page.spaceId,
        targetId: page.targetId,
        sessionId
      });
    };
    const nested = this.#nested(page.spaceId);
    if (nested) return nested.then(inPage);
    return this.#runInSpace(page.spaceId, page.targetId, options, inPage);
  }
  /**
   * Re-entry deliberately bypasses the queue because the outer operation owns
   * the lease. Nested callers must await same-space work in order; Promise.all
   * here would issue concurrent native requests on purpose.
   */
  /** Space of the operation running now, if any. */
  currentSpaceId() {
    const ownership = this.#ownership.getStore();
    return ownership?.active ? ownership.spaceId : void 0;
  }
  #nested(spaceId) {
    const ownership = this.#ownership.getStore();
    if (!ownership?.active) return void 0;
    if (ownership.spaceId !== spaceId) {
      return Promise.reject(
        new Error(
          `cannot select space ${spaceId} while space ${ownership.spaceId} is active`
        )
      );
    }
    return Promise.resolve();
  }
  async #runInSpace(spaceId, targetId, options, operation) {
    const ambient = ambientAbortSignal();
    const signal = ambient && options.signal ? AbortSignal.any([options.signal, ambient]) : ambient ?? options.signal;
    const lease = await this.#acquire(
      spaceId,
      options.mode ?? "exclusive",
      targetId,
      signal
    );
    let releaseWhenSelected = false;
    try {
      try {
        await untilAmbientAbort(lease.ready);
      } catch (error) {
        if (ambientAbortSignal()?.aborted) releaseWhenSelected = true;
        throw error;
      }
      throwIfAmbientAborted();
      const acquired = { spaceId, active: true, lease };
      return await this.#ownership.run(acquired, async () => {
        try {
          return await operation();
        } finally {
          acquired.active = false;
        }
      });
    } finally {
      if (releaseWhenSelected) {
        const release = () => this.#release(lease, targetId);
        lease.ready.then(release, release);
      } else {
        this.#release(lease, targetId);
      }
    }
  }
  #acquire(spaceId, mode, targetId, signal) {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.#queue.length === 0 && this.#admits(spaceId, mode, targetId)) {
      return Promise.resolve(this.#join(spaceId, mode, targetId));
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        spaceId,
        mode,
        targetId,
        signal,
        admit: resolve,
        reject
      };
      if (signal) {
        waiter.onAbort = () => {
          const index = this.#queue.indexOf(waiter);
          if (index >= 0) this.#queue.splice(index, 1);
          reject(signal.reason);
          this.#drain();
        };
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      this.#queue.push(waiter);
    });
  }
  /** Whether a request can hold the current lease (or start a new one). */
  #admits(spaceId, mode, targetId) {
    const lease = this.#lease;
    if (!lease) return true;
    return mode === "shared" && lease.mode === "shared" && lease.spaceId === spaceId && (targetId === void 0 || !lease.busyPages.has(targetId));
  }
  #join(spaceId, mode, targetId) {
    if (!this.#lease) {
      const ready = Promise.resolve().then(
        () => runAsSharedWork(() => this.#services.selectSpace(spaceId))
      );
      ready.catch(() => {
      });
      this.#lease = { spaceId, mode, holders: 0, busyPages: /* @__PURE__ */ new Map(), ready };
    }
    const lease = this.#lease;
    lease.holders += 1;
    if (targetId !== void 0) {
      lease.busyPages.set(targetId, (lease.busyPages.get(targetId) ?? 0) + 1);
    }
    return lease;
  }
  /**
   * Keep `lease`, and so its selected space, until `work` settles. Other
   * work in the same space still joins it as usual.
   */
  #holdUntil(lease, work) {
    lease.holders += 1;
    const release = () => this.#release(lease, void 0);
    work.then(release, release);
  }
  #release(lease, targetId) {
    lease.holders -= 1;
    if (targetId !== void 0) {
      const busy = (lease.busyPages.get(targetId) ?? 1) - 1;
      if (busy > 0) lease.busyPages.set(targetId, busy);
      else lease.busyPages.delete(targetId);
    }
    if (lease.holders === 0 && this.#lease === lease) this.#lease = null;
    this.#drain();
  }
  /** Admit waiters in arrival order while they fit the current lease. */
  #drain() {
    while (this.#queue.length > 0) {
      const head = this.#queue[0];
      if (!this.#admits(head.spaceId, head.mode, head.targetId)) return;
      this.#queue.shift();
      if (head.onAbort) head.signal?.removeEventListener("abort", head.onAbort);
      head.admit(this.#join(head.spaceId, head.mode, head.targetId));
      if (head.mode === "exclusive") return;
    }
  }
}
function assertSpaceId(spaceId) {
  if (!Number.isInteger(spaceId) || spaceId < 0) {
    throw new TypeError("spaceId must be a non-negative integer");
  }
}
const defaultGate = new NativeOperationGate({
  async selectSpace(spaceId) {
    const ego = browserEgo();
    if (typeof ego.useTaskSpace !== "function") {
      throw new Error("withSpace requires ego.useTaskSpace");
    }
    await invokeEgo("withSpace", () => ego.useTaskSpace(spaceId));
  },
  ensureSession,
  sessionAttachInProgress
});
setGateSpaceProvider(() => defaultGate.currentSpaceId());
function untilAmbientAbort(work) {
  const signal = ambientAbortSignal();
  const promise = Promise.resolve(work);
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {
    });
    return Promise.reject(signal.reason);
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      promise.catch(() => {
      });
      reject(signal.reason);
    };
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
function withSpace(spaceId, operation, options = {}) {
  return defaultGate.withSpace(spaceId, operation, options);
}
function withPage(page, operation, options = {}) {
  return defaultGate.withPage(page, operation, options);
}
export {
  NativeOperationGate,
  withPage,
  withSpace
};
