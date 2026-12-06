/**
 * Loading seismic data for the <Seismic> tag.
 *
 * Supported sources (task value):
 *  - URL to the Label Studio SEG-Y endpoint (binary "SGYL" payload, see label_studio/segy/payload.py)
 *  - URL to a raw SEG-Y file (parsed in the browser; fine for small files)
 *  - URL to JSON or inline JSON object: { traces: number[][], dt_ms?: number, t0_ms?: number, headers?: {...} }
 *
 * All sources are normalized to a SeismicData object:
 *  { data: Float32Array (trace-major, nTraces * nSamples), nTraces, nSamples, dt, t0, headers, traceStart, totalTraces }
 */

const textDecoder = new TextDecoder("utf-8");

export class SeismicDataError extends Error {}

export async function loadSeismicData(value, { signal } = {}) {
  if (value && typeof value === "object") return fromJSON(value);
  if (typeof value !== "string" || !value.trim()) throw new SeismicDataError("No seismic data provided");

  const trimmed = value.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) return fromJSON(JSON.parse(trimmed));

  const response = await fetch(trimmed, { signal, credentials: "include" });
  if (!response.ok) {
    let detail = "";
    try {
      detail = (await response.json())?.detail ?? "";
    } catch (_e) {
      // not JSON
    }
    throw new SeismicDataError(`Failed to load seismic data (${response.status}) ${detail}`.trim());
  }
  return parseBuffer(await response.arrayBuffer());
}

export function parseBuffer(buffer) {
  const bytes = new Uint8Array(buffer);
  if (bytes.length >= 12 && bytes[0] === 0x53 && bytes[1] === 0x47 && bytes[2] === 0x59 && bytes[3] === 0x4c) {
    return parseSGYL(buffer);
  }
  // JSON payload served from a URL
  let i = 0;
  while (
    i < bytes.length &&
    i < 64 &&
    (bytes[i] === 0x20 || bytes[i] === 0x0a || bytes[i] === 0x0d || bytes[i] === 0x09)
  )
    i++;
  if (bytes[i] === 0x7b || bytes[i] === 0x5b) {
    return fromJSON(JSON.parse(textDecoder.decode(bytes)));
  }
  return parseSegy(buffer);
}

function parseSGYL(buffer) {
  const view = new DataView(buffer);
  const metaLength = view.getUint32(8, true);
  const meta = JSON.parse(textDecoder.decode(new Uint8Array(buffer, 12, metaLength)));
  const offset = 12 + metaLength;
  const count = meta.n_traces * meta.n_samples;
  // offset is 4-byte aligned by the server
  const data = new Float32Array(buffer, offset, count);
  return finalize({
    data,
    nTraces: meta.n_traces,
    nSamples: meta.n_samples,
    dt: meta.dt_ms,
    t0: meta.t0_ms ?? 0,
    headers: meta.headers ?? {},
    traceStart: meta.trace_start ?? 0,
    totalTraces: meta.total_traces ?? meta.n_traces,
    // records stitched from a directory of files: wall-clock start (as UTC ms) and file boundaries
    startTime: parseStartTime(meta.start_time),
    fileBoundaries: Array.isArray(meta.file_boundaries) ? meta.file_boundaries : [],
  });
}

/** ISO time without zone -> ms, treated as UTC so that formatting with getUTC* shows it unchanged. */
function parseStartTime(iso) {
  if (!iso) return null;
  const ms = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(iso) ? iso : `${iso}Z`);
  return Number.isNaN(ms) ? null : ms;
}

export function fromJSON(obj) {
  const traces = Array.isArray(obj) ? obj : (obj.traces ?? obj.data);
  if (!Array.isArray(traces) || !traces.length || !Array.isArray(traces[0])) {
    throw new SeismicDataError("JSON seismic data must contain `traces`: an array of arrays of numbers");
  }
  const nTraces = traces.length;
  const nSamples = Math.max(...traces.map((t) => t.length));
  const data = new Float32Array(nTraces * nSamples);
  traces.forEach((trace, i) => {
    for (let j = 0; j < trace.length; j++) data[i * nSamples + j] = Number(trace[j]) || 0;
  });
  return finalize({
    data,
    nTraces,
    nSamples,
    dt: Number(obj.dt_ms ?? obj.dt ?? 1) || 1,
    t0: Number(obj.t0_ms ?? obj.t0 ?? 0) || 0,
    headers: obj.headers ?? {},
    traceStart: obj.trace_start ?? 0,
    totalTraces: obj.total_traces ?? nTraces,
  });
}

function finalize(d) {
  if (!d.headers.trace_index) {
    d.headers.trace_index = Array.from({ length: d.nTraces }, (_, i) => d.traceStart + i);
  }
  return d;
}

// ------------------------------------------------------------------ raw SEG-Y
const BYTES_PER_SAMPLE = { 1: 4, 2: 4, 3: 2, 5: 4, 6: 8, 8: 1, 10: 4, 11: 2, 16: 1 };

function ibmToFloat(word) {
  if (!(word & 0x7fffffff)) return 0;
  const sign = word >>> 31 ? -1 : 1;
  const exponent = ((word >>> 24) & 0x7f) - 64;
  const mantissa = (word & 0x00ffffff) / 0x1000000;
  return sign * mantissa * 16 ** exponent;
}

export function parseSegy(buffer) {
  const view = new DataView(buffer);
  if (buffer.byteLength < 3600 + 240) throw new SeismicDataError("File too small to be SEG-Y");

  const plausible = (le) => {
    const fmt = view.getInt16(3224, le);
    const ns = view.getUint16(3220, le);
    return (BYTES_PER_SAMPLE[fmt] ? 2 : 0) + (ns > 0 && ns < 65535 ? 1 : 0);
  };
  const le = plausible(true) > plausible(false);
  const fmt = view.getInt16(3224, le);
  if (!BYTES_PER_SAMPLE[fmt]) throw new SeismicDataError(`Unsupported SEG-Y sample format ${fmt}`);
  const bps = BYTES_PER_SAMPLE[fmt];
  const nExt = Math.max(0, view.getInt16(3504, le));
  const dataStart = 3600 + nExt * 3200;
  let nSamples = view.getUint16(3220, le) || view.getUint16(dataStart + 114, le);
  const dtUs = view.getUint16(3216, le) || view.getUint16(dataStart + 116, le) || 1000;
  if (!nSamples) throw new SeismicDataError("Cannot determine number of samples per trace");

  // walk traces (supports variable trace length)
  const offsets = [];
  const lengths = [];
  let pos = dataStart;
  while (pos + 240 <= buffer.byteLength) {
    const ns = view.getUint16(pos + 114, le) || nSamples;
    const end = pos + 240 + ns * bps;
    if (end > buffer.byteLength) break;
    offsets.push(pos);
    lengths.push(ns);
    pos = end;
  }
  const nTraces = offsets.length;
  if (!nTraces) throw new SeismicDataError("SEG-Y file contains no traces");
  nSamples = Math.max(...lengths);

  const data = new Float32Array(nTraces * nSamples);
  const headers = { field_record: [], trace_number: [], cdp: [], offset: [], inline: [], crossline: [] };
  for (let i = 0; i < nTraces; i++) {
    const h = offsets[i];
    headers.field_record.push(view.getInt32(h + 8, le));
    headers.trace_number.push(view.getInt32(h + 12, le));
    headers.cdp.push(view.getInt32(h + 20, le));
    headers.offset.push(view.getInt32(h + 36, le));
    headers.inline.push(view.getInt32(h + 188, le));
    headers.crossline.push(view.getInt32(h + 192, le));
    const base = h + 240;
    const row = i * nSamples;
    for (let j = 0; j < lengths[i]; j++) {
      const p = base + j * bps;
      let v;
      switch (fmt) {
        case 1:
          v = ibmToFloat(view.getUint32(p, le));
          break;
        case 2:
          v = view.getInt32(p, le);
          break;
        case 3:
          v = view.getInt16(p, le);
          break;
        case 5:
          v = view.getFloat32(p, le);
          break;
        case 6:
          v = view.getFloat64(p, le);
          break;
        case 8:
          v = view.getInt8(p);
          break;
        case 10:
          v = view.getUint32(p, le);
          break;
        case 11:
          v = view.getUint16(p, le);
          break;
        default:
          v = view.getUint8(p);
      }
      data[row + j] = Number.isFinite(v) ? v : 0;
    }
  }
  return finalize({
    data,
    nTraces,
    nSamples,
    dt: dtUs / 1000,
    t0: view.getInt16(dataStart + 108, le) || 0,
    headers,
    traceStart: 0,
    totalTraces: nTraces,
  });
}
