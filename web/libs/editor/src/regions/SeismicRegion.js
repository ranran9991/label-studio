import { getType, isAlive, types } from "mobx-state-tree";

import Registry from "../core/Registry";
import { AreaMixin } from "../mixins/AreaMixin";
import NormalizationMixin from "../mixins/Normalization";
import RegionsMixin from "../mixins/Regions";
import { SeismicModel } from "../tags/object/Seismic/model";

const round3 = (v) => (v === null || v === undefined ? v : Math.round(v * 1000) / 1000);

const SeismicPick = types.model("SeismicPick", {
  trace: types.number,
  time: types.number,
});

/**
 * A region on seismic data. One of three kinds:
 *  - pick:    a single arrival time on one trace
 *  - horizon: a line of picks across traces (at most one pick per trace)
 *  - box:     a trace range × time window
 *
 * Trace numbers are 0-based indices within the task's gather; times are in milliseconds.
 * @example
 * { "value": { "kind": "pick", "trace": 12, "time": 245.3, "seismiclabels": ["P"] } }
 * { "value": { "kind": "horizon", "picks": [{ "trace": 0, "time": 31.2 }, { "trace": 1, "time": 33.9 }], "seismiclabels": ["First break"] } }
 * { "value": { "kind": "box", "trace_start": 10, "trace_end": 30, "time_start": 400, "time_end": 900, "seismiclabels": ["Ground roll"] } }
 * @typedef {Object} SeismicRegionResult
 */
const Model = types
  .model("SeismicRegionModel", {
    type: "seismicregion",
    object: types.late(() => types.reference(SeismicModel)),
    kind: types.optional(types.enumeration(["pick", "horizon", "box"]), "pick"),
    trace: types.maybeNull(types.number),
    time: types.maybeNull(types.number),
    trace_start: types.maybeNull(types.number),
    trace_end: types.maybeNull(types.number),
    time_start: types.maybeNull(types.number),
    time_end: types.maybeNull(types.number),
    picks: types.optional(types.array(SeismicPick), []),
  })
  .volatile(() => ({
    hideable: true,
    editorEnabled: true,
  }))
  .views((self) => ({
    get parent() {
      return isAlive(self) ? self.object : null;
    },

    get editableFields() {
      if (self.kind === "pick") {
        return [
          { property: "trace", label: "Trace" },
          { property: "time", label: "Time (ms)" },
        ];
      }
      if (self.kind === "box") {
        return [
          { property: "trace_start", label: "From trace" },
          { property: "trace_end", label: "To trace" },
          { property: "time_start", label: "From (ms)" },
          { property: "time_end", label: "To (ms)" },
        ];
      }
      return [];
    },

    /** Bounds in data coordinates: traces [t0, t1], time [s0, s1] (ms) */
    getProperty(name) {
      return self[name];
    },

    getPropertyType(name) {
      // nullable numbers are edited as plain numbers in the details panel
      if (self.editableFields.some((f) => f.property === name)) return types.number;
      return getType(self).properties[name];
    },

    isPropertyEditable(name) {
      return self.editableFields.some((f) => f.property === name);
    },

    get hasEditableFields() {
      return self.editableFields.length > 0;
    },

    get dataBounds() {
      if (self.kind === "pick" && self.trace !== null) {
        return { t0: self.trace - 0.5, t1: self.trace + 0.5, s0: self.time, s1: self.time };
      }
      if (self.kind === "box" && self.trace_start !== null) {
        return {
          t0: Math.min(self.trace_start, self.trace_end) - 0.5,
          t1: Math.max(self.trace_start, self.trace_end) + 0.5,
          s0: Math.min(self.time_start, self.time_end),
          s1: Math.max(self.time_start, self.time_end),
        };
      }
      if (self.kind === "horizon" && self.picks.length) {
        let t0 = Number.POSITIVE_INFINITY;
        let t1 = Number.NEGATIVE_INFINITY;
        let s0 = Number.POSITIVE_INFINITY;
        let s1 = Number.NEGATIVE_INFINITY;
        for (const p of self.picks) {
          t0 = Math.min(t0, p.trace);
          t1 = Math.max(t1, p.trace);
          s0 = Math.min(s0, p.time);
          s1 = Math.max(s1, p.time);
        }
        return { t0: t0 - 0.5, t1: t1 + 0.5, s0, s1 };
      }
      return null;
    },

    get sortedPicks() {
      return self.picks.slice().sort((a, b) => a.trace - b.trace);
    },

    get bboxCoordsCanvas() {
      return null;
    },

    getShape() {
      return null;
    },
  }))
  .actions((self) => ({
    serialize() {
      const value = { kind: self.kind };
      if (self.kind === "pick") {
        value.trace = self.trace;
        value.time = round3(self.time);
      } else if (self.kind === "box") {
        value.trace_start = Math.min(self.trace_start, self.trace_end);
        value.trace_end = Math.max(self.trace_start, self.trace_end);
        value.time_start = round3(Math.min(self.time_start, self.time_end));
        value.time_end = round3(Math.max(self.time_start, self.time_end));
      } else {
        value.picks = self.sortedPicks.map((p) => ({ trace: p.trace, time: round3(p.time) }));
      }
      return { value };
    },

    selectRegion() {
      self.parent?.scrollToRegion(self);
    },

    onSelectInOutliner() {
      self.parent?.scrollToRegion(self);
    },

    setPick(trace, time) {
      if (self.locked) return;
      self.trace = trace;
      self.time = time;
    },

    setBox(traceStart, traceEnd, timeStart, timeEnd) {
      if (self.locked) return;
      self.trace_start = traceStart;
      self.trace_end = traceEnd;
      self.time_start = timeStart;
      self.time_end = timeEnd;
    },

    /** Set (replace) picks on the given traces: entries = [{trace, time}] */
    setHorizonPicks(entries) {
      if (self.locked || !entries.length) return;
      const byTrace = new Map(self.picks.map((p) => [p.trace, p.time]));
      for (const { trace, time } of entries) byTrace.set(trace, time);
      self.picks = Array.from(byTrace, ([trace, time]) => ({ trace, time })).sort((a, b) => a.trace - b.trace);
    },

    removeHorizonPicks(traces) {
      if (self.locked) return;
      const remove = new Set(traces);
      self.picks = self.picks.filter((p) => !remove.has(p.trace));
    },

    replacePicks(picks) {
      if (self.locked) return;
      self.picks = picks;
    },

    shiftHorizon(dTime) {
      if (self.locked) return;
      self.picks = self.picks.map((p) => ({ trace: p.trace, time: self.parent.clampTime(p.time + dTime) }));
    },

    setProperty(propName, value) {
      if (!self.editableFields.some((f) => f.property === propName)) return;
      const v = Number(value);
      if (!Number.isFinite(v)) return;
      if (propName.startsWith("trace")) self[propName] = self.parent ? self.parent.clampTrace(v) : Math.round(v);
      else self[propName] = self.parent ? self.parent.clampTime(v) : v;
    },
  }));

const SeismicRegionModel = types.compose("SeismicRegionModel", RegionsMixin, AreaMixin, NormalizationMixin, Model);

Registry.addRegionType(SeismicRegionModel, "seismic");

export { SeismicRegionModel };
