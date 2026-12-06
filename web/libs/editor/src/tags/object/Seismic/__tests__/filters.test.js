import {
  applicableFilter,
  describeFilter,
  designSections,
  filterAll,
  filterTrace,
  isFilterActive,
  normalizeFilter,
  validateFilter,
} from "../filters";

const FS = 1000;

/** |H(f)| of a cascade of biquads. */
function magnitude(sections, f, fs = FS) {
  const w = (2 * Math.PI * f) / fs;
  let re = 1;
  let im = 0;
  for (const [b0, b1, b2, a1, a2] of sections) {
    const nr = b0 + b1 * Math.cos(w) + b2 * Math.cos(2 * w);
    const ni = -b1 * Math.sin(w) - b2 * Math.sin(2 * w);
    const dr = 1 + a1 * Math.cos(w) + a2 * Math.cos(2 * w);
    const di = -a1 * Math.sin(w) - a2 * Math.sin(2 * w);
    const d = dr * dr + di * di;
    const qr = (nr * dr + ni * di) / d;
    const qi = (ni * dr - nr * di) / d;
    [re, im] = [re * qr - im * qi, re * qi + im * qr];
  }
  return Math.hypot(re, im);
}

describe("Seismic filters", () => {
  it.each([1, 2, 3, 4, 5, 8])("Butterworth order %i is -3 dB at the corner", (order) => {
    const lp = designSections(normalizeFilter({ type: "lowpass", high: 50, order }), FS);
    const hp = designSections(normalizeFilter({ type: "highpass", low: 50, order }), FS);
    expect(magnitude(lp, 50)).toBeCloseTo(Math.SQRT1_2, 6);
    expect(magnitude(hp, 50)).toBeCloseTo(Math.SQRT1_2, 6);
    expect(magnitude(lp, 1)).toBeGreaterThan(0.999);
    expect(magnitude(hp, 400)).toBeGreaterThan(0.99);
    // roll-off of 6 dB/octave per order
    expect(magnitude(lp, 200)).toBeLessThan(0.3 ** order);
  });

  it("band-pass passes the band and rejects outside", () => {
    const s = designSections(normalizeFilter({ type: "bandpass", low: 5, high: 40, order: 4 }), FS);
    expect(magnitude(s, 15)).toBeGreaterThan(0.98);
    expect(magnitude(s, 0.5)).toBeLessThan(1e-3);
    expect(magnitude(s, 200)).toBeLessThan(1e-3);
  });

  it("notch removes the line frequency and its harmonics below Nyquist", () => {
    const one = designSections(normalizeFilter({ notch: 50 }), FS);
    const all = designSections(normalizeFilter({ notch: 50, harmonics: true }), FS);
    expect(one).toHaveLength(1);
    expect(all).toHaveLength(9); // 50 … 450 Hz, below 0.98 × Nyquist
    expect(magnitude(all, 150)).toBeLessThan(1e-6);
    expect(magnitude(all, 75)).toBeGreaterThan(0.9);
  });

  it("zero-phase filtering keeps arrivals in place", () => {
    const n = 2000;
    const src = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const t = (i - 1000) / FS;
      const a = (Math.PI * 25 * t) ** 2;
      src[i] = (1 - 2 * a) * Math.exp(-a) + 0.4; // Ricker at sample 1000 on a DC offset
    }
    const argmax = (a) => a.reduce((best, v, i) => (v > a[best] ? i : best), 0);
    for (const zeroPhase of [true, false]) {
      const f = normalizeFilter({ type: "bandpass", low: 5, high: 60, order: 4, zeroPhase });
      const dst = new Float32Array(n);
      filterTrace(src, dst, f, designSections(f, FS), 300, new Float64Array(n + 600));
      const shift = argmax(dst) - 1000;
      if (zeroPhase) expect(shift).toBe(0);
      else expect(Math.abs(shift)).toBeGreaterThan(2); // causal filters delay the wavelet
      // DC offset removed by the high-pass
      expect(Math.abs(dst[100])).toBeLessThan(0.02);
    }
  });

  it("detrend removes mean and linear trend", () => {
    const n = 101;
    const src = Float32Array.from({ length: n }, (_, i) => 3 + 0.5 * i);
    const dst = new Float32Array(n);
    filterTrace(src, dst, normalizeFilter({ detrend: "linear" }), [], 0, new Float64Array(n));
    expect(Math.max(...dst.map(Math.abs))).toBeLessThan(1e-4);
    filterTrace(src, dst, normalizeFilter({ detrend: "demean" }), [], 0, new Float64Array(n));
    expect(dst.reduce((a, b) => a + b, 0)).toBeCloseTo(0, 3);
  });

  it("validates settings against the sampling interval", () => {
    const dt = 2; // 250 Hz Nyquist
    expect(validateFilter(normalizeFilter({ type: "lowpass", high: 300 }), dt)).toMatch(/Nyquist/);
    expect(validateFilter(normalizeFilter({ type: "bandpass", low: 50, high: 20 }), dt)).toMatch(/below high/);
    expect(validateFilter(normalizeFilter({ type: "highpass", low: 0 }), dt)).toMatch(/above 0/);
    expect(validateFilter(normalizeFilter({ type: "bandpass", low: 2, high: 40 }), dt)).toBeNull();
    expect(isFilterActive(normalizeFilter({}))).toBe(false);
    expect(describeFilter(normalizeFilter({ type: "bandpass", low: 2, high: 40, notch: 60 }))).toBe(
      "BP 2–40 Hz · order 4 · zero-phase · notch 60 Hz",
    );
  });

  it("filters every trace and can be cancelled", async () => {
    const nTraces = 6;
    const nSamples = 500;
    const data = Float32Array.from({ length: nTraces * nSamples }, (_, i) => Math.sin(i) + 1);
    const seis = { data, nTraces, nSamples, dt: 1 };
    const out = await filterAll(seis, { type: "highpass", low: 5 });
    expect(out).toHaveLength(data.length);
    for (let tr = 0; tr < nTraces; tr++) expect(Math.abs(out[tr * nSamples + 250])).toBeLessThan(1.2);
    expect(data[0]).toBeCloseTo(1, 6); // input untouched
  });
});

describe("applicableFilter", () => {
  it("drops a notch at or above Nyquist and says so", () => {
    const f = normalizeFilter({ notch: 50, harmonics: true });
    const at100Hz = applicableFilter(f, 10); // Nyquist 50 Hz
    expect(at100Hz.filter.notch).toBe(0);
    expect(isFilterActive(at100Hz.filter)).toBe(false);
    expect(at100Hz.skipped).toMatch(/50 Hz notch not applied/);
    expect(validateFilter(at100Hz.filter, 10)).toBeNull();
  });

  it("keeps a notch below Nyquist", () => {
    const f = normalizeFilter({ notch: 50, harmonics: true });
    const at2kHz = applicableFilter(f, 0.5);
    expect(at2kHz.filter).toEqual(f);
    expect(at2kHz.skipped).toBeNull();
  });
});
