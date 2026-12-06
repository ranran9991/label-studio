"""SEG-Y access for Label Studio, built on segyio.

Thin wrapper adding what the labeling workflow needs on top of segyio:
  * byte-order auto-detection (big-endian first, little-endian fallback),
  * a small cache of open files (with a lock: segyio handles are not thread-safe),
  * friendly trace-header names and aliases,
  * splitting a file into gathers (one labeling task each).
"""

from __future__ import annotations

import os
import threading
from collections import OrderedDict

import numpy as np
import segyio
from segyio import BinField, TraceField


class SegyError(Exception):
    pass


# Friendly header names -> segyio TraceField
TRACE_HEADER_FIELDS = {
    'trace_sequence_line': TraceField.TRACE_SEQUENCE_LINE,
    'trace_sequence_file': TraceField.TRACE_SEQUENCE_FILE,
    'field_record': TraceField.FieldRecord,
    'trace_number': TraceField.TraceNumber,
    'energy_source_point': TraceField.EnergySourcePoint,
    'cdp': TraceField.CDP,
    'cdp_trace': TraceField.CDP_TRACE,
    'offset': TraceField.offset,
    'source_x': TraceField.SourceX,
    'source_y': TraceField.SourceY,
    'group_x': TraceField.GroupX,
    'group_y': TraceField.GroupY,
    'coordinate_scalar': TraceField.SourceGroupScalar,
    'delay_time': TraceField.DelayRecordingTime,
    'cdp_x': TraceField.CDP_X,
    'cdp_y': TraceField.CDP_Y,
    'inline': TraceField.INLINE_3D,
    'crossline': TraceField.CROSSLINE_3D,
    'shotpoint': TraceField.ShotPoint,
}

# Headers sent to the browser with every gather
PAYLOAD_HEADERS = (
    'field_record',
    'trace_number',
    'cdp',
    'offset',
    'inline',
    'crossline',
)

# Header keys that make sense for grouping traces into gathers, in auto-detection priority
GATHER_KEYS = ('field_record', 'cdp', 'inline', 'energy_source_point')

HEADER_ALIASES = {
    'ffid': 'field_record',
    'fieldrecord': 'field_record',
    'shot': 'field_record',
    'channel': 'trace_number',
    'tracenumber': 'trace_number',
    'cmp': 'cdp',
    'iline': 'inline',
    'xline': 'crossline',
    'sp': 'shotpoint',
    'ep': 'energy_source_point',
    'source': 'energy_source_point',
}

SAMPLE_FORMAT_NAMES = {
    1: 'IBM float32',
    2: 'int32',
    3: 'int16',
    5: 'IEEE float32',
    6: 'IEEE float64',
    8: 'int8',
    9: 'int64',
    10: 'uint32',
    11: 'uint16',
    12: 'uint64',
    16: 'uint8',
}


def normalize_header_name(name: str | None) -> str | None:
    if not name:
        return None
    key = name.strip().lower().replace('-', '_').replace(' ', '_')
    if key in TRACE_HEADER_FIELDS:
        return key
    compact = key.replace('_', '')
    if compact in HEADER_ALIASES:
        return HEADER_ALIASES[compact]
    for field_name in TRACE_HEADER_FIELDS:
        if field_name.replace('_', '') == compact:
            return field_name
    return None


class SegyFile:
    """An open SEG-Y file. All access goes through a lock."""

    def __init__(self, path: str):
        self.path = path
        self.lock = threading.Lock()
        self._f = None
        self.endian = None
        last_error = None
        for endian in ('big', 'little'):
            try:
                f = segyio.open(path, 'r', ignore_geometry=True, endian=endian)
            except Exception as exc:  # segyio raises RuntimeError/ValueError for bad files
                last_error = exc
                continue
            if int(f.bin[BinField.Format]) in SAMPLE_FORMAT_NAMES and len(f.samples) > 0 and f.tracecount > 0:
                self._f, self.endian = f, endian
                break
            f.close()
        if self._f is None:
            raise SegyError(f'Not a readable SEG-Y file: {last_error or "invalid binary header"}')

        f = self._f
        self.n_traces = int(f.tracecount)
        self.n_samples = int(len(f.samples))
        self.dt_ms = float(segyio.tools.dt(f, fallback_dt=1000.0)) / 1000.0
        self.t0_ms = float(f.samples[0])
        self.format_code = int(f.bin[BinField.Format])
        self._header_cache: dict[str, np.ndarray] = {}

    def info(self) -> dict:
        with self.lock:
            text = segyio.tools.wrap(self._f.text[0])
            binary = {str(k): int(v) for k, v in self._f.bin.items()}
            traces_per_ensemble = int(self._f.bin[BinField.Traces])
        return {
            'n_traces': self.n_traces,
            'n_samples': self.n_samples,
            'dt_ms': self.dt_ms,
            't0_ms': self.t0_ms,
            'format_code': self.format_code,
            'format': SAMPLE_FORMAT_NAMES.get(self.format_code, str(self.format_code)),
            'endian': self.endian,
            'traces_per_ensemble': traces_per_ensemble,
            'text_header': text,
            'binary_header': binary,
        }

    def header(self, name: str, start: int = 0, stop: int | None = None) -> np.ndarray:
        """One trace header field for traces [start, stop) as an int64 array."""
        field = TRACE_HEADER_FIELDS.get(name)
        if field is None:
            raise SegyError(f'Unknown trace header field: {name}')
        if name not in self._header_cache:
            with self.lock:
                self._header_cache[name] = np.asarray(self._f.attributes(field)[:], dtype=np.int64)
        return self._header_cache[name][start:stop]

    def traces(self, start: int, count: int) -> np.ndarray:
        """Traces [start, start+count) as a float32 array of shape (n, n_samples)."""
        if start < 0 or start >= self.n_traces:
            raise SegyError(f'Trace index {start} out of range (0..{self.n_traces - 1})')
        stop = min(self.n_traces, start + max(1, count))
        with self.lock:
            data = np.asarray(self._f.trace.raw[start:stop], dtype=np.float32)
        data = data.reshape(stop - start, self.n_samples)
        np.nan_to_num(data, copy=False, nan=0.0, posinf=0.0, neginf=0.0)
        return data

    def close(self):
        with self.lock:
            if self._f is not None:
                self._f.close()
                self._f = None


# ---------------------------------------------------------------------- cache
_cache_lock = threading.Lock()
_cache: 'OrderedDict[tuple, SegyFile]' = OrderedDict()
_CACHE_SIZE = 16


def open_segy(path: str) -> SegyFile:
    """Open a SEG-Y file, reusing a cached instance while the file is unchanged."""
    stat = os.stat(path)
    key = (os.path.abspath(path), stat.st_mtime_ns, stat.st_size)
    with _cache_lock:
        segy = _cache.get(key)
        if segy is not None:
            _cache.move_to_end(key)
            return segy
    segy = SegyFile(path)
    with _cache_lock:
        _cache[key] = segy
        while len(_cache) > _CACHE_SIZE:
            _, old = _cache.popitem(last=False)
            old.close()
    return segy


# ---------------------------------------------------------------------- gathers
def plan_gathers(segy: SegyFile, gather_by: str | None = 'auto', max_traces: int = 480) -> list[dict]:
    """Split a file into labeling units (tasks).

    * 'auto': first of field_record / cdp / inline / energy_source_point that forms runs of 2+ traces;
      otherwise fixed chunks.
    * a header name (or alias such as ffid, cmp, iline): runs of equal consecutive values.
    * 'none': fixed chunks of `max_traces` traces.

    Runs longer than `max_traces` are split further to keep the viewer responsive.
    """
    max_traces = max(1, int(max_traces))
    n = segy.n_traces
    key = None
    mode = str(gather_by or 'none').strip().lower()
    if mode == 'auto':
        for candidate in GATHER_KEYS:
            values = segy.header(candidate)
            changes = int(np.count_nonzero(np.diff(values))) if n > 1 else 0
            if np.any(values != 0) and 0 < changes and n / (changes + 1) >= 2:
                key = candidate
                break
    elif mode not in ('none', 'chunk', 'chunks', 'false', '0', ''):
        key = normalize_header_name(mode)

    units = []
    if key:
        values = segy.header(key)
        boundaries = np.flatnonzero(np.diff(values)) + 1
        starts = np.concatenate([[0], boundaries]).astype(int)
        stops = np.concatenate([boundaries, [n]]).astype(int)
        for s, e in zip(starts.tolist(), stops.tolist()):
            parts = list(range(s, e, max_traces))
            for i, ps in enumerate(parts):
                unit = {
                    'trace_start': ps,
                    'trace_count': min(e, ps + max_traces) - ps,
                    'gather_key': key,
                    'gather_value': int(values[s]),
                }
                if len(parts) > 1:
                    unit['gather_part'] = f'{i + 1}/{len(parts)}'
                units.append(unit)
    else:
        for s in range(0, n, max_traces):
            units.append({'trace_start': s, 'trace_count': min(max_traces, n - s)})
    return units
