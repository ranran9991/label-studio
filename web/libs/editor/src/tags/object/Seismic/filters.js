/**
 * Standard trace filters for the Seismic viewer: demean / linear detrend, Butterworth low-pass, high-pass and
 * band-pass, and a power-line notch (optionally with harmonics).
 *
 * Filters are cascades of biquads computed in double precision. With `zeroPhase` (the default) each trace is
 * filtered forward and backward (like scipy's filtfilt), so arrivals are not shifted in time — important for
 * picking — and the effective order doubles. Edges are padded with an odd reflection to limit start-up transients.
 */

export const DEFAULT_FILTER = Object.freeze({
  detrend: "none", // none | demean | linear
  type: "none", // none | lowpass | highpass | bandpass
  low: 1, // Hz: high-pass corner (highpass, bandpass)
  high: 40, // Hz: low-pass corner (lowpass, bandpass)
  order: 4,
  zeroPhase: true,
  notch: 0, // Hz: 0 (off), 50 or 60
  harmonics: false,
});

export const FILTER_TYPES = [
  ["none", "No filter"],
  ["lowpass", "Low-pass"],
  ["highpass", "High-pass"],
  ["bandpass", "Band-pass"],
];

/** Normalize settings coming from preferences or tag attributes. */
export function normalizeFilter(f) {
  const s = { ...DEFAULT_FILTER, ...(f || {}) };
  const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
  return {
    detrend: ["none", "demean", "linear"].includes(s.detrend) ? s.detrend : "none",
    type: FILTER_TYPES.some(([t]) => t === s.type) ? s.type : "none",
    low: num(s.low, DEFAULT_FILTER.low),
    high: num(s.high, DEFAULT_FILTER.high),
    order: Math.max(1, Math.min(10, Math.round(num(s.order, 4)))),
    zeroPhase: s.zeroPhase !== false,
    notch: [0, 50, 60].includes(num(s.notch, 0)) ? num(s.notch, 0) : 0,
    harmonics: !!s.harmonics,
  };
}

export function isFilterActive(f) {
  return !!f && (f.detrend !== "none" || f.type !== "none" || f.notch > 0);
}

/** Highest notch frequency that is applied, as a fraction of Nyquist (notches above it have no effect). */
const NOTCH_LIMIT = 0.98;

/**
 * Settings as they apply at a sampling interval: a notch at or above the Nyquist frequency is dropped (it would
 * have no effect, e.g. the default 50 Hz notch on 100 Hz data). Returns { filter, skipped } where skipped describes
 * the dropped notch, or null.
 */
export function applicableFilter(f, dtMs) {
  const nyquist = 500 / dtMs;
  if (f.notch > 0 && f.notch >= nyquist * NOTCH_LIMIT) {
    return {
      filter: { ...f, notch: 0 },
      skipped: `${f.notch} Hz notch not applied: at or above the Nyquist frequency (${formatHz(nyquist)} Hz)`,
    };
  }
  return { filter: f, skipped: null };
}

/** Problems with the settings for a sampling interval, or null. */
export function validateFilter(f, dtMs) {
  if (!isFilterActive(f)) return null;
  const nyquist = 500 / dtMs;
  const check = (name, v) => {
    if (!(v > 0)) return `${name} must be above 0 Hz`;
    if (v >= nyquist) return `${name} must be below the Nyquist frequency (${formatHz(nyquist)} Hz)`;
    return null;
  };
  if (f.type === "highpass" || f.type === "bandpass") {
    const e = check("Low cut", f.low);
    if (e) return e;
  }
  if (f.type === "lowpass" || f.type === "bandpass") {
    const e = check("High cut", f.high);
    if (e) return e;
  }
  if (f.type === "bandpass" && f.low >= f.high) return "Low cut must be below high cut";
  if (f.notch > 0 && f.notch >= nyquist) return `Notch ${f.notch} Hz is above the Nyquist frequency`;
  return null;
}

export function formatHz(v) {
  return Number(v.toFixed(v < 10 ? 2 : 1)).toString();
}

/** Short description, e.g. "BP 2–40 Hz · order 4 · zero-phase · notch 50 Hz". */
export function describeFilter(f) {
  if (!isFilterActive(f)) return "";
  const parts = [];
  if (f.detrend === "demean") parts.push("demean");
  if (f.detrend === "linear") parts.push("detrend");
  if (f.type === "lowpass") parts.push(`LP ${formatHz(f.high)} Hz`);
  if (f.type === "highpass") parts.push(`HP ${formatHz(f.low)} Hz`);
  if (f.type === "bandpass") parts.push(`BP ${formatHz(f.low)}–${formatHz(f.high)} Hz`);
  if (f.type !== "none") parts.push(`order ${f.order}${f.zeroPhase ? " · zero-phase" : ""}`);
  if (f.notch) parts.push(`notch ${f.notch} Hz${f.harmonics ? " + harmonics" : ""}`);
  return parts.join(" · ");
}

// ---------------------------------------------------------------------- design

/** Biquad [b0, b1, b2, a1, a2] (a0 normalized to 1), RBJ cookbook formulas. */
function biquad(kind, f0, fs, q) {
  const w = (2 * Math.PI * f0) / fs;
  const cos = Math.cos(w);
  const alpha = Math.sin(w) / (2 * q);
  let b0;
  let b1;
  let b2;
  if (kind === "lowpass") {
    b0 = (1 - cos) / 2;
    b1 = 1 - cos;
    b2 = (1 - cos) / 2;
  } else if (kind === "highpass") {
    b0 = (1 + cos) / 2;
    b1 = -(1 + cos);
    b2 = (1 + cos) / 2;
  } else {
    // notch
    b0 = 1;
    b1 = -2 * cos;
    b2 = 1;
  }
  const a0 = 1 + alpha;
  return [b0 / a0, b1 / a0, b2 / a0, (-2 * cos) / a0, (1 - alpha) / a0];
}

/** First-order section as a biquad (bilinear transform with prewarping). */
function firstOrder(kind, f0, fs) {
  const k = Math.tan((Math.PI * f0) / fs);
  const a0 = 1 + k;
  if (kind === "lowpass") return [k / a0, k / a0, 0, (k - 1) / a0, 0];
  return [1 / a0, -1 / a0, 0, (k - 1) / a0, 0];
}

/**
 * Butterworth of `order` as second-order sections: each pole pair gets Q = 1 / (2 cos θk), θk being the pole
 * angle from the negative real axis: (2k − 1)π / 2N for even orders, kπ / N for odd orders (whose real pole
 * becomes a first-order section).
 */
function butterworth(kind, f0, fs, order) {
  const sections = [];
  for (let k = 1; k <= Math.floor(order / 2); k++) {
    const theta = order % 2 ? (k * Math.PI) / order : ((2 * k - 1) * Math.PI) / (2 * order);
    sections.push(biquad(kind, f0, fs, 1 / (2 * Math.cos(theta))));
  }
  if (order % 2) sections.push(firstOrder(kind, f0, fs));
  return sections;
}

/** All sections for settings at sampling frequency fs (Hz). */
export function designSections(f, fs) {
  const sections = [];
  if (f.type === "highpass" || f.type === "bandpass") sections.push(...butterworth("highpass", f.low, fs, f.order));
  if (f.type === "lowpass" || f.type === "bandpass") sections.push(...butterworth("lowpass", f.high, fs, f.order));
  if (f.notch > 0) {
    const nyquist = fs / 2;
    const count = f.harmonics ? 10 : 1;
    for (let h = 1; h <= count && f.notch * h < nyquist * NOTCH_LIMIT; h++) {
      sections.push(biquad("notch", f.notch * h, fs, 30)); // -3 dB width ≈ f0 / 30
    }
  }
  return sections;
}

/** Edge padding: about one period of the lowest corner, capped by the trace length. */
function padLength(f, fs, n) {
  const corners = [];
  if (f.type === "highpass" || f.type === "bandpass") corners.push(f.low);
  if (f.type === "lowpass" || f.type === "bandpass") corners.push(f.high);
  if (f.notch > 0) corners.push(f.notch);
  const lowest = corners.length ? Math.min(...corners) : fs;
  return Math.max(0, Math.min(n - 1, Math.ceil((1.5 * fs) / lowest)));
}

// ---------------------------------------------------------------------- application

function runSections(x, sections, reverse) {
  const n = x.length;
  for (const [b0, b1, b2, a1, a2] of sections) {
    // transposed direct form II, initialized to the steady state for the first sample
    const x0 = x[reverse ? n - 1 : 0];
    const gain = (b0 + b1 + b2) / (1 + a1 + a2);
    const y0 = Number.isFinite(gain) ? x0 * gain : 0;
    let z1 = y0 - b0 * x0;
    let z2 = b2 * x0 - a2 * y0;
    if (reverse) {
      for (let i = n - 1; i >= 0; i--) {
        const xi = x[i];
        const yi = b0 * xi + z1;
        z1 = b1 * xi - a1 * yi + z2;
        z2 = b2 * xi - a2 * yi;
        x[i] = yi;
      }
    } else {
      for (let i = 0; i < n; i++) {
        const xi = x[i];
        const yi = b0 * xi + z1;
        z1 = b1 * xi - a1 * yi + z2;
        z2 = b2 * xi - a2 * yi;
        x[i] = yi;
      }
    }
  }
}

function detrendRow(x, mode) {
  const n = x.length;
  if (mode === "demean") {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += x[i];
    const mean = sum / n;
    for (let i = 0; i < n; i++) x[i] -= mean;
  } else if (mode === "linear" && n > 1) {
    // least-squares line over i = 0..n-1
    let sy = 0;
    let sxy = 0;
    for (let i = 0; i < n; i++) {
      sy += x[i];
      sxy += i * x[i];
    }
    const sx = ((n - 1) * n) / 2;
    const sxx = ((n - 1) * n * (2 * n - 1)) / 6;
    const slope = (n * sxy - sx * sy) / (n * sxx - sx * sx);
    const icpt = (sy - slope * sx) / n;
    for (let i = 0; i < n; i++) x[i] -= icpt + slope * i;
  }
}

/** Filter one trace (Float32Array view `src`) into `dst`; `work` is a Float64Array scratch buffer. */
export function filterTrace(src, dst, f, sections, pad, work) {
  const n = src.length;
  const x = work.subarray(0, n + 2 * pad);
  for (let i = 0; i < n; i++) x[pad + i] = src[i];
  const core = x.subarray(pad, pad + n);
  detrendRow(core, f.detrend);
  if (sections.length) {
    // odd reflection around the end samples
    const first = core[0];
    const last = core[n - 1];
    for (let i = 1; i <= pad; i++) {
      x[pad - i] = 2 * first - core[Math.min(i, n - 1)];
      x[pad + n - 1 + i] = 2 * last - core[Math.max(n - 1 - i, 0)];
    }
    runSections(x, sections, false);
    if (f.zeroPhase) runSections(x, sections, true);
  }
  for (let i = 0; i < n; i++) dst[i] = core[i];
}

/**
 * Filter all traces. Works in slices of ~10 ms and yields to the browser between them, so the page stays
 * responsive on large records. Resolves to a new Float32Array, or null when `signal.cancelled` is set.
 */
export async function filterAll(seis, settings, { onProgress, signal } = {}) {
  const f = normalizeFilter(settings);
  const { data, nTraces, nSamples, dt } = seis;
  const fs = 1000 / dt;
  const sections = designSections(f, fs);
  const pad = sections.length ? padLength(f, fs, nSamples) : 0;
  const out = new Float32Array(data.length);
  const work = new Float64Array(nSamples + 2 * pad);
  let tr = 0;
  while (tr < nTraces) {
    const sliceStart = performance.now();
    while (tr < nTraces && performance.now() - sliceStart < 10) {
      const off = tr * nSamples;
      filterTrace(data.subarray(off, off + nSamples), out.subarray(off, off + nSamples), f, sections, pad, work);
      tr++;
    }
    onProgress?.(tr / nTraces);
    if (tr < nTraces) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (signal?.cancelled) return null;
    }
  }
  return out;
}
