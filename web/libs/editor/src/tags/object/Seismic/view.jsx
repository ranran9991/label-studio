import { Button } from "@humansignal/ui";
import { observer } from "mobx-react";
import { isAlive } from "mobx-state-tree";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { FILTER_TYPES, describeFilter, formatHz, isFilterActive } from "./filters";
import { drawDensity, formatNumber, formatTick, makeTransform, niceTicks, parseColor, rasterWiggles } from "./render";
import { MAX_PLOT_HEIGHT, MIN_PLOT_HEIGHT } from "./model";
import styles from "./Seismic.module.css";

const HISTORY_KEY = "seismic-edit";
const DRAG_THRESHOLD = 3;
const HIT_TOLERANCE = 6;
// snapping always searches at least this many screen pixels around the cursor
const snapPx = 8;
// toolbar / keyboard stretch step, and pixels of axis drag per e-fold of stretch
const STRETCH_STEP = 1.25;
const AXIS_DRAG_PX = 160;

const HEADER_TITLES = {
  trace_index: "Trace",
  field_record: "FFID",
  trace_number: "Channel",
  cdp: "CDP",
  offset: "Offset",
  inline: "Inline",
  crossline: "Crossline",
};

function marginsFor(orientation) {
  return orientation === "horizontal"
    ? { left: 64, right: 10, top: 10, bottom: 30 }
    : { left: 58, right: 10, top: 34, bottom: 8 };
}

function effectiveDisplay(item, tf) {
  const mode = item.viewDisplay;
  if (mode !== "auto") return mode;
  return tf.traceScale >= 7 ? "wiggle" : "density";
}

// --------------------------------------------------------------------- canvas drawing

/** Dashed lines where the files of a stitched record meet, labeled with the file that starts there. */
function drawFileBoundaries(ctx, seis, tf, plot) {
  const bounds = seis.fileBoundaries;
  if (!bounds || bounds.length < 2) return;
  ctx.save();
  ctx.strokeStyle = "rgba(22,119,255,0.85)";
  ctx.lineWidth = 1.5;
  ctx.setLineDash([6, 4]);
  ctx.font = "600 11px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
  const limit = tf.vertical ? plot.height : plot.width;
  let lastLabel = Number.NEGATIVE_INFINITY;
  for (let i = 1; i < bounds.length; i++) {
    const p = Math.round(tf.timeToPx(bounds[i].time_ms)) + 0.5;
    if (p < 0 || p > limit) continue;
    ctx.beginPath();
    if (tf.vertical) {
      ctx.moveTo(0, p);
      ctx.lineTo(plot.width, p);
    } else {
      ctx.moveTo(p, 0);
      ctx.lineTo(p, plot.height);
    }
    ctx.stroke();
    const label = bounds[i].name;
    const w = ctx.measureText(label).width;
    if (p - lastLabel < w + 12) continue;
    lastLabel = p;
    ctx.save();
    ctx.setLineDash([]);
    ctx.fillStyle = "rgba(255,255,255,0.85)";
    const x = tf.vertical ? 4 : p + 4;
    const y = tf.vertical ? p + 3 : 4;
    ctx.fillRect(x - 2, y - 1, w + 4, 15);
    ctx.fillStyle = "rgba(22,90,200,1)";
    ctx.textBaseline = "top";
    ctx.textAlign = "left";
    ctx.fillText(label, x, y + 1);
    ctx.restore();
  }
  ctx.restore();
}

/** Rasterize wiggles into an offscreen device-resolution canvas and composite it over the plot. */
function drawWiggleLayer(ctx, item, tf, plot, dpr, { fill, color }) {
  const w = Math.max(1, Math.round(plot.width * dpr));
  const h = Math.max(1, Math.round(plot.height * dpr));
  const st = drawWiggleLayer._st || (drawWiggleLayer._st = { canvas: document.createElement("canvas"), img: null });
  if (st.canvas.width !== w || st.canvas.height !== h) {
    st.canvas.width = w;
    st.canvas.height = h;
  }
  if (!st.img || st.img.width !== w || st.img.height !== h) st.img = new ImageData(w, h);
  else st.img.data.fill(0);
  rasterWiggles(
    st.img,
    item.seis,
    item.disp,
    tf,
    item.viewport,
    item.viewGain,
    { fill, color: parseColor(color), pyramid: item.dispPyramid },
    w / plot.width,
  );
  st.canvas.getContext("2d").putImageData(st.img, 0, 0);
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(st.canvas, 0, 0, plot.width, plot.height);
  ctx.imageSmoothingEnabled = true;
}

function drawAll(canvas, item, size, margins) {
  const seis = item.seis;
  const ctx = canvas.getContext("2d");
  const dpr = window.devicePixelRatio || 1;
  const W = size.width;
  const H = size.height;
  if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    canvas.style.width = `${W}px`;
    canvas.style.height = `${H}px`;
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  if (!seis || !item.disp) return;

  const plot = { width: W - margins.left - margins.right, height: H - margins.top - margins.bottom };
  if (plot.width < 10 || plot.height < 10) return;
  const vp = item.viewport;
  const orientation = item.orientation;
  const tf = makeTransform(vp, plot, orientation);
  const display = effectiveDisplay(item, tf);

  // ---- data
  ctx.save();
  ctx.translate(margins.left, margins.top);
  ctx.beginPath();
  ctx.rect(0, 0, plot.width, plot.height);
  ctx.clip();
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, plot.width, plot.height);

  if (display === "density" || display === "both") {
    // render at CSS resolution into an offscreen canvas, then scale (cheap and smooth while panning)
    const off = drawAll._off || (drawAll._off = document.createElement("canvas"));
    const w = Math.max(1, Math.round(plot.width));
    const h = Math.max(1, Math.round(plot.height));
    if (off.width !== w || off.height !== h) {
      off.width = w;
      off.height = h;
    }
    drawDensity(
      off.getContext("2d"),
      seis,
      item.disp,
      vp,
      plot,
      orientation,
      item.viewGain,
      item.viewColormap,
      1,
      item.dispPyramid,
    );
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(off, 0, 0, plot.width, plot.height);
  }

  // time grid lines (behind wiggles)
  const timeTicks = niceTicks(vp.s0, vp.s1, Math.max(2, Math.floor(tf.timeLen / 70)));
  if (display === "wiggle") {
    ctx.strokeStyle = "rgba(0,0,0,0.07)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (const t of timeTicks) {
      const p = Math.round(tf.timeToPx(t)) + 0.5;
      if (tf.vertical) {
        ctx.moveTo(0, p);
        ctx.lineTo(plot.width, p);
      } else {
        ctx.moveTo(p, 0);
        ctx.lineTo(p, plot.height);
      }
    }
    ctx.stroke();
  }

  if (display === "wiggle") {
    drawWiggleLayer(ctx, item, tf, plot, dpr, { fill: true, color: "#1a1a1a" });
  } else if (display === "both" && tf.traceScale >= 3) {
    drawWiggleLayer(ctx, item, tf, plot, dpr, {
      fill: false,
      color: item.viewColormap === "gray" ? "rgba(220,30,30,0.8)" : "rgba(0,0,0,0.75)",
    });
  }
  drawFileBoundaries(ctx, seis, tf, plot);
  ctx.restore();

  // ---- axes
  const textColor = getComputedStyle(canvas).color || "#555";
  ctx.save();
  ctx.font = "11px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
  ctx.fillStyle = textColor;
  ctx.strokeStyle = "rgba(128,128,128,0.8)";
  ctx.lineWidth = 1;
  ctx.strokeRect(margins.left - 0.5, margins.top - 0.5, plot.width + 1, plot.height + 1);

  // time axis
  const seconds = item.timeunit === "s";
  const timeStep = timeTicks.length > 1 ? timeTicks[1] - timeTicks[0] : 1;
  for (const t of timeTicks) {
    const p = tf.timeToPx(t);
    const label = seconds ? formatTick(t / 1000, timeStep / 1000) : formatTick(t, timeStep);
    ctx.beginPath();
    if (tf.vertical) {
      const y = Math.round(margins.top + p) + 0.5;
      ctx.moveTo(margins.left - 5, y);
      ctx.lineTo(margins.left, y);
      ctx.stroke();
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      ctx.fillText(label, margins.left - 7, y);
    } else {
      const x = Math.round(margins.left + p) + 0.5;
      const y = margins.top + plot.height;
      ctx.moveTo(x, y);
      ctx.lineTo(x, y + 5);
      ctx.stroke();
      // keep clear of the unit label at the right end of the axis
      if (x + ctx.measureText(label).width / 2 > W - margins.right - ctx.measureText(seconds ? "s" : "ms").width - 6)
        continue;
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      ctx.fillText(label, x, y + 7);
    }
  }
  ctx.globalAlpha = 0.7;
  if (tf.vertical) {
    ctx.save();
    ctx.translate(11, margins.top + plot.height / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(seconds ? "Time (s)" : "Time (ms)", 0, 0);
    ctx.restore();
  } else {
    ctx.textAlign = "right";
    ctx.textBaseline = "top";
    ctx.fillText(seconds ? "s" : "ms", W - margins.right, margins.top + plot.height + 7);
  }

  // trace axis: header values at evenly spaced traces
  const key = item.effectiveHeaderKey;
  const labelSpace = tf.vertical ? 46 : 18;
  const rawStep = Math.max(1, labelSpace / tf.traceScale);
  const mag = 10 ** Math.floor(Math.log10(rawStep));
  const traceStep = [1, 2, 5, 10].map((m) => m * mag).find((s) => s >= rawStep) ?? 10 * mag;
  const first = Math.max(0, Math.ceil(vp.t0 / traceStep) * traceStep);
  const last = Math.min(seis.nTraces - 1, Math.floor(vp.t1));
  ctx.globalAlpha = 1;
  for (let tr = first; tr <= last; tr += traceStep) {
    const p = tf.traceToPx(tr);
    const value = item.headerValue(tr);
    const label = value === undefined ? String(tr) : formatNumber(value);
    ctx.beginPath();
    if (tf.vertical) {
      const x = Math.round(margins.left + p) + 0.5;
      ctx.moveTo(x, margins.top - 5);
      ctx.lineTo(x, margins.top);
      ctx.stroke();
      ctx.textAlign = "center";
      ctx.textBaseline = "bottom";
      ctx.fillText(label, x, margins.top - 7);
    } else {
      const y = Math.round(margins.top + p) + 0.5;
      ctx.moveTo(margins.left - 5, y);
      ctx.lineTo(margins.left, y);
      ctx.stroke();
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      ctx.fillText(label, margins.left - 7, y);
    }
  }
  ctx.globalAlpha = 0.7;
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  ctx.fillText(HEADER_TITLES[key] ?? key, 4, 4);
  ctx.restore();
}

// --------------------------------------------------------------------- hit testing

function distToSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const len = dx * dx + dy * dy;
  const t = len ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len)) : 0;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function hitTest(item, tf, x, y) {
  const regions = item.regs.filter((r) => !r.hidden);
  // selected regions first, then most recent first
  regions.sort((a, b) => (b.inSelection ? 1 : 0) - (a.inSelection ? 1 : 0));
  const ordered = [...regions.filter((r) => r.inSelection), ...regions.filter((r) => !r.inSelection).reverse()];
  const tol = HIT_TOLERANCE;

  for (const r of ordered) {
    if (r.kind === "pick" && r.trace !== null) {
      const p = tf.toScreen(r.trace, r.time);
      const halfW = Math.max(tol, Math.min(14, tf.traceScale * 0.45));
      const dTrace = tf.vertical ? Math.abs(x - p.x) : Math.abs(y - p.y);
      const dTime = tf.vertical ? Math.abs(y - p.y) : Math.abs(x - p.x);
      if (dTrace <= halfW && dTime <= tol) return { region: r, part: "pick" };
    } else if (r.kind === "horizon") {
      const picks = r.sortedPicks;
      for (const pk of picks) {
        const p = tf.toScreen(pk.trace, pk.time);
        if (Math.hypot(x - p.x, y - p.y) <= tol) return { region: r, part: "point", trace: pk.trace };
      }
      for (let i = 1; i < picks.length; i++) {
        if (picks[i].trace - picks[i - 1].trace > 1) continue;
        const a = tf.toScreen(picks[i - 1].trace, picks[i - 1].time);
        const b = tf.toScreen(picks[i].trace, picks[i].time);
        if (distToSegment(x, y, a.x, a.y, b.x, b.y) <= tol - 1) return { region: r, part: "line" };
      }
    } else if (r.kind === "box" && r.trace_start !== null) {
      const b = r.dataBounds;
      const p0 = tf.toScreen(b.t0, b.s0);
      const p1 = tf.toScreen(b.t1, b.s1);
      const x0 = Math.min(p0.x, p1.x);
      const x1 = Math.max(p0.x, p1.x);
      const y0 = Math.min(p0.y, p1.y);
      const y1 = Math.max(p0.y, p1.y);
      if (x < x0 - tol || x > x1 + tol || y < y0 - tol || y > y1 + tol) continue;
      const nearX0 = Math.abs(x - x0) <= tol;
      const nearX1 = Math.abs(x - x1) <= tol;
      const nearY0 = Math.abs(y - y0) <= tol;
      const nearY1 = Math.abs(y - y1) <= tol;
      // map screen edges to data edges (trace start/end, time start/end)
      let traceEdge = null;
      let timeEdge = null;
      if (tf.vertical) {
        traceEdge = nearX0 ? "start" : nearX1 ? "end" : null;
        timeEdge = nearY0 ? "start" : nearY1 ? "end" : null;
      } else {
        traceEdge = nearY0 ? "start" : nearY1 ? "end" : null;
        timeEdge = nearX0 ? "start" : nearX1 ? "end" : null;
      }
      const inside = x >= x0 && x <= x1 && y >= y0 && y <= y1;
      if (traceEdge || timeEdge) return { region: r, part: "edge", traceEdge, timeEdge };
      if (inside) return { region: r, part: "move" };
    }
  }
  return null;
}

function cursorForHit(hit, tf, tool, item) {
  if (!hit) {
    if (tool === "pan" || !item.hasActiveLabel || item.readonly) return "grab";
    return "crosshair";
  }
  if (item.readonly || hit.region.isReadOnly?.()) return "pointer";
  if (hit.part === "edge") {
    const { traceEdge, timeEdge } = hit;
    if (traceEdge && timeEdge) {
      const sameDir = (traceEdge === "start") === (timeEdge === "start");
      return sameDir ? "nwse-resize" : "nesw-resize";
    }
    const alongX = tf.vertical ? !!traceEdge : !!timeEdge;
    return alongX ? "ew-resize" : "ns-resize";
  }
  if (hit.part === "move" || hit.part === "line") return "move";
  return tf.vertical ? "ns-resize" : "ew-resize";
}

// --------------------------------------------------------------------- regions overlay

const RegionShape = observer(({ region, tf, showLabels }) => {
  if (region.hidden) return null;
  const color = region.getOneColor?.() || "#ff4d4f";
  const selected = region.inSelection || region.selected;
  const highlighted = region.highlighted;
  const width = selected ? 3 : highlighted ? 2.5 : 2;
  const label = region.labelName;

  if (region.kind === "pick" && region.trace !== null) {
    const p = tf.toScreen(region.trace, region.time);
    const half = Math.max(7, Math.min(16, tf.traceScale * 0.45));
    const [x1, y1, x2, y2] = tf.vertical ? [p.x - half, p.y, p.x + half, p.y] : [p.x, p.y - half, p.x, p.y + half];
    return (
      <g>
        <line x1={x1} y1={y1} x2={x2} y2={y2} stroke="#fff" strokeWidth={width + 2.5} strokeLinecap="round" />
        <line x1={x1} y1={y1} x2={x2} y2={y2} stroke={color} strokeWidth={width} strokeLinecap="round" />
        {selected && <circle cx={p.x} cy={p.y} r={3.5} fill="#fff" stroke={color} strokeWidth={1.5} />}
        {showLabels && label && (selected || highlighted || tf.traceScale >= 18) && (
          <text
            className={styles.regionLabel}
            x={tf.vertical ? x2 + 3 : p.x + 4}
            y={Math.max(12, tf.vertical ? p.y - 3 : y1 - 3)}
            fill={color}
          >
            {label}
          </text>
        )}
      </g>
    );
  }

  if (region.kind === "horizon" && region.picks.length) {
    const picks = region.sortedPicks;
    const runs = [];
    let run = [];
    for (let i = 0; i < picks.length; i++) {
      if (i > 0 && picks[i].trace - picks[i - 1].trace > 1) {
        runs.push(run);
        run = [];
      }
      const p = tf.toScreen(picks[i].trace, picks[i].time);
      run.push(`${p.x.toFixed(1)},${p.y.toFixed(1)}`);
    }
    runs.push(run);
    const showDots = tf.traceScale >= 6 || picks.length === 1;
    const start = tf.toScreen(picks[0].trace, picks[0].time);
    return (
      <g>
        {runs.map((pts, i) => (
          <g key={i}>
            <polyline
              points={pts.join(" ")}
              fill="none"
              stroke="#fff"
              strokeWidth={width + 2.5}
              strokeLinejoin="round"
            />
            <polyline points={pts.join(" ")} fill="none" stroke={color} strokeWidth={width} strokeLinejoin="round" />
          </g>
        ))}
        {showDots &&
          picks.map((pk) => {
            const p = tf.toScreen(pk.trace, pk.time);
            return (
              <circle
                key={pk.trace}
                cx={p.x}
                cy={p.y}
                r={selected ? 3 : 2.2}
                fill={selected ? "#fff" : color}
                stroke={color}
                strokeWidth={1.2}
              />
            );
          })}
        {showLabels && label && (
          <text className={styles.regionLabel} x={Math.max(2, start.x + 4)} y={Math.max(12, start.y - 6)} fill={color}>
            {label}
          </text>
        )}
      </g>
    );
  }

  if (region.kind === "box" && region.trace_start !== null) {
    const b = region.dataBounds;
    const p0 = tf.toScreen(b.t0, b.s0);
    const p1 = tf.toScreen(b.t1, b.s1);
    const x = Math.min(p0.x, p1.x);
    const y = Math.min(p0.y, p1.y);
    const w = Math.abs(p1.x - p0.x);
    const h = Math.abs(p1.y - p0.y);
    return (
      <g>
        <rect
          x={x}
          y={y}
          width={w}
          height={h}
          fill={color}
          fillOpacity={selected ? 0.22 : 0.12}
          stroke={color}
          strokeWidth={selected ? 2.5 : 1.5}
          strokeDasharray={highlighted && !selected ? "5 3" : undefined}
        />
        {selected &&
          [
            [x, y],
            [x + w, y],
            [x, y + h],
            [x + w, y + h],
          ].map(([hx, hy], i) => (
            <rect key={i} x={hx - 3.5} y={hy - 3.5} width={7} height={7} fill="#fff" stroke={color} strokeWidth={1.5} />
          ))}
        {showLabels && label && (
          <text className={styles.regionLabel} x={Math.max(2, x + 4)} y={Math.max(12, y + 13)} fill={color}>
            {label}
          </text>
        )}
      </g>
    );
  }
  return null;
});

const RegionsOverlay = observer(({ item, tf, plot, margins }) => {
  return (
    <svg
      className={styles.overlay}
      style={{ left: margins.left, top: margins.top, width: plot.width, height: plot.height }}
      width={plot.width}
      height={plot.height}
    >
      <defs>
        <clipPath id={`seis-clip-${item.name}`}>
          <rect x={0} y={0} width={plot.width} height={plot.height} />
        </clipPath>
      </defs>
      <g clipPath={`url(#seis-clip-${item.name})`}>
        {item.regs.map((r) => (
          <RegionShape key={r.id} region={r} tf={tf} showLabels={item.showlabels} />
        ))}
        <Crosshair item={item} tf={tf} plot={plot} />
      </g>
    </svg>
  );
});

const Crosshair = observer(({ item, tf, plot }) => {
  const c = item.cursor;
  if (!c) return null;
  const p = tf.toScreen(c.trace, c.time);
  const trPx = tf.traceToPx(Math.round(c.trace));
  return (
    <g pointerEvents="none">
      {tf.vertical ? (
        <>
          <line x1={0} x2={plot.width} y1={p.y} y2={p.y} stroke="rgba(22,119,255,0.55)" strokeDasharray="4 3" />
          <line x1={trPx} x2={trPx} y1={0} y2={plot.height} stroke="rgba(22,119,255,0.25)" />
        </>
      ) : (
        <>
          <line y1={0} y2={plot.height} x1={p.x} x2={p.x} stroke="rgba(22,119,255,0.55)" strokeDasharray="4 3" />
          <line y1={trPx} y2={trPx} x1={0} x2={plot.width} stroke="rgba(22,119,255,0.25)" />
        </>
      )}
    </g>
  );
});

// --------------------------------------------------------------------- toolbar & status

const TOOLS = [
  { id: "pick", label: "Pick", title: "Pick: click a trace to place an arrival" },
  { id: "horizon", label: "Horizon", title: "Horizon: drag across traces (Alt+drag erases picks)" },
  { id: "box", label: "Box", title: "Box: drag a trace range × time window" },
  { id: "pan", label: "Pan", title: "Pan: drag to move the view (or hold Space)" },
];

const Select = ({ value, onChange, options, title }) => (
  <select className={styles.select} value={value} title={title} onChange={(e) => onChange(e.target.value)}>
    {options.map(([v, l]) => (
      <option key={v} value={v}>
        {l}
      </option>
    ))}
  </select>
);

/** Number input that commits on Enter / blur, or after a pause in typing. */
const HzInput = ({ label, value, onCommit, disabled, max }) => {
  const [text, setText] = useState(String(value));
  const timer = useRef(null);
  useEffect(() => setText(String(value)), [value]);
  useEffect(() => () => clearTimeout(timer.current), []);
  const commit = (t) => {
    clearTimeout(timer.current);
    const v = Number.parseFloat(t);
    if (Number.isFinite(v) && v !== value) onCommit(v);
  };
  return (
    <label className={styles.field}>
      <span>{label}</span>
      <input
        type="number"
        className={styles.number}
        min="0"
        max={max}
        step="any"
        value={text}
        disabled={disabled}
        onChange={(e) => {
          setText(e.target.value);
          clearTimeout(timer.current);
          const t = e.target.value;
          timer.current = setTimeout(() => commit(t), 600);
        }}
        onBlur={(e) => commit(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit(e.currentTarget.value);
        }}
      />
      <span className={styles.unit}>Hz</span>
    </label>
  );
};

const FilterPanel = observer(({ item }) => {
  const f = item.viewFilter;
  const nyquist = item.seis ? 500 / item.seis.dt : null;
  const usesLow = f.type === "highpass" || f.type === "bandpass";
  const usesHigh = f.type === "lowpass" || f.type === "bandpass";
  const { filter: applied, skipped } = item.appliedFilter;
  const active = isFilterActive(applied);
  let status;
  if (item.filterError && active) status = <span className={styles.filterError}>{item.filterError}</span>;
  else if (item.filtering) status = `Filtering… ${Math.round(item.filterProgress * 100)}%`;
  else if (active) status = `Applied to all ${item.seis?.nTraces ?? ""} traces: ${describeFilter(applied)}`;
  else status = "No filter: raw traces";
  if (skipped)
    status = (
      <>
        {status} · {skipped}
      </>
    );
  return (
    <div className={styles.filterPanel} id={`seismic-filters-${item.name}`} data-testid="seismic-filter-panel">
      <label className={styles.field}>
        <span>Detrend</span>
        <Select
          title="Remove the mean or a linear trend from each trace before filtering"
          value={f.detrend}
          onChange={(v) => item.setFilter({ detrend: v })}
          options={[
            ["none", "None"],
            ["demean", "Demean"],
            ["linear", "Linear"],
          ]}
        />
      </label>
      <label className={styles.field}>
        <span>Filter</span>
        <Select
          title="Butterworth filter type"
          value={f.type}
          onChange={(v) => item.setFilter({ type: v })}
          options={FILTER_TYPES}
        />
      </label>
      <HzInput
        label="Low cut"
        value={f.low}
        max={nyquist ?? undefined}
        disabled={!usesLow}
        onCommit={(v) => item.setFilter({ low: v })}
      />
      <HzInput
        label="High cut"
        value={f.high}
        max={nyquist ?? undefined}
        disabled={!usesHigh}
        onCommit={(v) => item.setFilter({ high: v })}
      />
      <label className={styles.field}>
        <span>Order</span>
        <Select
          title="Butterworth order (zero-phase filtering doubles the effective order)"
          value={String(f.order)}
          onChange={(v) => item.setFilter({ order: Number(v) })}
          options={[1, 2, 3, 4, 6, 8].map((o) => [String(o), String(o)])}
        />
      </label>
      <label className={styles.check} title="Filter forward and backward so arrivals are not shifted in time">
        <input
          type="checkbox"
          checked={f.zeroPhase}
          disabled={f.type === "none" && !f.notch}
          onChange={(e) => item.setFilter({ zeroPhase: e.target.checked })}
        />
        Zero-phase
      </label>
      <label className={styles.field}>
        <span>Notch</span>
        <Select
          title="Remove power-line noise"
          value={String(f.notch)}
          onChange={(v) => item.setFilter({ notch: Number(v) })}
          options={[
            ["0", "Off"],
            ["50", "50 Hz"],
            ["60", "60 Hz"],
          ]}
        />
      </label>
      <label className={styles.check}>
        <input
          type="checkbox"
          checked={f.harmonics}
          disabled={!f.notch}
          onChange={(e) => item.setFilter({ harmonics: e.target.checked })}
        />
        Harmonics
      </label>
      <Button
        size="smaller"
        look="outlined"
        variant="neutral"
        title="Back to the project's default filter"
        onClick={() => item.resetFilter()}
      >
        Reset
      </Button>
      <span className={styles.filterStatus} aria-live="polite">
        {status}
        {nyquist && !item.filterError ? ` · Nyquist ${formatHz(nyquist)} Hz` : ""}
      </span>
    </div>
  );
});

const Toolbar = observer(({ item }) => {
  const forced = item.activeControl?.tool && item.activeControl.tool !== "any" ? item.activeControl.tool : null;
  const tool = item.activeTool;
  return (
    <div className={styles.toolbar}>
      <div className={styles.group}>
        {TOOLS.map((t) => (
          <Button
            key={t.id}
            size="smaller"
            look={tool === t.id ? "filled" : "outlined"}
            variant={tool === t.id ? "primary" : "neutral"}
            aria-pressed={tool === t.id}
            title={forced && forced !== t.id ? `${t.title} — the selected label uses the ${forced} tool` : t.title}
            disabled={!!forced && forced !== t.id}
            onClick={() => item.setView("tool", t.id)}
          >
            {t.label}
          </Button>
        ))}
      </div>
      <div className={styles.group}>
        <span className={styles.groupLabel}>Gain</span>
        <Button
          size="smaller"
          look="outlined"
          variant="neutral"
          title="Decrease gain (−)"
          aria-label="Decrease gain (−)"
          onClick={() => item.scaleGain(1 / 1.25)}
        >
          −
        </Button>
        <span className={styles.gainValue}>{item.viewGain.toFixed(item.viewGain < 10 ? 2 : 1)}×</span>
        <Button
          size="smaller"
          look="outlined"
          variant="neutral"
          title="Increase gain (+)"
          aria-label="Increase gain (+)"
          onClick={() => item.scaleGain(1.25)}
        >
          +
        </Button>
      </div>
      <div className={styles.group}>
        <Select
          title="Display mode"
          value={item.viewDisplay}
          onChange={(v) => item.setView("display", v)}
          options={[
            ["auto", "Auto"],
            ["wiggle", "Wiggle"],
            ["density", "Density"],
            ["both", "Density + wiggle"],
          ]}
        />
        <Select
          title="Colormap"
          value={item.viewColormap}
          onChange={(v) => item.setView("colormap", v)}
          options={[
            ["gray", "Gray"],
            ["seismic", "Seismic"],
            ["redblue", "Red-blue"],
            ["viridis", "Viridis"],
          ]}
        />
        <Select
          title="Amplitude normalization"
          value={item.viewNormalize}
          onChange={(v) => item.setView("normalize", v)}
          options={[
            ["trace", "Trace norm"],
            ["global", "Global norm"],
            ["none", "True amplitude"],
          ]}
        />
        <Select
          title="Automatic gain control window"
          value={String(item.viewAgc)}
          onChange={(v) => item.setView("agc", Number(v))}
          options={[
            ["0", "AGC off"],
            ["50", "AGC 50 ms"],
            ["100", "AGC 100 ms"],
            ["250", "AGC 250 ms"],
            ["500", "AGC 500 ms"],
            ["1000", "AGC 1000 ms"],
            ...(![0, 50, 100, 250, 500, 1000].includes(item.viewAgc)
              ? [[String(item.viewAgc), `AGC ${item.viewAgc} ms`]]
              : []),
          ]}
        />
        <Select
          title="Snap picks to waveform (hold Shift to disable)"
          value={item.viewSnap}
          onChange={(v) => item.setView("snap", v)}
          options={[
            ["none", "No snap"],
            ["peak", "Snap: peak"],
            ["trough", "Snap: trough"],
            ["zero", "Snap: zero-crossing"],
            ["energy", "Snap: onset"],
          ]}
        />
        {item.headerOptions.length > 1 && (
          <Select
            title="Trace axis header"
            value={item.effectiveHeaderKey}
            onChange={(v) => item.setView("headerKey", v)}
            options={item.headerOptions.map((k) => [k, HEADER_TITLES[k] ?? k])}
          />
        )}
      </div>
      <div className={styles.group}>
        <Button
          size="smaller"
          look={item.showFilterPanel || item.filterActive ? "filled" : "outlined"}
          variant={item.filterActive ? "primary" : "neutral"}
          aria-expanded={item.showFilterPanel}
          aria-controls={`seismic-filters-${item.name}`}
          title="Trace filters applied to all traces (band-pass, notch, detrend)"
          onClick={() => item.toggleFilterPanel()}
        >
          {item.filterActive ? `Filter: ${filterButtonLabel(item.appliedFilter.filter)}` : "Filters"}
          {item.filterError && isFilterActive(item.viewFilter) ? " ⚠" : ""}
          {item.showFilterPanel ? " ▴" : " ▾"}
        </Button>
      </div>
      <StretchButtons item={item} axis="time" />
      <StretchButtons item={item} axis="traces" />
      <div className={styles.group}>
        <Button
          size="smaller"
          look="outlined"
          variant="neutral"
          title="Zoom in (])"
          aria-label="Zoom in (])"
          onClick={() => item.zoom(1.5, 1.5)}
        >
          Zoom +
        </Button>
        <Button
          size="smaller"
          look="outlined"
          variant="neutral"
          title="Zoom out ([)"
          aria-label="Zoom out ([)"
          onClick={() => item.zoom(1 / 1.5, 1 / 1.5)}
        >
          Zoom −
        </Button>
        <Button
          size="smaller"
          look="outlined"
          variant="neutral"
          title="Fit all data (Home)"
          aria-label="Fit all data (Home)"
          onClick={() => item.fit()}
        >
          Fit
        </Button>
      </div>
    </div>
  );
});

/** Short name of the main active filter for the toolbar: the band filter, else the notch, else the detrend. */
function filterButtonLabel(f) {
  const parts = describeFilter(f).split(" · ");
  return parts.find((p) => p !== "demean" && p !== "detrend") ?? parts[0];
}

/** Stretch / compress one axis: "time" or "traces". */
const StretchButtons = observer(({ item, axis }) => {
  const vertical = item.orientation !== "horizontal";
  const alongY = (axis === "time") === vertical;
  const arrow = alongY ? "↕" : "↔";
  const name = axis === "time" ? "Time" : "Traces";
  const keys = alongY ? ["Shift+↓", "Shift+↑"] : ["Shift+→", "Shift+←"];
  const stretch = (f) => (axis === "time" ? item.zoom(1, f) : item.zoom(f, 1));
  return (
    <div className={styles.group} role="group" aria-label={`Stretch ${name.toLowerCase()} axis`}>
      <span className={styles.groupLabel} title={`Drag or scroll on the ${name.toLowerCase()} axis to stretch it`}>
        {name} {arrow}
      </span>
      <Button
        size="smaller"
        look="outlined"
        variant="neutral"
        title={`Compress ${name.toLowerCase()} (${keys[1]})`}
        aria-label={`Compress ${name.toLowerCase()}`}
        onClick={() => stretch(1 / STRETCH_STEP)}
      >
        −
      </Button>
      <Button
        size="smaller"
        look="outlined"
        variant="neutral"
        title={`Stretch ${name.toLowerCase()} (${keys[0]})`}
        aria-label={`Stretch ${name.toLowerCase()}`}
        onClick={() => stretch(STRETCH_STEP)}
      >
        +
      </Button>
      <Button
        size="smaller"
        look="outlined"
        variant="neutral"
        title={`Show the whole ${name.toLowerCase()} range (double-click the axis)`}
        aria-label={`Fit ${name.toLowerCase()}`}
        onClick={() => item.fitAxis(axis)}
      >
        ⤢
      </Button>
    </div>
  );
});

/** Strips over the axis rulers: drag along one to stretch that axis around the grab point, scroll to zoom it. */
const AxisHandles = ({ item, plot, margins }) => {
  const vertical = item.orientation !== "horizontal";
  const strips = vertical
    ? {
        time: { left: 0, top: margins.top, width: margins.left, height: plot.height },
        traces: { left: margins.left, top: 0, width: plot.width, height: margins.top },
      }
    : {
        time: { left: margins.left, top: margins.top + plot.height, width: plot.width, height: margins.bottom },
        traces: { left: 0, top: margins.top, width: margins.left, height: plot.height },
      };
  return ["time", "traces"].map((axis) => (
    <AxisHandle key={axis} item={item} axis={axis} plot={plot} style={strips[axis]} vertical={vertical} />
  ));
};

const AxisHandle = ({ item, axis, plot, style, vertical }) => {
  const ref = useRef(null);
  const dragRef = useRef(null);
  const alongY = (axis === "time") === vertical;
  // position along the axis in plot pixels
  const along = (e) => {
    const rect = ref.current.getBoundingClientRect();
    return alongY ? e.clientY - rect.top : e.clientX - rect.left;
  };
  const anchorAt = (px) => {
    const tf = makeTransform(item.viewport, plot, item.orientation);
    return axis === "time" ? { time: tf.pxToTime(px) } : { trace: tf.pxToTrace(px) };
  };
  const apply = (base, f, anchor) =>
    axis === "time" ? item.zoomFrom(base, 1, f, anchor) : item.zoomFrom(base, f, 1, anchor);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onWheel = (e) => {
      if (!item.seis) return;
      e.preventDefault();
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
      const d = (e.deltaY || e.deltaX) * unit;
      apply(item.viewport, Math.exp(-d * 0.0025), anchorAt(along(e)));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  });

  const onPointerDown = (e) => {
    if (!item.seis || e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    const p = along(e);
    dragRef.current = { start: p, base: item.viewport, anchor: anchorAt(p) };
  };
  const onPointerMove = (e) => {
    const drag = dragRef.current;
    if (!drag) return;
    // dragging toward later times / higher traces (down or right) stretches
    apply(drag.base, Math.exp((along(e) - drag.start) / AXIS_DRAG_PX), drag.anchor);
  };
  const onPointerUp = () => {
    dragRef.current = null;
  };
  const name = axis === "time" ? "time" : "trace";
  return (
    <div
      ref={ref}
      className={`${styles.axisHandle} ${alongY ? styles.axisHandleY : styles.axisHandleX}`}
      style={style}
      title={`Drag to stretch the ${name} axis · scroll to zoom it · double-click to fit`}
      data-testid={`seismic-axis-${axis}`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onDoubleClick={() => item.fitAxis(axis)}
    />
  );
};

/** Bottom edge of the plot: drag to change its height (remembered), double-click to restore the default. */
const HeightHandle = ({ item, height }) => {
  const dragRef = useRef(null);
  return (
    <div
      className={styles.heightHandle}
      role="separator"
      aria-orientation="horizontal"
      aria-label="Resize plot height"
      aria-valuemin={MIN_PLOT_HEIGHT}
      aria-valuemax={MAX_PLOT_HEIGHT}
      aria-valuenow={height}
      tabIndex={0}
      title="Drag to resize the plot · double-click to restore the default height"
      onKeyDown={(e) => {
        const step = e.shiftKey ? 100 : 20;
        if (e.key === "ArrowUp") item.setPlotHeight(height - step);
        else if (e.key === "ArrowDown") item.setPlotHeight(height + step);
        else if (e.key === "Home") item.setPlotHeight(null);
        else return;
        e.preventDefault();
        e.stopPropagation();
      }}
      data-testid="seismic-height-handle"
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        dragRef.current = { y: e.clientY, h: height };
      }}
      onPointerMove={(e) => {
        const drag = dragRef.current;
        if (drag) item.setPlotHeight(drag.h + e.clientY - drag.y, false);
      }}
      onPointerUp={() => {
        if (dragRef.current) item.savePrefs();
        dragRef.current = null;
      }}
      onPointerCancel={() => {
        dragRef.current = null;
      }}
      onDoubleClick={() => item.setPlotHeight(null)}
    />
  );
};

const StatusBar = observer(({ item }) => {
  const c = item.cursor;
  const seis = item.seis;
  let hint =
    "Scroll: pan · Ctrl+scroll: zoom · Right-drag or drag an axis: stretch · Alt+scroll: stretch time · Ctrl+Shift+scroll: stretch traces · +/−: gain · Space+drag: pan";
  if (!item.readonly) {
    if (!item.hasActiveLabel) hint = `Select a label to start labeling · ${hint}`;
    else if (item.activeTool === "horizon")
      hint = `Drag across traces to pick · Alt+drag: erase · Shift: no snap · ${hint}`;
    else if (item.activeTool === "pick") hint = `Click a trace to pick · Shift: no snap · ${hint}`;
    else if (item.activeTool === "box") hint = `Drag to draw a box · ${hint}`;
  }
  let readout = null;
  if (c && seis) {
    const tr = Math.round(c.trace);
    const key = item.effectiveHeaderKey;
    const hv = key !== "trace_index" ? item.headerValue(tr) : undefined;
    const amp = item.amplitudeAt(tr, c.time);
    readout = (
      <span className={styles.readout}>
        Trace <b>{tr}</b>
        {hv !== undefined && (
          <>
            {" "}
            ({HEADER_TITLES[key] ?? key} {hv})
          </>
        )}
        {" · "}
        <b>{item.formatTime(c.time)}</b>
        {item.clockTime(c.time) && (
          <>
            {" "}
            ({item.clockTime(c.time)}
            {seis.fileBoundaries?.length > 1 ? ` · ${item.fileAt(c.time)}` : ""})
          </>
        )}
        {amp !== null && (
          <>
            {" · "}amp{" "}
            <b>
              {Math.abs(amp) >= 1000 || (Math.abs(amp) < 0.01 && amp !== 0) ? amp.toExponential(2) : amp.toFixed(3)}
            </b>
          </>
        )}
      </span>
    );
  } else if (seis) {
    readout = (
      <span className={styles.readout}>
        {seis.nTraces} traces × {seis.nSamples} samples @ {formatNumber(seis.dt)} ms
        {seis.fileBoundaries?.length > 1 && ` · ${seis.fileBoundaries.length} files`}
        {item.clockTime(0) && ` · starts ${item.clockTime(0)}`}
      </span>
    );
  }
  if (item.filtering) hint = `Filtering ${Math.round(item.filterProgress * 100)}%… · ${hint}`;
  else if (item.filterActive) hint = `Filter: ${describeFilter(item.appliedFilter.filter)} · ${hint}`;
  return (
    <div className={styles.status}>
      <span className={styles.hint}>{hint}</span>
      {readout}
    </div>
  );
});

// --------------------------------------------------------------------- main component

const HtxSeismicView = ({ item }) => {
  const rootRef = useRef(null);
  const plotRef = useRef(null);
  const canvasRef = useRef(null);
  const eventsRef = useRef(null);
  const dragRef = useRef(null);
  const spaceRef = useRef(false);
  const rafRef = useRef(0);
  const [width, setWidth] = useState(0);

  const height = Math.max(MIN_PLOT_HEIGHT, item.viewPlotHeight ?? (Number.parseInt(item.height, 10) || 560));
  const margins = useMemo(() => marginsFor(item.orientation), [item.orientation]);
  const size = useMemo(() => ({ width, height }), [width, height]);
  const plot = useMemo(
    () => ({
      width: Math.max(0, width - margins.left - margins.right),
      height: Math.max(0, height - margins.top - margins.bottom),
    }),
    [width, height, margins],
  );

  // observables used for drawing (dereferenced here so the observer re-renders on change)
  const { viewport, viewGain, viewDisplay, viewColormap, disp, seis } = item;
  const headerKey = item.effectiveHeaderKey;
  const tf = useMemo(() => makeTransform(viewport, plot, item.orientation), [viewport, plot, item.orientation]);

  // load data whenever the value changes
  useEffect(() => {
    if (item._value) item.load();
  }, [item, item._value]);

  // track width
  useLayoutEffect(() => {
    const el = plotRef.current;
    if (!el) return;
    setWidth(el.clientWidth);
    const ro = new ResizeObserver((entries) => {
      const w = Math.floor(entries[0].contentRect.width);
      setWidth((prev) => (prev === w ? prev : w));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // draw (coalesced to one frame)
  useEffect(() => {
    if (!canvasRef.current || !width) return;
    cancelAnimationFrame(rafRef.current);
    rafRef.current = requestAnimationFrame(() => {
      if (canvasRef.current && isAlive(item)) drawAll(canvasRef.current, item, size, margins);
    });
    return () => cancelAnimationFrame(rafRef.current);
  }, [item, size, margins, viewport, viewGain, viewDisplay, viewColormap, disp, seis, headerKey, width]);

  // ------------------------------------------------------------- pointer helpers
  const localPos = useCallback((e) => {
    const rect = eventsRef.current.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }, []);

  const selectedHorizon = () => {
    const sel = item.annotation?.selectedRegions ?? [];
    const own = sel.filter((r) => r.object === item);
    return own.length === 1 && own[0].kind === "horizon" ? own[0] : null;
  };

  const beginEdit = () => item.annotation?.history?.freeze(HISTORY_KEY);
  const endEdit = (region) => {
    item.annotation?.history?.unfreeze(HISTORY_KEY);
    if (region && isAlive(region)) region.notifyDrawingFinished?.();
  };

  // Picks for every trace crossed between two cursor positions. While dragging, the offset between the
  // snapped and the cursor time is carried to the next trace, so picks follow the event instead of
  // jumping between wavelet cycles.
  const horizonPicksBetween = (from, to, noSnap, track) => {
    const a = item.clampTrace(from.trace);
    const b = item.clampTrace(to.trace);
    const dir = b >= a ? 1 : -1;
    const entries = [];
    for (let tr = a; dir > 0 ? tr <= b : tr >= b; tr += dir) {
      const f = to.trace === from.trace ? 1 : (tr - from.trace) / (to.trace - from.trace);
      const t = from.time + Math.max(0, Math.min(1, f)) * (to.time - from.time);
      const guide = track && !noSnap ? t + 0.7 * (track.offset ?? 0) : t;
      const time = item.snapped(tr, guide, noSnap, snapPx / tf.timeScale);
      if (track) track.offset = time - t;
      entries.push({ trace: tr, time });
    }
    return entries;
  };

  const onPointerDown = (e) => {
    if (!item.seis) return;
    rootRef.current?.focus({ preventScroll: true });
    const pos = localPos(e);
    const d = tf.fromScreen(pos.x, pos.y);
    const tool = item.activeTool;
    eventsRef.current.setPointerCapture?.(e.pointerId);

    const startPan = () => {
      dragRef.current = { type: "pan", last: pos, moved: false, start: pos };
      eventsRef.current.style.cursor = "grabbing";
    };

    if (e.button === 1 || spaceRef.current || (e.button === 0 && tool === "pan")) {
      e.preventDefault();
      startPan();
      return;
    }
    if (e.button === 2) {
      // right drag stretches like dragging the axes: horizontal motion the horizontal axis, vertical the vertical
      e.preventDefault();
      dragRef.current = { type: "stretch", start: pos, base: item.viewport, anchor: d };
      eventsRef.current.style.cursor = "move";
      return;
    }
    if (e.button !== 0) return;

    const canEdit = !item.readonly;
    const labelActive = canEdit && item.hasActiveLabel;
    const hit = hitTest(item, tf, pos.x, pos.y);
    const horizon = labelActive && tool === "horizon" ? selectedHorizon() : null;

    // extend / correct the selected horizon (unless grabbing another region)
    if (horizon && !horizon.isReadOnly() && (!hit || hit.region === horizon)) {
      beginEdit();
      const erase = e.altKey;
      if (erase) horizon.removeHorizonPicks([item.clampTrace(d.trace)]);
      const track = { offset: 0 };
      if (!erase) horizon.setHorizonPicks(horizonPicksBetween(d, d, e.shiftKey, track));
      dragRef.current = {
        type: erase ? "horizon-erase" : "horizon-draw",
        region: horizon,
        last: d,
        moved: true,
        track,
      };
      return;
    }

    if (hit) {
      dragRef.current = { type: "region", hit, start: pos, startData: d, moved: false, ev: e };
      return;
    }

    if (labelActive && tool === "pick") {
      beginEdit();
      const trace = item.clampTrace(d.trace);
      const region = item.createRegion({
        kind: "pick",
        trace,
        time: item.snapped(trace, d.time, e.shiftKey, snapPx / tf.timeScale),
      });
      if (!region) {
        endEdit();
        return;
      }
      dragRef.current = { type: "pick-move", region, moved: true };
      return;
    }
    if (labelActive && tool === "horizon") {
      beginEdit();
      const track = { offset: 0 };
      const region = item.createRegion({ kind: "horizon", picks: horizonPicksBetween(d, d, e.shiftKey, track) });
      if (!region) {
        endEdit();
        return;
      }
      dragRef.current = { type: "horizon-draw", region, last: d, moved: true, track };
      return;
    }
    if (labelActive && tool === "box") {
      dragRef.current = { type: "box-new", start: pos, startData: d, region: null, moved: false };
      return;
    }
    // nothing to draw: drag pans, click clears selection
    startPan();
  };

  const onPointerMove = (e) => {
    if (!item.seis) return;
    const pos = localPos(e);
    const d = tf.fromScreen(pos.x, pos.y);
    const inside = pos.x >= 0 && pos.y >= 0 && pos.x <= plot.width && pos.y <= plot.height;
    item.setCursor(inside ? { trace: item.clampTrace(d.trace), time: item.clampTime(d.time) } : null);

    const drag = dragRef.current;
    if (!drag) {
      const hit = hitTest(item, tf, pos.x, pos.y);
      eventsRef.current.style.cursor = spaceRef.current ? "grab" : cursorForHit(hit, tf, item.activeTool, item);
      return;
    }

    switch (drag.type) {
      case "pan": {
        const dx = pos.x - drag.last.x;
        const dy = pos.y - drag.last.y;
        if (Math.hypot(pos.x - drag.start.x, pos.y - drag.start.y) > DRAG_THRESHOLD) drag.moved = true;
        drag.last = pos;
        const [dTr, dPx] = tf.vertical ? [dx, dy] : [dy, dx];
        item.pan(-dTr / tf.traceScale, -dPx / tf.timeScale);
        break;
      }
      case "stretch": {
        // down / right stretches, up / left compresses, around the point where the drag started
        const fx = Math.exp((pos.x - drag.start.x) / AXIS_DRAG_PX);
        const fy = Math.exp((pos.y - drag.start.y) / AXIS_DRAG_PX);
        const [fTraces, fTime] = tf.vertical ? [fx, fy] : [fy, fx];
        item.zoomFrom(drag.base, fTraces, fTime, drag.anchor);
        break;
      }
      case "pick-move": {
        const trace = item.clampTrace(d.trace);
        drag.region.setPick(trace, item.snapped(trace, d.time, e.shiftKey, snapPx / tf.timeScale));
        break;
      }
      case "horizon-draw": {
        drag.region.setHorizonPicks(horizonPicksBetween(drag.last, d, e.shiftKey, drag.track));
        drag.last = d;
        break;
      }
      case "horizon-erase": {
        const entries = horizonPicksBetween(drag.last, d, true);
        drag.region.removeHorizonPicks(entries.map((p) => p.trace));
        drag.last = d;
        break;
      }
      case "box-new": {
        if (!drag.region) {
          if (Math.hypot(pos.x - drag.start.x, pos.y - drag.start.y) < DRAG_THRESHOLD) return;
          beginEdit();
          const tr = item.clampTrace(drag.startData.trace);
          const t = item.clampTime(drag.startData.time);
          drag.region = item.createRegion({ kind: "box", trace_start: tr, trace_end: tr, time_start: t, time_end: t });
          if (!drag.region) {
            endEdit();
            dragRef.current = null;
            return;
          }
          drag.moved = true;
        }
        drag.region.setBox(
          item.clampTrace(drag.startData.trace),
          item.clampTrace(d.trace),
          item.clampTime(drag.startData.time),
          item.clampTime(d.time),
        );
        break;
      }
      case "region": {
        const { hit } = drag;
        const region = hit.region;
        if (!drag.moved) {
          if (Math.hypot(pos.x - drag.start.x, pos.y - drag.start.y) < DRAG_THRESHOLD) return;
          if (item.readonly || region.isReadOnly()) return;
          drag.moved = true;
          beginEdit();
          drag.orig = {
            trace: region.trace,
            time: region.time,
            trace_start: region.trace_start,
            trace_end: region.trace_end,
            time_start: region.time_start,
            time_end: region.time_end,
            picks: region.picks.map((p) => ({ trace: p.trace, time: p.time })),
          };
          if (!region.inSelection) item.annotation.selectArea(region);
        }
        const dTr = d.trace - drag.startData.trace;
        const dT = d.time - drag.startData.time;
        const o = drag.orig;
        if (hit.part === "pick") {
          const trace = item.clampTrace(o.trace + dTr);
          region.setPick(trace, item.snapped(trace, o.time + dT, e.shiftKey, snapPx / tf.timeScale));
        } else if (hit.part === "point") {
          const pk = o.picks.find((p) => p.trace === hit.trace);
          region.setHorizonPicks([
            { trace: hit.trace, time: item.snapped(hit.trace, pk.time + dT, e.shiftKey, snapPx / tf.timeScale) },
          ]);
        } else if (hit.part === "line") {
          // shift the whole horizon in time
          region.replacePicks(o.picks.map((p) => ({ trace: p.trace, time: item.clampTime(p.time + dT) })));
        } else if (hit.part === "move") {
          const n = item.seis.nTraces;
          const lo = Math.min(o.trace_start, o.trace_end);
          const hi = Math.max(o.trace_start, o.trace_end);
          const shiftTr = Math.max(-lo, Math.min(n - 1 - hi, Math.round(dTr)));
          const [ta, tb] = item.timeRange;
          const tlo = Math.min(o.time_start, o.time_end);
          const thi = Math.max(o.time_start, o.time_end);
          const shiftT = Math.max(ta - tlo, Math.min(tb - thi, dT));
          region.setBox(o.trace_start + shiftTr, o.trace_end + shiftTr, o.time_start + shiftT, o.time_end + shiftT);
        } else if (hit.part === "edge") {
          const lo = Math.min(o.trace_start, o.trace_end);
          const hi = Math.max(o.trace_start, o.trace_end);
          const tlo = Math.min(o.time_start, o.time_end);
          const thi = Math.max(o.time_start, o.time_end);
          const trA = hit.traceEdge === "start" ? item.clampTrace(lo + dTr) : lo;
          const trB = hit.traceEdge === "end" ? item.clampTrace(hi + dTr) : hi;
          const tA = hit.timeEdge === "start" ? item.clampTime(tlo + dT) : tlo;
          const tB = hit.timeEdge === "end" ? item.clampTime(thi + dT) : thi;
          region.setBox(trA, trB, tA, tB);
        }
        break;
      }
      default:
        break;
    }
  };

  const onPointerUp = (e) => {
    const drag = dragRef.current;
    dragRef.current = null;
    eventsRef.current?.releasePointerCapture?.(e.pointerId);
    if (!drag) return;
    eventsRef.current.style.cursor = "";
    switch (drag.type) {
      case "stretch":
        break;
      case "pan":
        if (!drag.moved && e.button === 0 && !spaceRef.current && item.activeTool !== "pan") {
          item.annotation?.unselectAll?.();
        }
        break;
      case "region":
        if (!drag.moved) drag.hit.region.onClickRegion(e);
        else endEdit(drag.hit.region);
        break;
      case "box-new":
        if (drag.region) endEdit(drag.region);
        else item.annotation?.unselectAll?.();
        break;
      case "horizon-erase": {
        const region = drag.region;
        endEdit(region);
        if (isAlive(region) && region.picks.length === 0) region.deleteRegion();
        break;
      }
      default:
        endEdit(drag.region);
    }
  };

  const onPointerLeave = () => {
    if (!dragRef.current) item.setCursor(null);
  };

  // wheel: pan by default, zoom with Ctrl/⌘ (pinch) or Alt (time only)
  useEffect(() => {
    const el = eventsRef.current;
    if (!el) return;
    const onWheel = (e) => {
      if (!item.seis) return;
      e.preventDefault();
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
      let dx = e.deltaX * unit;
      let dy = e.deltaY * unit;
      const rect = el.getBoundingClientRect();
      const tfNow = makeTransform(item.viewport, plot, item.orientation);
      const anchor = tfNow.fromScreen(e.clientX - rect.left, e.clientY - rect.top);
      if ((e.ctrlKey || e.metaKey) && e.shiftKey) {
        // Shift may turn vertical wheel motion into deltaX
        const f = Math.exp(-(dy || dx) * 0.0025);
        item.zoom(f, 1, anchor);
      } else if (e.ctrlKey || e.metaKey) {
        const f = Math.exp(-dy * 0.0025);
        item.zoom(f, f, anchor);
      } else if (e.altKey) {
        const f = Math.exp(-(dy || dx) * 0.0025);
        item.zoom(1, f, anchor);
      } else {
        if (e.shiftKey && dx === 0) {
          dx = dy;
          dy = 0;
        }
        const [dTrPx, dTimePx] = tfNow.vertical ? [dx, dy] : [dy, dx];
        item.pan(dTrPx / tfNow.traceScale, dTimePx / tfNow.timeScale);
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [item, plot]);

  // keyboard (only while the viewer is focused)
  const onKeyDown = (e) => {
    if (!item.seis) return;
    if (e.target !== rootRef.current) return; // don't steal keys from toolbar selects
    const vp = item.viewport;
    const trSpan = vp.t1 - vp.t0;
    const sSpan = vp.s1 - vp.s0;
    let handled = true;
    if (e.shiftKey && e.key.startsWith("Arrow")) {
      // Shift+arrows stretch the axis along the arrow: down / right stretch, up / left compress
      const vertKey = e.key === "ArrowUp" || e.key === "ArrowDown";
      const f = e.key === "ArrowDown" || e.key === "ArrowRight" ? STRETCH_STEP : 1 / STRETCH_STEP;
      const timeAxis = vertKey === tf.vertical;
      if (timeAxis) item.zoom(1, f);
      else item.zoom(f, 1);
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    switch (e.key) {
      case "+":
      case "=":
        item.scaleGain(1.25);
        break;
      case "-":
      case "_":
        item.scaleGain(1 / 1.25);
        break;
      case "]":
        item.zoom(1.4, 1.4);
        break;
      case "[":
        item.zoom(1 / 1.4, 1 / 1.4);
        break;
      case "Home":
        item.fit();
        break;
      case "ArrowUp":
        if (tf.vertical) item.pan(0, -sSpan * 0.1);
        else item.pan(-trSpan * 0.1, 0);
        break;
      case "ArrowDown":
        if (tf.vertical) item.pan(0, sSpan * 0.1);
        else item.pan(trSpan * 0.1, 0);
        break;
      case "ArrowLeft":
        if (tf.vertical) item.pan(-trSpan * 0.1, 0);
        else item.pan(0, -sSpan * 0.1);
        break;
      case "ArrowRight":
        if (tf.vertical) item.pan(trSpan * 0.1, 0);
        else item.pan(0, sSpan * 0.1);
        break;
      case " ":
        spaceRef.current = true;
        if (eventsRef.current && !dragRef.current) eventsRef.current.style.cursor = "grab";
        break;
      default:
        handled = false;
    }
    if (handled) {
      e.preventDefault();
      e.stopPropagation();
    }
  };

  const onKeyUp = (e) => {
    if (e.key === " ") {
      spaceRef.current = false;
      if (eventsRef.current && !dragRef.current) eventsRef.current.style.cursor = "";
    }
  };

  return (
    <div
      ref={rootRef}
      className={styles.root}
      role="application"
      aria-label="Seismic viewer"
      // biome-ignore lint/a11y/noNoninteractiveTabindex: the viewer takes keyboard focus for navigation shortcuts
      tabIndex={0}
      onKeyDown={onKeyDown}
      onKeyUp={onKeyUp}
      onBlur={() => {
        spaceRef.current = false;
      }}
      data-testid="seismic-view"
    >
      <Toolbar item={item} />
      {item.showFilterPanel && <FilterPanel item={item} />}
      <div ref={plotRef} className={styles.plot} style={{ height }}>
        <canvas ref={canvasRef} className={styles.canvas} />
        {seis && width > 0 && <RegionsOverlay item={item} tf={tf} plot={plot} margins={margins} />}
        {seis && width > 0 && <AxisHandles item={item} plot={plot} margins={margins} />}
        <div
          ref={eventsRef}
          className={styles.events}
          style={{ left: margins.left, top: margins.top, width: plot.width, height: plot.height }}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          onPointerLeave={onPointerLeave}
          onContextMenu={(e) => e.preventDefault()}
          onAuxClick={(e) => e.preventDefault()}
        />
        {item.loading && <div className={styles.message}>Loading seismic data…</div>}
        {item.error && (
          <div className={styles.message}>
            <div className={styles.error}>{item.error}</div>
          </div>
        )}
        {!item.loading && !item.error && !seis && <div className={styles.message}>No seismic data</div>}
      </div>
      <HeightHandle item={item} height={height} />
      <StatusBar item={item} />
    </div>
  );
};

export const HtxSeismic = observer(HtxSeismicView);
