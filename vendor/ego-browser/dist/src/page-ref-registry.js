import { RefMap } from "./ref-map.js";
const MAX_INVALIDATED_REFS_PER_TARGET = 1e4;
const MAX_SUPERSEDED_REFS_PER_TARGET = 500;
class PageRefRegistry {
  #targets = /* @__PURE__ */ new Map();
  #states = /* @__PURE__ */ new Map();
  #source;
  forTarget(targetId) {
    assertTargetId(targetId);
    return this.#targets.get(targetId) ?? this.#rebuild(targetId);
  }
  replace(targetId, snapshotRefs = [], slots) {
    this.registerSnapshot(targetId, snapshotRefs, true, slots);
    return this.forTarget(targetId);
  }
  merge(targetId, snapshotRefs = [], slots) {
    this.registerSnapshot(targetId, snapshotRefs, false, slots);
    return this.forTarget(targetId);
  }
  exportState(targetId) {
    return structuredClone(this.#states.get(targetId));
  }
  restore(targetId, state, mode) {
    if (mode && this.#source?.targetId === targetId && this.#source.state === state)
      return;
    this.clear(targetId);
    if (!state) return;
    this.#states.set(targetId, validatePageRefState(state));
    if (mode && Object.isFrozen(state) && Object.isFrozen(state.refs))
      this.#source = { targetId, state };
    if (state.refs.length > MAX_INVALIDATED_REFS_PER_TARGET) {
      this.#rebuild(targetId);
    }
  }
  invalidateChangedDocuments(targetId, documents) {
    const state = this.#states.get(targetId);
    if (!state) return false;
    const source = this.#source?.targetId === targetId ? this.#source : void 0;
    const checked = source?.documents;
    if (checked?.size === documents.size && Array.from(documents).every(([frame, id]) => checked.get(frame) === id))
      return false;
    let changed = false;
    const superseded = /* @__PURE__ */ new Set();
    for (const ref of state.refs) {
      if (!ref.documentId || ref.documentId !== pageRefDocumentId(ref, documents)) {
        if (ref.active) changed = true;
        ref.active = false;
        superseded.add(ref);
      }
    }
    if (!changed && superseded.size <= MAX_SUPERSEDED_REFS_PER_TARGET) {
      if (source) source.documents = new Map(documents);
      return false;
    }
    this.#source = void 0;
    let excess = superseded.size - MAX_SUPERSEDED_REFS_PER_TARGET;
    if (excess > 0) {
      state.refs = state.refs.filter(
        (ref) => !(superseded.has(ref) && excess-- > 0)
      );
    }
    this.#rebuild(targetId);
    return true;
  }
  /** Native id rewrites and changes to the persisted public mapping are independent. */
  registerSnapshot(targetId, snapshotRefs, replace, slots) {
    assertTargetId(targetId);
    const state = this.#states.get(targetId) || { nextRef: 1, refs: [] };
    const source = this.#source?.targetId === targetId ? this.#source : void 0;
    this.#source = void 0;
    const byIdentity = source?.byIdentity ?? /* @__PURE__ */ new Map();
    const byId = source?.byId ?? /* @__PURE__ */ new Map();
    if (!source?.byId) {
      for (const ref of state.refs) {
        if (ref.frameProvenance !== "unknown")
          byIdentity.set(nodeIdentity(ref), ref);
        byId.set(ref.refId, ref);
      }
    }
    const firstUnused = state.nextRef;
    let dirty = false;
    let recycledRows;
    for (let i = 0; i < snapshotRefs.length; i++) {
      const ref = snapshotRefs[i];
      if (!ref || !Number.isSafeInteger(ref.backendNodeId) || ref.backendNodeId <= 0)
        continue;
      const identity = nodeIdentity(ref);
      const previous = ref.frameProvenance === "unknown" ? void 0 : byIdentity.get(identity);
      const reused = previous && (previous.rowContext !== ref.rowContext || previous.rowRetired);
      if (!previous?.active || reused || previous.role !== ref.role || previous.name !== ref.name || previous.frameProvenance !== ref.frameProvenance)
        dirty = true;
      if (reused) {
        if (previous.rowContext && !previous.rowRetired) {
          recycledRows ??= /* @__PURE__ */ new Map();
          const owners = recycledRows.get(previous.rowContext) ?? /* @__PURE__ */ new Set();
          owners.add(JSON.stringify([previous.frameId, previous.documentId]));
          recycledRows.set(previous.rowContext, owners);
        }
        previous.active = false;
      }
      let refId = reused ? void 0 : previous?.refId;
      if (!refId) {
        const nativeId = Number(ref.refId ?? ref.backendNodeId);
        const candidate = Number.isSafeInteger(nativeId) && nativeId >= firstUnused && !byId.has(String(nativeId)) ? nativeId : state.nextRef;
        refId = String(candidate);
        state.nextRef = Math.max(state.nextRef, candidate + 1);
        if (!Number.isSafeInteger(state.nextRef))
          throw new Error("Page ref ids exhausted");
      }
      if (slots && String(ref.refId ?? ref.backendNodeId) !== refId) {
        slots.pageRefIds ??= new Float64Array(snapshotRefs.length);
        slots.pageRefIds[i] = Number(refId);
      }
      ref.refId = Number(refId);
      if (source && !replace && !dirty) continue;
      const stored = {
        refId,
        backendNodeId: ref.backendNodeId,
        role: ref.role,
        name: ref.name,
        frameId: ref.frameId,
        frameProvenance: ref.frameProvenance,
        documentId: ref.documentId,
        ...ref.rowContext ? { rowContext: ref.rowContext } : {},
        active: true
      };
      byId.set(refId, stored);
      if (ref.frameProvenance !== "unknown") byIdentity.set(identity, stored);
    }
    if (replace || recycledRows) {
      for (const old of state.refs) {
        const retired = old.rowContext && recycledRows?.get(old.rowContext)?.has(JSON.stringify([old.frameId, old.documentId]));
        if (!retired && !(replace && old.active)) continue;
        if (byId.get(old.refId) !== old) continue;
        if (retired) old.rowRetired = true;
        old.active = false;
        dirty = true;
      }
    }
    if (!dirty && source) {
      if (replace) state.refs = [...byId.values()];
      source.byId = byId;
      source.byIdentity = byIdentity;
      this.#source = source;
      return false;
    }
    state.refs = [...byId.values()];
    this.#states.set(targetId, state);
    this.#targets.delete(targetId);
    if (state.refs.length > MAX_INVALIDATED_REFS_PER_TARGET)
      this.#rebuild(targetId);
    return dirty;
  }
  retireRow(targetId, refId) {
    const refs = this.#states.get(targetId)?.refs;
    const saved = refs?.find((ref) => ref.refId === refId);
    if (!refs || !saved?.rowContext) return;
    for (const ref of refs) {
      if (ref.rowContext === saved.rowContext && ref.frameId === saved.frameId && ref.documentId === saved.documentId) {
        ref.rowRetired = true;
        ref.active = false;
      }
    }
    this.#source = void 0;
    this.#targets.delete(targetId);
  }
  invalidate(targetId) {
    assertTargetId(targetId);
    this.#source = void 0;
    const state = this.#states.get(targetId);
    if (state) for (const ref of state.refs) ref.active = false;
    this.#rebuild(targetId);
  }
  isInvalidated(targetId, refId) {
    assertTargetId(targetId);
    if (this.#source?.targetId === targetId && this.#source.byId)
      return this.#source.byId.get(refId)?.active === false;
    return this.#states.get(targetId)?.refs.some((ref) => ref.refId === refId && !ref.active) ?? false;
  }
  clear(targetId) {
    assertTargetId(targetId);
    this.#source = void 0;
    this.#targets.delete(targetId);
    this.#states.delete(targetId);
  }
  #rebuild(targetId) {
    const refs = new RefMap({ allowFallback: false });
    const state = this.#states.get(targetId);
    if (state) {
      let inactive = state.refs.filter((ref) => !ref.active).length;
      state.refs = state.refs.filter((ref) => {
        if (!ref.active && inactive > MAX_INVALIDATED_REFS_PER_TARGET) {
          inactive--;
          return false;
        }
        if (ref.active) {
          refs.addWithFrame(
            ref.refId,
            ref.backendNodeId,
            ref.role,
            ref.name,
            void 0,
            ref.frameId,
            ref.frameProvenance
          );
          if (ref.rowContext) refs.get(ref.refId).rowContext = ref.rowContext;
        }
        return true;
      });
    }
    this.#targets.set(targetId, refs);
    return refs;
  }
}
function validatePageRefState(value) {
  return structuredClone(checkedPageRefState(value));
}
function checkedPageRefState(value) {
  const state = value;
  const ids = /* @__PURE__ */ new Set();
  if (!state || !Number.isSafeInteger(state.nextRef) || state.nextRef < 1 || !Array.isArray(state.refs) || state.refs.some((ref) => {
    if (!ref || typeof ref.refId !== "string" || !/^[1-9]\d*$/.test(ref.refId) || ids.has(ref.refId) || Number(ref.refId) >= state.nextRef || !Number.isSafeInteger(ref.backendNodeId) || ref.backendNodeId <= 0 || typeof ref.active !== "boolean" || ref.rowRetired !== void 0 && (ref.rowRetired !== true || ref.active || !ref.rowContext) || ![void 0, "page", "frame", "unknown"].includes(
      ref.frameProvenance
    ) || [ref.frameId, ref.documentId, ref.role, ref.name, ref.rowContext].some(
      (value2) => value2 !== void 0 && typeof value2 !== "string"
    ))
      return true;
    ids.add(ref.refId);
    return false;
  }))
    throw new Error("Invalid persisted Page refs; take a new snapshot");
  return state;
}
function nodeIdentity(ref) {
  return JSON.stringify([
    ref.frameId ?? null,
    ref.backendNodeId,
    ref.documentId ?? null
  ]);
}
function pageRefDocumentId(ref, documents) {
  return ref.frameProvenance === "unknown" ? JSON.stringify([...documents].sort(([a], [b]) => a.localeCompare(b))) : documents.get(ref.frameId || "");
}
function assertTargetId(targetId) {
  if (typeof targetId !== "string" || targetId.length === 0) {
    throw new TypeError("PageRefRegistry requires a non-empty targetId");
  }
}
export {
  PageRefRegistry,
  checkedPageRefState,
  pageRefDocumentId,
  validatePageRefState
};
