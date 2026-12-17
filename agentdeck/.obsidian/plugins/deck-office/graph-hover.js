'use strict';

/**
 * H4 progressive hover state machine for AgentDeck Global Graph.
 *
 * Stages:
 *   0 = idle
 *   1 = immediate micro-brighten / subtle scale on enter (0ms)
 *   2 = ancestor path highlight & territory reveal (dwellMs, default 140ms)
 *   3 = H2 astronomical leader-line callout (calloutMs, default 270ms)
 *   4 = sustained bottom-left full detail card (detailMs, default 680ms)
 *
 * Fixes the 65ms leave/re-enter bug: re-entering the same hovered node before
 * leaveGraceMs expires cancels the pending leave timer, preserves the reached
 * stage, and resumes scheduling only the remaining higher stages.
 */

const DEFAULT_HOVER_TIMINGS = Object.freeze({
  dwellMs: 140,
  calloutMs: 270,
  detailMs: 680,
  leaveGraceMs: 65
});

function clampDelay(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function normalizeTimings(overrides = {}) {
  const dwellMs = clampDelay(overrides.dwellMs, 40, 300, DEFAULT_HOVER_TIMINGS.dwellMs);
  const calloutMs = Math.max(
    dwellMs + 40,
    clampDelay(overrides.calloutMs, 100, 600, DEFAULT_HOVER_TIMINGS.calloutMs)
  );
  const detailMs = Math.max(
    calloutMs + 120,
    clampDelay(overrides.detailMs, 300, 1500, DEFAULT_HOVER_TIMINGS.detailMs)
  );
  const leaveGraceMs = clampDelay(overrides.leaveGraceMs, 0, 250, DEFAULT_HOVER_TIMINGS.leaveGraceMs);
  return { dwellMs, calloutMs, detailMs, leaveGraceMs };
}

function createHoverController(options = {}) {
  const setTimer = options.setTimeout || ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = options.clearTimeout || ((id) => clearTimeout(id));
  let onChange = typeof options.onChange === 'function' ? options.onChange : null;
  let timings = normalizeTimings(options.timings || {});

  let destroyed = false;
  let progressive = options.progressive !== false;

  const state = {
    hoveredId: null,
    stage: 0,
    leaving: false,
    token: 0
  };

  const timers = {
    dwell: 0,
    callout: 0,
    detail: 0,
    leave: 0
  };

  function clearStageTimers() {
    for (const key of ['dwell', 'callout', 'detail']) {
      if (timers[key]) {
        clearTimer(timers[key]);
        timers[key] = 0;
      }
    }
  }

  function clearLeaveTimer() {
    if (timers.leave) {
      clearTimer(timers.leave);
      timers.leave = 0;
    }
  }

  function clearAllTimers() {
    clearStageTimers();
    clearLeaveTimer();
  }

  function snapshot() {
    return {
      hoveredId: state.hoveredId,
      stage: state.stage,
      leaving: state.leaving
    };
  }

  function emitChange() {
    if (!destroyed && onChange) {
      onChange(snapshot());
    }
  }

  function scheduleRemainingStages(nodeId, currentStage, token) {
    clearStageTimers();
    if (destroyed || !progressive) return;

    // Schedule only stages above currentStage; preserve elapsed progression cleanly
    // when resuming after an aborted leave within leaveGraceMs.
    let baseOffset = 0;
    if (currentStage === 2) baseOffset = timings.dwellMs;
    else if (currentStage === 3) baseOffset = timings.calloutMs;
    else if (currentStage >= 4) return;

    if (currentStage < 2) {
      const waitDwell = Math.max(0, timings.dwellMs - baseOffset);
      timers.dwell = setTimer(() => {
        timers.dwell = 0;
        if (destroyed || state.token !== token || state.hoveredId !== nodeId || state.leaving) return;
        if (state.stage < 2) {
          state.stage = 2;
          emitChange();
        }
      }, waitDwell);
    }

    if (currentStage < 3) {
      const waitCallout = Math.max(0, timings.calloutMs - baseOffset);
      timers.callout = setTimer(() => {
        timers.callout = 0;
        if (destroyed || state.token !== token || state.hoveredId !== nodeId || state.leaving) return;
        if (state.stage < 3) {
          state.stage = 3;
          emitChange();
        }
      }, waitCallout);
    }

    if (currentStage < 4) {
      const waitDetail = Math.max(0, timings.detailMs - baseOffset);
      timers.detail = setTimer(() => {
        timers.detail = 0;
        if (destroyed || state.token !== token || state.hoveredId !== nodeId || state.leaving) return;
        if (state.stage < 4) {
          state.stage = 4;
          emitChange();
        }
      }, waitDetail);
    }
  }

  function pointerMove(rawHitId) {
    if (destroyed) return false;
    const hitId = rawHitId ? String(rawHitId) : null;

    if (hitId && hitId === state.hoveredId) {
      if (state.leaving) {
        clearLeaveTimer();
        state.leaving = false;
        scheduleRemainingStages(hitId, state.stage, state.token);
        emitChange();
        return true;
      }
      return false;
    }

    if (hitId) {
      clearAllTimers();
      state.token += 1;
      state.hoveredId = hitId;
      state.leaving = false;
      state.stage = progressive ? 1 : 4;
      emitChange();
      if (progressive) {
        scheduleRemainingStages(hitId, 1, state.token);
      }
      return true;
    }

    // !hitId: enter leave grace once; moving across empty space does not extend grace.
    if (state.hoveredId !== null && !state.leaving) {
      clearStageTimers();
      state.leaving = true;
      const expectedToken = state.token;
      const expectedId = state.hoveredId;
      timers.leave = setTimer(() => {
        timers.leave = 0;
        if (destroyed || state.token !== expectedToken || state.hoveredId !== expectedId || !state.leaving) return;
        state.hoveredId = null;
        state.stage = 0;
        state.leaving = false;
        emitChange();
      }, timings.leaveGraceMs);
      return true;
    }

    return false;
  }

  function pointerLeave() {
    return pointerMove(null);
  }

  function resetImmediate() {
    clearAllTimers();
    const hadState = state.hoveredId !== null || state.stage !== 0 || state.leaving;
    state.token += 1;
    state.hoveredId = null;
    state.stage = 0;
    state.leaving = false;
    if (hadState) emitChange();
    return hadState;
  }

  function syncVisibleNodes(visibleNodes) {
    if (!state.hoveredId) return false;
    const exists = visibleNodes
      ? (visibleNodes instanceof Set ? visibleNodes.has(state.hoveredId) : Object.hasOwn(visibleNodes, state.hoveredId))
      : false;
    if (!exists) return resetImmediate();
    return false;
  }

  function setProgressive(enabled) {
    progressive = Boolean(enabled);
    if (!progressive && state.hoveredId && state.stage < 4) {
      clearStageTimers();
      state.stage = 4;
      emitChange();
    }
  }

  function setTimings(nextTimings) {
    timings = normalizeTimings({ ...timings, ...nextTimings });
  }

  function destroy() {
    clearAllTimers();
    destroyed = true;
    state.token += 1;
    state.hoveredId = null;
    state.stage = 0;
    state.leaving = false;
    onChange = null;
  }

  return {
    get hoveredId() { return state.hoveredId; },
    get stage() { return state.stage; },
    get leaving() { return state.leaving; },
    getState: snapshot,
    pointerMove,
    pointerLeave,
    resetImmediate,
    syncVisibleNodes,
    setProgressive,
    setTimings,
    destroy
  };
}

module.exports = {
  DEFAULT_HOVER_TIMINGS,
  normalizeTimings,
  createHoverController
};
