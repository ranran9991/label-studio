"""Synthetic seismic data: used for config previews, demos and tests."""

from __future__ import annotations

import numpy as np


def ricker(f: float, dt: float, length: float = 0.128) -> np.ndarray:
    t = np.arange(-length / 2, length / 2, dt)
    a = (np.pi * f * t) ** 2
    return (1 - 2 * a) * np.exp(-a)


def shot_gather(
    n_traces: int = 96,
    n_samples: int = 1000,
    dt_ms: float = 2.0,
    dx: float = 25.0,
    seed: int = 7,
    first_break_velocity: float = 1800.0,
    source_offset: float | None = None,
):
    """Synthetic split-spread shot gather.

    Returns (data[n_traces, n_samples] float32, offsets[n_traces] int, first_breaks_ms[n_traces]).
    """
    rng = np.random.default_rng(seed)
    dt = dt_ms / 1000.0
    if source_offset is None:
        source_offset = (n_traces - 1) * dx / 2
    x = np.arange(n_traces) * dx - source_offset
    offsets = np.abs(x)
    data = np.zeros((n_traces, n_samples), dtype=np.float64)
    t_axis = np.arange(n_samples) * dt

    def add_event(times_s, amps, freq):
        w = ricker(freq, dt)
        half = len(w) // 2
        for i, (t, a) in enumerate(zip(times_s, amps)):
            k = int(round(t / dt))
            lo, hi = k - half, k - half + len(w)
            if hi <= 0 or lo >= n_samples:
                continue
            wl, wh = max(0, -lo), len(w) - max(0, hi - n_samples)
            data[i, max(lo, 0) : min(hi, n_samples)] += a * w[wl:wh]

    # direct / refracted first arrival (linear moveout, with a small static per trace)
    statics = rng.normal(0, 0.004, n_traces)
    t_fb = 0.03 + offsets / first_break_velocity + statics
    add_event(t_fb, 2.0 / (1 + offsets / 600.0), 30.0)
    # reflections (hyperbolic moveout)
    for t0, v, amp, freq in [
        (0.45, 2000, 1.0, 28),
        (0.8, 2400, -0.8, 25),
        (1.25, 2900, 0.7, 22),
        (1.6, 3300, -0.5, 20),
    ]:
        t = np.sqrt(t0**2 + (offsets / v) ** 2)
        add_event(t, amp * np.ones(n_traces) / (1 + t), freq)
    # ground roll (slow, low frequency)
    add_event(0.02 + offsets / 450.0, 1.5 * np.exp(-offsets / 900.0), 9.0)
    # spherical divergence + noise
    data *= 1.0 / (1.0 + 2.0 * t_axis[None, :])
    data += rng.normal(0, 0.02, data.shape)
    # dead trace and noisy trace for QC labeling practice
    if n_traces > 20:
        data[n_traces // 5] = 0
        data[3 * n_traces // 4] += rng.normal(0, 0.4, n_samples)
    return data.astype(np.float32), offsets.astype(np.int64), (t_fb * 1000.0)


def earthquake_record(n_stations: int = 12, n_samples: int = 3000, dt_ms: float = 10.0, seed: int = 3):
    """Synthetic local earthquake recorded at stations with increasing distance.

    Returns (data[n_stations, n_samples], distances_m[n_stations], p_ms[n_stations], s_ms[n_stations]).
    """
    rng = np.random.default_rng(seed)
    dt = dt_ms / 1000.0
    t = np.arange(n_samples) * dt
    distances = np.sort(rng.uniform(5_000, 80_000, n_stations))
    origin = 3.0
    vp, vs = 6000.0, 3460.0
    data = rng.normal(0, 0.05, (n_stations, n_samples))
    p_times = origin + distances / vp
    s_times = origin + distances / vs
    for i in range(n_stations):
        for t_arr, amp, freq, decay in (
            (p_times[i], 0.6, 8.0, 1.5),
            (s_times[i], 1.6, 4.0, 3.0),
        ):
            tau = t - t_arr
            env = np.where(tau > 0, (1 - np.exp(-tau / 0.08)) * np.exp(-tau / decay), 0.0)
            data[i] += amp * env * np.sin(2 * np.pi * freq * tau + rng.uniform(0, np.pi)) / (1 + distances[i] / 30_000)
    return (
        data.astype(np.float32),
        distances.astype(np.int64),
        p_times * 1000.0,
        s_times * 1000.0,
    )


def microseismic_array(
    n_sensors: int = 130,
    duration_s: float = 60.0,
    fs_hz: float = 2000.0,
    spacing_m: float = 10.0,
    n_events: int = 6,
    seed: int = 11,
):
    """Continuous recording of a linear sensor array with a few microseismic events.

    Each event has P and S arrivals with hyperbolic moveout across the array, plus band-limited noise,
    a few dead/noisy channels and one transient noise burst.
    Returns (data[n_sensors, n_samples] float32, positions_m[n_sensors] int, events list of dicts).
    """
    rng = np.random.default_rng(seed)
    n_samples = int(round(duration_s * fs_hz))
    dt = 1.0 / fs_hz
    t = np.arange(n_samples) * dt
    x = np.arange(n_sensors) * spacing_m

    # background: smoothed white noise (band-limited) with slight per-channel level differences
    noise = rng.normal(0, 1, (n_sensors, n_samples)).astype(np.float32)
    kernel = np.hanning(9).astype(np.float32)
    kernel /= kernel.sum()
    noise = np.apply_along_axis(lambda r: np.convolve(r, kernel, mode='same'), 1, noise)
    data = noise * rng.uniform(0.03, 0.06, (n_sensors, 1)).astype(np.float32)

    vp, vs = 3500.0, 2000.0
    events = []
    origins = np.sort(rng.uniform(3.0, duration_s - 6.0, n_events))
    for origin in origins:
        sx = rng.uniform(-200, x[-1] + 200)
        depth = rng.uniform(300, 1500)
        dist = np.sqrt((x - sx) ** 2 + depth**2)
        tp = origin + dist / vp
        ts = origin + dist / vs
        mag = rng.uniform(0.4, 1.5)
        for arrivals, amp, freq, decay in (
            (tp, 0.5 * mag, 120.0, 0.04),
            (ts, 1.2 * mag, 60.0, 0.08),
        ):
            for i in range(n_sensors):
                k0 = int(arrivals[i] * fs_hz)
                k1 = min(n_samples, k0 + int(decay * 8 * fs_hz))
                if k0 >= n_samples:
                    continue
                tau = t[k0:k1] - arrivals[i]
                env = (1 - np.exp(-tau / 0.004)) * np.exp(-tau / decay)
                data[i, k0:k1] += (amp * env * np.sin(2 * np.pi * freq * tau) / (dist[i] / 500)).astype(np.float32)
        events.append(
            {
                'origin_s': float(origin),
                'source_x_m': float(sx),
                'depth_m': float(depth),
                'p_ms': (tp * 1000).tolist(),
                's_ms': (ts * 1000).tolist(),
            }
        )

    # artifacts to label: dead channels, a noisy channel, a transient burst on a group of channels
    for ch in rng.choice(n_sensors, 2, replace=False):
        data[ch] = 0
    data[rng.integers(n_sensors)] += rng.normal(0, 0.3, n_samples).astype(np.float32)
    b0 = int(rng.uniform(5, duration_s - 5) * fs_hz)
    c0 = int(rng.integers(0, n_sensors - 20))
    burst = rng.normal(0, 0.8, (20, int(0.3 * fs_hz))).astype(np.float32)
    data[c0 : c0 + 20, b0 : b0 + burst.shape[1]] += burst
    return data.astype(np.float32), x.astype(np.int64), events


def write_segy(
    path: str,
    gathers: list[np.ndarray],
    dt_ms: float = 2.0,
    offsets: list[np.ndarray] | None = None,
    fmt: int = 5,
    endian: str = 'big',
    text: str | None = None,
):
    """Write gathers (each [n_traces, n_samples]) into one SEG-Y file; field_record = 1000 + gather index."""
    import segyio

    n_samples = gathers[0].shape[1]
    spec = segyio.spec()
    spec.format = fmt
    spec.samples = np.arange(n_samples) * dt_ms
    spec.tracecount = sum(g.shape[0] for g in gathers)
    spec.endian = endian
    with segyio.create(path, spec) as f:
        f.text[0] = segyio.tools.create_text_header(
            {
                1: text or 'SYNTHETIC SEG-Y FILE GENERATED BY SEGY LABEL STUDIO',
                2: f'{len(gathers)} SHOT GATHERS',
            }
        )
        f.bin.update(
            {
                segyio.BinField.Interval: int(round(dt_ms * 1000)),
                # > 65535 samples needs the SEG-Y rev2 extended field, which segyio fills in itself
                **({segyio.BinField.Samples: n_samples} if n_samples <= 65535 else {}),
                segyio.BinField.Traces: gathers[0].shape[0],
                segyio.BinField.SortingCode: 1,
            }
        )
        i = 0
        for g_index, gather in enumerate(gathers):
            for t_index, trace in enumerate(gather):
                off = int(offsets[g_index][t_index]) if offsets is not None else t_index * 25
                f.header[i] = {
                    segyio.TraceField.TRACE_SEQUENCE_LINE: i + 1,
                    segyio.TraceField.TRACE_SEQUENCE_FILE: i + 1,
                    segyio.TraceField.FieldRecord: 1000 + g_index,
                    segyio.TraceField.TraceNumber: t_index + 1,
                    segyio.TraceField.CDP: 5000 + g_index * 2 + t_index,
                    segyio.TraceField.offset: off,
                    segyio.TraceField.TRACE_SAMPLE_COUNT: min(n_samples, 65535),
                    segyio.TraceField.TRACE_SAMPLE_INTERVAL: int(round(dt_ms * 1000)),
                }
                f.trace[i] = trace.astype(np.float32)
                i += 1
