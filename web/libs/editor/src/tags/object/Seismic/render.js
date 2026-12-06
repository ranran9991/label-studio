/**
 * Signal processing and canvas rendering for the <Seismic> tag.
 *
 * Coordinates: a "viewport" describes the visible data window
 *   { t0, t1 }  visible trace range (fractional trace indices, trace i is centered at i)
 *   { s0, s1 }  visible time range in ms
 * and the plot rectangle in CSS pixels { width, height }. `orientation` decides which
 * screen axis carries time ("vertical": time goes down, traces left→right; "horizontal":
 * time goes right, traces top→bottom).
 */

// ------------------------------------------------------------------ processing

function percentileAbs(arr, p, maxSamples = 200000) {
  const n = arr.length;
  if (!n) return 1;
  const step = Math.max(1, Math.floor(n / maxSamples));
  const sample = new Float32Array(Math.ceil(n / step));
  let k = 0;
  for (let i = 0; i < n; i += step) sample[k++] = Math.abs(arr[i]);
  const used = sample.subarray(0, k);
  used.sort();
  const idx = Math.min(k - 1, Math.max(0, Math.floor((p / 100) * (k - 1))));
  return used[idx] || used[k - 1] || 1;
}

/** Automatic gain control with a running RMS window (in samples), in place. */
function applyAGC(work, nTraces, nSamples, windowSamples) {
  const half = Math.max(1, Math.floor(windowSamples / 2));
  const cum = new Float64Array(nSamples + 1);
  for (let i = 0; i < nTraces; i++) {
    const row = i * nSamples;
    cum[0] = 0;
    for (let j = 0; j < nSamples; j++) {
      const v = work[row + j];
      cum[j + 1] = cum[j] + v * v;
    }
    for (let j = 0; j < nSamples; j++) {
      const a = Math.max(0, j - half);
      const b = Math.min(nSamples, j + half + 1);
      const rms = Math.sqrt((cum[b] - cum[a]) / (b - a));
      work[row + j] = rms > 1e-20 ? work[row + j] / rms : 0;
    }
  }
}

/**
 * Prepare display amplitudes: AGC → normalization → scale so that the `clip` percentile maps to 1.
 * Gain is applied later at draw time so it can change without reprocessing.
 */
export function processData(seis, { normalize = "trace", agc = 0, clip = 99 } = {}) {
  const { data, nTraces, nSamples, dt } = seis;
  const work = new Float32Array(data);
  if (agc > 0) applyAGC(work, nTraces, nSamples, Math.round(agc / dt));

  if (normalize === "trace") {
    for (let i = 0; i < nTraces; i++) {
      const row = work.subarray(i * nSamples, (i + 1) * nSamples);
      const scale = percentileAbs(row, clip, 20000);
      if (scale > 0) for (let j = 0; j < nSamples; j++) row[j] /= scale;
    }
  } else if (normalize === "global") {
    const scale = percentileAbs(work, clip);
    if (scale > 0) for (let i = 0; i < work.length; i++) work[i] /= scale;
  } else {
    // "none": keep relative amplitudes, but still bring them into a displayable range
    const scale = percentileAbs(work, 100);
    if (scale > 0) for (let i = 0; i < work.length; i++) work[i] /= scale;
  }
  return work;
}

// ------------------------------------------------------------------ multi-resolution pyramid

/**
 * Decimated copies of the display data along time (factor 4 per level). Each bucket keeps the sample
 * with the largest magnitude, so peaks survive at any zoom level and drawing cost stays proportional to
 * the number of on-screen pixels instead of the number of samples.
 */
export function buildPyramid(disp, nTraces, nSamples) {
  const levels = [];
  let src = disp;
  let n = nSamples;
  let factor = 1;
  while (n > 256) {
    const m = Math.ceil(n / 4);
    const out = new Float32Array(nTraces * m);
    for (let tr = 0; tr < nTraces; tr++) {
      const sRow = tr * n;
      const oRow = tr * m;
      for (let j = 0; j < m; j++) {
        const a = sRow + j * 4;
        const b = Math.min(sRow + n, a + 4);
        let best = src[a];
        for (let k = a + 1; k < b; k++) if (Math.abs(src[k]) > Math.abs(best)) best = src[k];
        out[oRow + j] = best;
      }
    }
    factor *= 4;
    levels.push({ factor, nSamples: m, data: out });
    src = out;
    n = m;
  }
  return levels;
}

/** Pick the coarsest pyramid level that still has at least one sample per screen pixel. */
function resolveLevel(seis, disp, pyramid, samplesPerPx) {
  let level = { data: disp, nSamples: seis.nSamples, dt: seis.dt, t0: seis.t0 };
  for (const l of pyramid ?? []) {
    if (l.factor > samplesPerPx) break;
    level = {
      data: l.data,
      nSamples: l.nSamples,
      dt: seis.dt * l.factor,
      t0: seis.t0 + ((l.factor - 1) / 2) * seis.dt,
    };
  }
  return level;
}

// ------------------------------------------------------------------ snapping

/**
 * Snap a time on a trace to a nearby waveform feature.
 * mode: "peak" | "trough" | "zero" | "energy" | "none"
 */
export function snapTime(seis, trace, time, mode, windowMs) {
  if (!mode || mode === "none" || !seis) return time;
  const { data, nSamples, dt, t0 } = seis;
  if (trace < 0 || trace >= seis.nTraces) return time;
  const row = trace * nSamples;
  const center = (time - t0) / dt;
  const half = Math.max(1, Math.round(windowMs / dt));
  const a = Math.max(1, Math.floor(center - half));
  const b = Math.min(nSamples - 2, Math.ceil(center + half));
  if (b <= a) return time;
  const v = (j) => data[row + j];
  const toTime = (s) => t0 + s * dt;

  if (mode === "peak" || mode === "trough") {
    const sign = mode === "peak" ? 1 : -1;
    let best = -1;
    let bestScore = Number.NEGATIVE_INFINITY;
    for (let j = a; j <= b; j++) {
      const val = sign * v(j);
      // only local extrema of the right polarity; strong and close ones win
      if (val <= 0 || val < sign * v(j - 1) || val < sign * v(j + 1)) continue;
      const dist = (j - center) / half;
      const score = val * (1 - 0.6 * dist * dist);
      if (score > bestScore) {
        bestScore = score;
        best = j;
      }
    }
    if (best < 0) return time;
    // parabolic interpolation for sub-sample accuracy
    const y0 = v(best - 1);
    const y1 = v(best);
    const y2 = v(best + 1);
    const denom = y0 - 2 * y1 + y2;
    const shift = denom !== 0 ? (0.5 * (y0 - y2)) / denom : 0;
    return toTime(best + Math.max(-0.5, Math.min(0.5, shift)));
  }

  if (mode === "zero") {
    let best = null;
    for (let j = a; j < b; j++) {
      const y0 = v(j);
      const y1 = v(j + 1);
      if ((y0 <= 0 && y1 > 0) || (y0 >= 0 && y1 < 0)) {
        const s = j + (y0 === y1 ? 0 : y0 / (y0 - y1));
        if (best === null || Math.abs(s - center) < Math.abs(best - center)) best = s;
      }
    }
    return best === null ? time : toTime(best);
  }

  if (mode === "energy") {
    // onset detection: maximize energy ratio after/before each candidate sample
    const w = Math.max(2, Math.round(half / 2));
    let best = -1;
    let bestRatio = 0;
    for (let j = a; j <= b; j++) {
      let before = 1e-12;
      let after = 1e-12;
      for (let k = 1; k <= w; k++) {
        const p = j - k;
        const q = j + k - 1;
        if (p >= 0) before += v(p) * v(p);
        if (q < nSamples) after += v(q) * v(q);
      }
      const ratio = after / before;
      if (ratio > bestRatio) {
        bestRatio = ratio;
        best = j;
      }
    }
    return best < 0 ? time : toTime(best);
  }
  return time;
}

// ------------------------------------------------------------------ colormaps

function lerpStops(stops) {
  const lut = new Uint8ClampedArray(256 * 4);
  for (let i = 0; i < 256; i++) {
    const x = i / 255;
    let k = 0;
    while (k < stops.length - 2 && x > stops[k + 1][0]) k++;
    const [x0, c0] = stops[k];
    const [x1, c1] = stops[k + 1];
    const f = x1 === x0 ? 0 : (x - x0) / (x1 - x0);
    for (let c = 0; c < 3; c++) lut[i * 4 + c] = c0[c] + (c1[c] - c0[c]) * f;
    lut[i * 4 + 3] = 255;
  }
  return lut;
}

export const COLORMAPS = {
  // seismic convention: negative white, positive black
  gray: lerpStops([
    [0, [255, 255, 255]],
    [1, [0, 0, 0]],
  ]),
  seismic: lerpStops([
    [0, [0, 0, 77]],
    [0.25, [0, 0, 255]],
    [0.5, [255, 255, 255]],
    [0.75, [255, 0, 0]],
    [1, [128, 0, 0]],
  ]),
  redblue: lerpStops([
    [0, [33, 102, 172]],
    [0.5, [247, 247, 247]],
    [1, [178, 24, 43]],
  ]),
  viridis: lerpStops([
    [0, [68, 1, 84]],
    [0.25, [59, 82, 139]],
    [0.5, [33, 145, 140]],
    [0.75, [94, 201, 98]],
    [1, [253, 231, 37]],
  ]),
};

// ------------------------------------------------------------------ transforms

export function makeTransform(viewport, size, orientation) {
  const { t0, t1, s0, s1 } = viewport;
  const vertical = orientation !== "horizontal";
  const traceLen = vertical ? size.width : size.height;
  const timeLen = vertical ? size.height : size.width;
  const traceScale = traceLen / (t1 - t0); // px per trace
  const timeScale = timeLen / (s1 - s0); // px per ms
  return {
    vertical,
    traceScale,
    timeScale,
    traceLen,
    timeLen,
    traceToPx: (tr) => (tr - t0) * traceScale,
    timeToPx: (ms) => (ms - s0) * timeScale,
    pxToTrace: (p) => t0 + p / traceScale,
    pxToTime: (p) => s0 + p / timeScale,
    toScreen(tr, ms) {
      const a = (tr - t0) * traceScale;
      const b = (ms - s0) * timeScale;
      return vertical ? { x: a, y: b } : { x: b, y: a };
    },
    fromScreen(x, y) {
      const a = vertical ? x : y;
      const b = vertical ? y : x;
      return { trace: t0 + a / traceScale, time: s0 + b / timeScale };
    },
  };
}

// ------------------------------------------------------------------ drawing

/** Variable-density image of the visible window, rendered at device resolution. */
export function drawDensity(ctx, seis, disp0, viewport, size, orientation, gain, colormap, dpr, pyramid) {
  const W = Math.max(1, Math.round(size.width * dpr));
  const H = Math.max(1, Math.round(size.height * dpr));
  const img = ctx.createImageData(W, H);
  const out = img.data;
  const lut = COLORMAPS[colormap] ?? COLORMAPS.gray;
  const vertical = orientation !== "horizontal";
  const traceLen = vertical ? W : H;
  const timeLen = vertical ? H : W;
  const { t0, t1, s0, s1 } = viewport;
  const level = resolveLevel(seis, disp0, pyramid, (s1 - s0) / seis.dt / timeLen);
  const { nTraces } = seis;
  const { data: disp, nSamples, dt, t0: tStart } = level;

  // per-pixel lookup along the trace axis (nearest trace) and time axis (fractional sample)
  const traceIdx = new Int32Array(traceLen);
  for (let p = 0; p < traceLen; p++) {
    const tr = Math.round(t0 + ((p + 0.5) / traceLen) * (t1 - t0));
    traceIdx[p] = tr >= 0 && tr < nTraces ? tr : -1;
  }
  const sampleIdx = new Int32Array(timeLen);
  const sampleFrac = new Float32Array(timeLen);
  for (let p = 0; p < timeLen; p++) {
    const s = (s0 + ((p + 0.5) / timeLen) * (s1 - s0) - tStart) / dt;
    if (s < 0 || s > nSamples - 1) {
      sampleIdx[p] = -1;
    } else {
      sampleIdx[p] = Math.min(nSamples - 2, Math.floor(s));
      sampleFrac[p] = s - sampleIdx[p];
    }
  }
  const g = gain * 127.5;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const tr = vertical ? traceIdx[x] : traceIdx[y];
      const ti = vertical ? y : x;
      const si = sampleIdx[ti];
      const o = (y * W + x) * 4;
      if (tr < 0 || si < 0) {
        out[o] = 245;
        out[o + 1] = 245;
        out[o + 2] = 245;
        out[o + 3] = 255;
        continue;
      }
      const base = tr * nSamples + si;
      const f = sampleFrac[ti];
      const v = disp[base] * (1 - f) + disp[base + 1] * f;
      let c = (127.5 + v * g) | 0;
      c = c < 0 ? 0 : c > 255 ? 255 : c;
      const l = c * 4;
      out[o] = lut[l];
      out[o + 1] = lut[l + 1];
      out[o + 2] = lut[l + 2];
      out[o + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
}

/** Wiggle traces with optional variable-area fill of positive lobes. */
/**
 * Software wiggle rasterizer: writes stroke and positive-lobe fill straight into an RGBA buffer as pixel
 * spans. Canvas path rasterization of tens of thousands of anti-aliased segments costs hundreds of ms on
 * large records; spans cost a few ms and scale with the number of pixels touched.
 *
 * `img` is an ImageData covering the plot at `scale` device pixels per CSS pixel; `tf` is the CSS transform.
 */
export function rasterWiggles(
  img,
  seis,
  disp0,
  tf,
  viewport,
  gain,
  { fill = true, color = [26, 26, 26, 255], pyramid } = {},
  scale = 1,
) {
  const W = img.width;
  const H = img.height;
  const buf = new Uint32Array(img.data.buffer, img.data.byteOffset, W * H);
  const [cr, cg, cb, ca] = color;
  const px = ((ca & 255) << 24) | ((cb & 255) << 16) | ((cg & 255) << 8) | (cr & 255);
  const vertical = tf.vertical;
  const timeLen = vertical ? H : W;
  const traceLen = vertical ? W : H;
  const { s0, s1 } = viewport;
  const msPerPx = (s1 - s0) / timeLen;
  const level = resolveLevel(seis, disp0, pyramid, msPerPx / seis.dt);
  const { data: disp, nSamples, dt, t0: tStart } = level;
  const first = Math.max(0, Math.floor(viewport.t0));
  const last = Math.min(seis.nTraces - 1, Math.ceil(viewport.t1));
  const spacing = tf.traceScale * scale;
  const amp = spacing * gain * 0.5;
  const maxExc = spacing * 2.5;
  const half = Math.max(0, Math.round(scale) - 1) / 2; // stroke ~1 CSS px wide
  const lo = Math.floor(half);
  const hi = Math.ceil(half);
  const spp = msPerPx / dt; // samples per device pixel at this level

  // per-pixel sample windows are the same for every trace
  const ia = new Int32Array(timeLen);
  const ib = new Int32Array(timeLen);
  const fr = new Float32Array(timeLen);
  for (let p = 0; p < timeLen; p++) {
    const c = (s0 + (p + 0.5) * msPerPx - tStart) / dt;
    if (spp > 1) {
      ia[p] = Math.max(0, Math.floor(c - spp / 2));
      ib[p] = Math.min(nSamples - 1, Math.floor(c + spp / 2));
    } else {
      const j = Math.floor(c);
      ia[p] = j;
      ib[p] = j + 1;
      fr[p] = c - j;
    }
  }

  const ex = new Float32Array(timeLen);
  const valid = new Uint8Array(timeLen);
  const span = vertical
    ? (p, a, b) => {
        if (a < 0) a = 0;
        if (b >= W) b = W - 1;
        const row = p * W;
        for (let k = a; k <= b; k++) buf[row + k] = px;
      }
    : (p, a, b) => {
        if (a < 0) a = 0;
        if (b >= H) b = H - 1;
        for (let k = a; k <= b; k++) buf[k * W + p] = px;
      };

  for (let i = first; i <= last; i++) {
    const base = tf.traceToPx(i) * scale;
    if (base < -maxExc || base > traceLen + maxExc) continue;
    const row = i * nSamples;
    for (let p = 0; p < timeLen; p++) {
      let a = ia[p];
      const b = ib[p];
      let v;
      if (spp > 1) {
        if (b < a) {
          valid[p] = 0;
          continue;
        }
        v = disp[row + a];
        for (a++; a <= b; a++) {
          const d = disp[row + a];
          if (d > v ? d > -v : d < -v) v = d;
        }
      } else {
        if (a < 0 || b >= nSamples) {
          valid[p] = 0;
          continue;
        }
        v = disp[row + a] + (disp[row + b] - disp[row + a]) * fr[p];
      }
      let e = v * amp;
      e = e > maxExc ? maxExc : e < -maxExc ? -maxExc : e;
      ex[p] = vertical ? base + e : base - e;
      valid[p] = 1;
    }
    const b0 = Math.round(base);
    let prev = Number.NaN;
    for (let p = 0; p < timeLen; p++) {
      if (!valid[p]) {
        prev = Number.NaN;
        continue;
      }
      const cur = ex[p];
      if (fill) {
        const c = Math.round(cur);
        if (vertical ? c > b0 : c < b0) span(p, vertical ? b0 : c, vertical ? c : b0);
      }
      const from = Number.isNaN(prev) ? cur : (prev + cur) / 2;
      const next = p + 1 < timeLen && valid[p + 1] ? (cur + ex[p + 1]) / 2 : cur;
      const mn = Math.min(from, cur, next);
      const mx = Math.max(from, cur, next);
      span(p, Math.round(mn) - lo, Math.round(mx) + hi);
      prev = cur;
    }
  }
}

/** Parse "#rrggbb" or "rgba(r,g,b,a)" into [r, g, b, a255]. */
export function parseColor(c) {
  if (Array.isArray(c)) return c;
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(c);
  if (m) return [Number.parseInt(m[1], 16), Number.parseInt(m[2], 16), Number.parseInt(m[3], 16), 255];
  const r = /rgba?\(([^)]+)\)/.exec(c);
  if (r) {
    const [a, b, d, e = 1] = r[1].split(",").map(Number);
    return [a, b, d, Math.round(e * 255)];
  }
  return [0, 0, 0, 255];
}

/** "Nice" tick values for an axis. */
export function niceTicks(min, max, approxCount) {
  const span = max - min;
  if (!(span > 0)) return [];
  const raw = span / Math.max(1, approxCount);
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  const step = (norm < 1.5 ? 1 : norm < 3 ? 2 : norm < 7 ? 5 : 10) * mag;
  const ticks = [];
  for (let v = Math.ceil(min / step) * step; v <= max + 1e-9; v += step) ticks.push(Number(v.toFixed(10)));
  return ticks;
}

/** Label for an axis tick: as many decimals as the tick spacing needs, so neighbouring labels never repeat. */
export function formatTick(v, step) {
  const decimals = step > 0 ? Math.max(0, Math.min(6, -Math.floor(Math.log10(step) + 1e-9))) : 0;
  return v.toFixed(decimals);
}

export function formatNumber(v) {
  if (Math.abs(v) >= 1000 || Number.isInteger(v)) return String(Math.round(v));
  return v.toFixed(Math.abs(v) < 10 ? 2 : 1);
}
