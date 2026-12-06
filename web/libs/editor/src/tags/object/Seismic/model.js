import { flow, getRoot, getType, isAlive, types } from "mobx-state-tree";
import { AnnotationMixin } from "../../../mixins/AnnotationMixin";
import IsReadyMixin from "../../../mixins/IsReadyMixin";
import ProcessAttrsMixin from "../../../mixins/ProcessAttrs";
import { parseValue } from "../../../utils/data";
import ObjectBase from "../Base";
import { loadSeismicData } from "./data";
import {
  applicableFilter,
  DEFAULT_FILTER,
  filterAll,
  isFilterActive,
  normalizeFilter,
  validateFilter,
} from "./filters";
import { buildPyramid, processData, snapTime } from "./render";

/**
 * The `Seismic` tag displays seismic waveforms (SEG-Y gathers) as wiggle traces and/or a variable-density
 * image and lets you pick arrivals, draw horizons across traces and outline events with `SeismicLabels`.
 *
 * Upload `.sgy` / `.segy` files directly: they are split into one task per gather (field record, CDP, inline…).
 * The task value can also be a URL to a small raw SEG-Y file or JSON `{ "traces": [[...], ...], "dt_ms": 2 }`.
 *
 * Mouse: scroll to pan, Ctrl/⌘ + scroll (or pinch) to zoom, Alt + scroll to stretch time only, Ctrl/⌘ + Shift + scroll
 * to stretch traces only, Shift + scroll to pan traces; drag (or scroll over) the time or trace axis to stretch just
 * that axis, double-click it to fit; right-drag in the plot stretches both axes the same way (horizontal motion the
 * horizontal axis, vertical motion the vertical one); drag the bottom edge to resize the plot. Drag with the middle
 * button / Space held / no label selected to pan. Keys (when the viewer is focused): `+`/`-` gain, arrows pan,
 * Shift + arrows stretch / compress the axis along the arrow, `Home` fit, `Shift` while picking disables snapping.
 *
 * @example
 * <View>
 *   <Seismic name="seismic" value="$seismic" snap="peak" />
 *   <SeismicLabels name="fb" toName="seismic" tool="horizon">
 *     <Label value="First break" background="red" />
 *   </SeismicLabels>
 *   <SeismicLabels name="phases" toName="seismic" tool="pick">
 *     <Label value="P" background="blue" />
 *     <Label value="S" background="orange" />
 *   </SeismicLabels>
 * </View>
 * @name Seismic
 * @regions SeismicRegion
 * @meta_title Seismic Tag for SEG-Y Waveform Labeling
 * @meta_description Label seismic waveforms from SEG-Y files: picks, horizons and event boxes.
 * @param {string} name                       - Name of the element
 * @param {string} value                      - Data field with the SEG-Y endpoint URL, raw SEG-Y URL or JSON traces
 * @param {string} [height=560]               - Height of the plot in pixels
 * @param {vertical|horizontal} [orientation=vertical] - Time axis direction: down (exploration) or right (seismology)
 * @param {auto|wiggle|density|both} [display=auto] - Rendering mode
 * @param {gray|seismic|redblue|viridis} [colormap=gray] - Colormap for density display
 * @param {trace|global|none} [normalize=trace] - Amplitude normalization
 * @param {number} [agc=0]                    - AGC window in ms (0 = off)
 * @param {number} [clip=99]                  - Amplitude clipping percentile
 * @param {number} [gain=1]                   - Initial display gain
 * @param {none|peak|trough|zero|energy} [snap=none] - Snap picks to a waveform feature
 * @param {number} [snapWindow=10]            - Snap search half-window in ms
 * @param {string} [headerKey]                - Trace header shown on the trace axis (cdp, offset, field_record, …);
 *                                               default: CDP when the traces have distinct CDP numbers
 * @param {boolean} [showLabels=true]         - Show label names next to regions
 * @param {ms|s} [timeUnit=ms]                - Unit used to display times (results are always stored in ms)
 * @param {string} [gatherBy=auto]            - Import only: header used to split SEG-Y files into tasks
 * @param {number} [tracesPerTask=480]        - Import only: maximum number of traces per task
 * @param {none|lowpass|highpass|bandpass} [filterType=none] - Default trace filter (annotators can change it)
 * @param {number} [lowCut]                   - High-pass corner in Hz (highpass, bandpass)
 * @param {number} [highCut]                  - Low-pass corner in Hz (lowpass, bandpass)
 * @param {number} [filterOrder=4]            - Butterworth order
 * @param {boolean} [zeroPhase=true]          - Filter forward and backward so arrivals are not shifted
 * @param {number} [notch=50]                 - Power-line notch: 0 (off), 50 or 60 Hz
 * @param {boolean} [harmonics=true]         - Also notch the harmonics of the line frequency (up to Nyquist)
 * @param {none|demean|linear} [detrend=none] - Remove the mean or a linear trend from each trace
 */
const TagAttrs = types.model({
  value: types.maybeNull(types.string),
  height: types.optional(types.string, "560"),
  orientation: types.optional(types.enumeration(["vertical", "horizontal"]), "vertical"),
  display: types.optional(types.enumeration(["auto", "wiggle", "density", "both"]), "auto"),
  colormap: types.optional(types.string, "gray"),
  normalize: types.optional(types.enumeration(["trace", "global", "none"]), "trace"),
  agc: types.optional(types.string, "0"),
  clip: types.optional(types.string, "99"),
  gain: types.optional(types.string, "1"),
  snap: types.optional(types.enumeration(["none", "peak", "trough", "zero", "energy"]), "none"),
  snapwindow: types.optional(types.string, "10"),
  headerkey: types.maybeNull(types.string),
  showlabels: types.optional(types.boolean, true),
  timeunit: types.optional(types.enumeration(["ms", "s"]), "ms"),
  gatherby: types.maybeNull(types.string),
  tracespertask: types.maybeNull(types.string),
  filespertask: types.maybeNull(types.string),
  filtertype: types.optional(types.string, "none"),
  lowcut: types.maybeNull(types.string),
  highcut: types.maybeNull(types.string),
  filterorder: types.optional(types.string, "4"),
  zerophase: types.optional(types.boolean, true),
  notch: types.optional(types.string, "50"),
  harmonics: types.optional(types.boolean, true),
  detrend: types.optional(types.string, "none"),
});

const PREF_KEYS = [
  "gain",
  "display",
  "colormap",
  "normalize",
  "agc",
  "snap",
  "snapWindow",
  "headerKey",
  "tool",
  "filter",
  "filterPanel",
  "plotHeight",
];

export const MIN_PLOT_HEIGHT = 200;
export const MAX_PLOT_HEIGHT = 4000;

// small cache so switching annotations / re-mounting doesn't download the same gather again
const dataCache = new Map();
const CACHE_SIZE = 6;

async function loadCached(value, signal) {
  const key = typeof value === "string" ? value : null;
  if (key && dataCache.has(key)) {
    const hit = dataCache.get(key);
    dataCache.delete(key);
    dataCache.set(key, hit);
    return hit;
  }
  const promise = loadSeismicData(value, { signal });
  if (!key) return promise;
  dataCache.set(key, promise);
  while (dataCache.size > CACHE_SIZE) dataCache.delete(dataCache.keys().next().value);
  try {
    return await promise;
  } catch (err) {
    dataCache.delete(key);
    throw err;
  }
}

const num = (v, fallback) => {
  const n = Number.parseFloat(v);
  return Number.isFinite(n) ? n : fallback;
};

const Model = types
  .model("SeismicModel", {
    type: "seismic",
    _value: types.optional(types.frozen(), null),
  })
  .volatile(() => ({
    seis: null,
    disp: null,
    dispPyramid: null,
    loading: false,
    error: null,
    viewport: { t0: -0.5, t1: 0.5, s0: 0, s1: 1 },
    viewGain: 1,
    viewDisplay: "auto",
    viewColormap: "gray",
    viewNormalize: "trace",
    viewAgc: 0,
    viewSnap: "none",
    viewSnapWindow: 10,
    viewHeaderKey: null,
    viewTool: "pick",
    viewFilter: DEFAULT_FILTER,
    // filtered copy of seis.data (null when no filter is active), and the state of the background run
    filtered: null,
    filtering: false,
    filterProgress: 0,
    filterError: null,
    viewFilterPanel: false,
    // plot height chosen by dragging the resize handle (null: the tag's `height`)
    viewPlotHeight: null,
    _filterRun: null,
    cursor: null,
  }))
  .views((self) => ({
    get store() {
      return getRoot(self);
    },

    states() {
      return self.annotation?.toNames.get(self.name) || [];
    },

    activeStates() {
      return self.states().filter((s) => s.isSelected && getType(s).name === "SeismicLabelsModel");
    },

    get activeControl() {
      return self.activeStates()[0] ?? null;
    },

    get hasActiveLabel() {
      return !!self.activeControl?.selectedValues()?.length;
    },

    /** Tool forced by the active label group (`tool` attribute) or chosen in the toolbar */
    get activeTool() {
      const forced = self.activeControl?.tool;
      return forced && forced !== "any" ? forced : self.viewTool;
    },

    get readonly() {
      return self.annotation?.isReadOnly?.() ?? false;
    },

    /** Filter defaults from the tag attributes (used until the annotator changes them). */
    get configFilter() {
      return normalizeFilter({
        type: self.filtertype,
        low: self.lowcut ?? DEFAULT_FILTER.low,
        high: self.highcut ?? DEFAULT_FILTER.high,
        order: self.filterorder,
        zeroPhase: self.zerophase,
        notch: self.notch,
        harmonics: self.harmonics,
        detrend: self.detrend,
      });
    },

    get showFilterPanel() {
      return self.viewFilterPanel;
    },

    /** The chosen filter as it applies to this record's sampling ({ filter, skipped }; see applicableFilter). */
    get appliedFilter() {
      return self.seis ? applicableFilter(self.viewFilter, self.seis.dt) : { filter: self.viewFilter, skipped: null };
    },

    get filterActive() {
      return isFilterActive(self.appliedFilter.filter) && !self.filterError;
    },

    /** Samples used for snapping and amplitude readout: what is on screen (filtered when a filter is on). */
    get analysisSeis() {
      if (!self.seis) return null;
      return self.filtered ? { ...self.seis, data: self.filtered } : self.seis;
    },

    get prefsKey() {
      const attrs = [
        self.display,
        self.colormap,
        self.normalize,
        self.agc,
        self.gain,
        self.snap,
        self.snapwindow,
        self.filtertype,
        self.lowcut,
        self.highcut,
        self.notch,
        self.harmonics,
        self.detrend,
      ];
      return `lsf-seismic:${self.name}:${attrs.join("|")}`;
    },

    get headerOptions() {
      if (!self.seis) return [];
      return Object.keys(self.seis.headers).filter((k) => {
        const arr = self.seis.headers[k];
        return Array.isArray(arr) && arr.some((v) => v !== 0 && v !== arr[0]);
      });
    },

    get effectiveHeaderKey() {
      const opts = self.headerOptions;
      if (self.viewHeaderKey && self.seis?.headers[self.viewHeaderKey]) return self.viewHeaderKey;
      if (self.headerkey && self.seis?.headers[self.headerkey]) return self.headerkey;
      for (const key of ["cdp", "offset", "trace_number", "crossline", "trace_index"]) {
        if (opts.includes(key)) return key;
      }
      return "trace_index";
    },

    headerValue(trace) {
      const arr = self.seis?.headers?.[self.effectiveHeaderKey];
      return arr ? arr[Math.round(trace)] : undefined;
    },

    get duration() {
      if (!self.seis) return 1;
      return (self.seis.nSamples - 1) * self.seis.dt;
    },

    get timeRange() {
      const t0 = self.seis?.t0 ?? 0;
      return [t0, t0 + self.duration];
    },

    clampTrace(trace) {
      if (!self.seis) return 0;
      return Math.max(0, Math.min(self.seis.nTraces - 1, Math.round(trace)));
    },

    clampTime(time) {
      const [a, b] = self.timeRange;
      return Math.max(a, Math.min(b, time));
    },

    /** Snap a time on a trace; `minWindowMs` lets the view keep a minimum on-screen snapping radius. */
    snapped(trace, time, disable = false, minWindowMs = 0) {
      const t = self.clampTime(time);
      if (disable) return t;
      const windowMs = Math.max(self.viewSnapWindow, minWindowMs);
      return self.clampTime(snapTime(self.analysisSeis, trace, t, self.viewSnap, windowMs));
    },

    formatTime(ms, digits) {
      if (self.timeunit === "s") return `${(ms / 1000).toFixed(digits ?? 3)} s`;
      return `${ms.toFixed(digits ?? 1)} ms`;
    },

    /** Wall-clock time for a record time (ms) when the record has a start time, e.g. "12:00:13.823". */
    clockTime(ms) {
      const start = self.seis?.startTime;
      if (start == null) return null;
      const d = new Date(start + ms);
      const pad = (n, w = 2) => String(n).padStart(w, "0");
      return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}.${pad(d.getUTCMilliseconds(), 3)}`;
    },

    /** File (of a record stitched from several files) that contains a record time. */
    fileAt(ms) {
      const b = self.seis?.fileBoundaries;
      if (!b?.length) return null;
      let name = b[0].name;
      for (const f of b) if (f.time_ms <= ms) name = f.name;
      return name;
    },

    amplitudeAt(trace, time) {
      if (!self.seis) return null;
      const tr = Math.round(trace);
      const s = Math.round((time - self.seis.t0) / self.seis.dt);
      if (tr < 0 || tr >= self.seis.nTraces || s < 0 || s >= self.seis.nSamples) return null;
      return self.analysisSeis.data[tr * self.seis.nSamples + s];
    },
  }))
  .actions((self) => ({
    afterCreate() {
      self.viewGain = num(self.gain, 1);
      self.viewDisplay = self.display;
      self.viewColormap = self.colormap;
      self.viewNormalize = self.normalize;
      self.viewAgc = num(self.agc, 0);
      self.viewSnap = self.snap;
      self.viewSnapWindow = num(self.snapwindow, 10);
      self.viewHeaderKey = null;
      self.viewFilter = self.configFilter;
      self.loadPrefs();
      self.viewFilter = normalizeFilter(self.viewFilter);
    },

    beforeDestroy() {
      if (self._filterRun) self._filterRun.cancelled = true;
    },

    loadPrefs() {
      try {
        const raw = window.localStorage?.getItem(self.prefsKey);
        if (!raw) return;
        const prefs = JSON.parse(raw);
        for (const key of PREF_KEYS) {
          const prop = `view${key[0].toUpperCase()}${key.slice(1)}`;
          if (prefs[key] !== undefined && prefs[key] !== null) self[prop] = prefs[key];
        }
      } catch (_e) {
        // ignore broken preferences
      }
    },

    savePrefs() {
      try {
        const prefs = {};
        for (const key of PREF_KEYS) prefs[key] = self[`view${key[0].toUpperCase()}${key.slice(1)}`];
        window.localStorage?.setItem(self.prefsKey, JSON.stringify(prefs));
      } catch (_e) {
        // storage unavailable
      }
    },

    updateValue(store) {
      const raw = store?.task?.dataObj?.[self.value?.replace(/^\$/, "")];
      // value may be a templated string or an inline object
      if (raw && typeof raw === "object") {
        self._value = raw;
      } else {
        self._value = parseValue(self.value, store?.task?.dataObj ?? {});
      }
    },

    load: flow(function* () {
      self.loading = true;
      self.error = null;
      self.setReady(false);
      try {
        // cached loads are shared, so they are not aborted by a single viewer
        const seis = yield loadCached(self._value, undefined);
        if (!isAlive(self)) return;
        self.seis = seis;
        self.filtered = null;
        // show the unfiltered data right away; the filtered version replaces it when ready
        self.reprocess();
        self.fit();
        self.refilter();
      } catch (err) {
        if (!isAlive(self)) return;
        console.error(err);
        self.error = err?.message ?? String(err);
      } finally {
        if (isAlive(self)) {
          self.loading = false;
          self.setReady(true);
        }
      }
    }),

    /** Normalization / AGC / clipping of the (filtered) samples into display data. */
    reprocess() {
      if (!self.seis) return;
      self.disp = processData(self.analysisSeis, {
        normalize: self.viewNormalize,
        agc: self.viewAgc,
        clip: num(self.clip, 99),
      });
      self.dispPyramid = buildPyramid(self.disp, self.seis.nTraces, self.seis.nSamples);
    },

    /** Re-run the trace filter in the background, then refresh the display. */
    refilter() {
      if (self._filterRun) self._filterRun.cancelled = true;
      self._filterRun = null;
      if (!self.seis) return;
      const settings = self.appliedFilter.filter;
      self.filterError = validateFilter(settings, self.seis.dt);
      if (!isFilterActive(settings) || self.filterError) {
        self.filtering = false;
        if (self.filtered) {
          self.filtered = null;
          self.reprocess();
        }
        return;
      }
      const run = { cancelled: false };
      self._filterRun = run;
      self.filtering = true;
      self.filterProgress = 0;
      filterAll(self.seis, settings, {
        signal: run,
        onProgress: (p) => !run.cancelled && isAlive(self) && self.setFilterProgress(p),
      })
        .then((result) => {
          if (result && !run.cancelled && isAlive(self)) self.setFiltered(result);
        })
        .catch((err) => {
          console.error(err);
          if (!run.cancelled && isAlive(self)) self.setFilterFailed(err?.message ?? String(err));
        });
    },

    setFilterProgress(p) {
      self.filterProgress = p;
    },

    setFiltered(data) {
      self.filtered = data;
      self.filtering = false;
      self._filterRun = null;
      self.reprocess();
    },

    setFilterFailed(message) {
      self.filtering = false;
      self.filterError = message;
    },

    /** Change filter settings (partial), e.g. `setFilter({ type: "bandpass", low: 2 })`. */
    setFilter(changes) {
      self.viewFilter = normalizeFilter({ ...self.viewFilter, ...changes });
      self.savePrefs();
      self.refilter();
    },

    resetFilter() {
      self.viewFilter = self.configFilter;
      self.savePrefs();
      self.refilter();
    },

    setPlotHeight(px, save = true) {
      self.viewPlotHeight = px === null ? null : Math.round(Math.max(MIN_PLOT_HEIGHT, Math.min(MAX_PLOT_HEIGHT, px)));
      if (save) self.savePrefs();
    },

    toggleFilterPanel() {
      self.viewFilterPanel = !self.viewFilterPanel;
      self.savePrefs();
    },

    setView(key, value) {
      const prop = `view${key[0].toUpperCase()}${key.slice(1)}`;
      self[prop] = value;
      if (key === "normalize" || key === "agc") self.reprocess();
      self.savePrefs();
    },

    setGain(value) {
      self.viewGain = Math.max(0.05, Math.min(100, value));
      self.savePrefs();
    },

    scaleGain(factor) {
      self.setGain(self.viewGain * factor);
    },

    setCursor(cursor) {
      self.cursor = cursor;
    },

    setViewport(vp) {
      if (!self.seis) return;
      const n = self.seis.nTraces;
      const [ta, tb] = self.timeRange;
      let { t0, t1, s0, s1 } = vp;
      // limits: at least 2 traces / 5 samples visible, at most everything plus a margin
      const minTr = Math.min(2, n);
      const maxTr = n + 1;
      let trSpan = Math.max(minTr, Math.min(maxTr, t1 - t0));
      const minS = Math.max(self.seis.dt * 5, 1e-6);
      const maxS = (tb - ta) * 1.05 || 1;
      let sSpan = Math.max(minS, Math.min(maxS, s1 - s0));
      const trCenter = (t0 + t1) / 2;
      const sCenter = (s0 + s1) / 2;
      t0 = trCenter - trSpan / 2;
      t1 = trCenter + trSpan / 2;
      s0 = sCenter - sSpan / 2;
      s1 = sCenter + sSpan / 2;
      // keep content in view
      const trLo = -0.5 - Math.max(0, (trSpan - n) / 2);
      const trHi = n - 0.5 + Math.max(0, (trSpan - n) / 2);
      if (t0 < trLo) [t0, t1] = [trLo, trLo + trSpan];
      if (t1 > trHi) [t0, t1] = [trHi - trSpan, trHi];
      const sLo = ta - Math.max(0, (sSpan - (tb - ta)) / 2);
      const sHi = tb + Math.max(0, (sSpan - (tb - ta)) / 2);
      if (s0 < sLo) [s0, s1] = [sLo, sLo + sSpan];
      if (s1 > sHi) [s0, s1] = [sHi - sSpan, sHi];
      trSpan = t1 - t0;
      sSpan = s1 - s0;
      self.viewport = { t0, t1, s0, s1 };
    },

    fit() {
      if (!self.seis) return;
      const [a, b] = self.timeRange;
      self.setViewport({ t0: -0.5, t1: self.seis.nTraces - 0.5, s0: a, s1: b });
    },

    /** Fit one axis ("time" or "traces") to all data, keeping the other. */
    fitAxis(axis) {
      if (!self.seis) return;
      const vp = self.viewport;
      if (axis === "time") {
        const [a, b] = self.timeRange;
        self.setViewport({ ...vp, s0: a, s1: b });
      } else {
        self.setViewport({ ...vp, t0: -0.5, t1: self.seis.nTraces - 0.5 });
      }
    },

    /** Zoom around an anchor point given in data coordinates. */
    zoom(factorTraces, factorTime, anchor) {
      self.zoomFrom(self.viewport, factorTraces, factorTime, anchor);
    },

    /** Zoom a given viewport (e.g. the one at the start of a drag) around an anchor; >1 stretches. */
    zoomFrom(vp, factorTraces, factorTime, anchor) {
      const at = anchor?.trace ?? (vp.t0 + vp.t1) / 2;
      const as = anchor?.time ?? (vp.s0 + vp.s1) / 2;
      self.setViewport({
        t0: at - (at - vp.t0) / factorTraces,
        t1: at + (vp.t1 - at) / factorTraces,
        s0: as - (as - vp.s0) / factorTime,
        s1: as + (vp.s1 - as) / factorTime,
      });
    },

    pan(dTraces, dTime) {
      const vp = self.viewport;
      self.setViewport({ t0: vp.t0 + dTraces, t1: vp.t1 + dTraces, s0: vp.s0 + dTime, s1: vp.s1 + dTime });
    },

    scrollToRegion(region) {
      const box = region.dataBounds;
      if (!box) return;
      const vp = self.viewport;
      const inView = box.t0 >= vp.t0 && box.t1 <= vp.t1 && box.s0 >= vp.s0 && box.s1 <= vp.s1;
      if (inView) return;
      const dTr = (box.t0 + box.t1) / 2 - (vp.t0 + vp.t1) / 2;
      const dS = (box.s0 + box.s1) / 2 - (vp.s0 + vp.s1) / 2;
      self.pan(dTr, dS);
    },

    // ----------------------------------------------------------- regions
    createRegion(areaValue) {
      const states = self.getAvailableStates();
      if (!states.length) return null;
      const control = states.find((s) => getType(s).name === "SeismicLabelsModel") ?? states[0];
      const others = states.filter((s) => s !== control);
      const labels = { [control.valueType]: control.selectedValues() };
      return self.annotation.createResult(areaValue, labels, control, self, false, others);
    },
  }));

export const SeismicModel = types.compose(
  "SeismicModel",
  TagAttrs,
  ProcessAttrsMixin,
  ObjectBase,
  AnnotationMixin,
  IsReadyMixin,
  Model,
);
