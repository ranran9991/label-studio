"""Directories of small sequential SEG-Y files, named <YY><MM><DD><HH><MM><SS>.SGY, labeled as continuous records.

Files are ordered by the timestamp in their name. Consecutive files whose start times follow on from each other
(previous start + previous duration, within the 1 s resolution of the names) and that share trace count and sample
interval form a continuous segment. Each task covers `filesPerTask` consecutive files of one segment, stitched
together along time, and at most `tracesPerTask` traces.
"""

from __future__ import annotations

import os
import re
from dataclasses import dataclass
from datetime import datetime, timedelta

import numpy as np
from django.conf import settings

from .reader import SegyError, SegyFile, open_segy

FILENAME_RE = re.compile(r'^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})\.(sgy|segy)$', re.IGNORECASE)
# file names have 1 s resolution
GAP_TOLERANCE_S = 1.0
# largest stitched window served in one request (float32 values), ~256 MB
MAX_WINDOW_VALUES = 64_000_000


class SeriesError(Exception):
    pass


def parse_timestamp(name: str) -> datetime | None:
    """Start time encoded in a file name like 240301120000.SGY (YYMMDDHHMMSS), or None."""
    m = FILENAME_RE.match(name)
    if not m:
        return None
    yy, mo, dd, hh, mi, ss = (int(g) for g in m.groups()[:6])
    try:
        return datetime(2000 + yy, mo, dd, hh, mi, ss)
    except ValueError:
        return None


def directory_root() -> str | None:
    """Directory that server-side SEG-Y directories must live under, or None when the feature is disabled.

    SEGY_DIRECTORY_ROOT wins; otherwise Label Studio's local-files root is used when local file serving is enabled.
    """
    root = getattr(settings, 'SEGY_DIRECTORY_ROOT', None)
    if not root and getattr(settings, 'LOCAL_FILES_SERVING_ENABLED', False):
        root = settings.LOCAL_FILES_DOCUMENT_ROOT
    return os.path.realpath(os.path.expanduser(root)) if root else None


def resolve_directory(path: str, root: str | None) -> str:
    """Absolute real path of `path`, which must be an existing directory under `root` (if root is given)."""
    if not path or not str(path).strip():
        raise SeriesError('Enter the path of a directory on the server')
    real = os.path.realpath(os.path.expanduser(str(path).strip()))
    if root is not None and os.path.commonpath([real, root]) != root:
        raise SeriesError(f'Directory must be inside {root} (set SEGY_DIRECTORY_ROOT to change this)')
    if not os.path.isdir(real):
        raise SeriesError(f'Not a directory: {path}')
    return real


@dataclass
class SeriesFile:
    name: str
    start: datetime
    n_traces: int
    n_samples: int
    dt_ms: float

    @property
    def duration_s(self) -> float:
        return self.n_samples * self.dt_ms / 1000.0

    def as_dict(self) -> dict:
        return {
            'name': self.name,
            'start': self.start.isoformat(),
            'n_traces': self.n_traces,
            'n_samples': self.n_samples,
            'dt_ms': self.dt_ms,
        }

    @classmethod
    def from_dict(cls, d: dict) -> 'SeriesFile':
        return cls(
            d['name'],
            datetime.fromisoformat(d['start']),
            d['n_traces'],
            d['n_samples'],
            d['dt_ms'],
        )


def scan_directory(directory: str) -> tuple[list[SeriesFile], list[dict]]:
    """Read the timestamped SEG-Y files of a directory (not recursive), sorted by time.

    Returns (files, skipped) where skipped lists {name, reason} for SEG-Y files that cannot be used.
    """
    files, skipped = [], []
    for name in sorted(os.listdir(directory)):
        path = os.path.join(directory, name)
        if not os.path.isfile(path) or not name.lower().endswith(('.sgy', '.segy')):
            continue
        start = parse_timestamp(name)
        if start is None:
            skipped.append({'name': name, 'reason': 'name is not a YYMMDDHHMMSS timestamp'})
            continue
        try:
            # opened directly (not through the cache) so that scanning thousands of files does not evict it
            segy = SegyFile(path)
        except (SegyError, OSError) as exc:
            skipped.append({'name': name, 'reason': str(exc)})
            continue
        try:
            files.append(SeriesFile(name, start, segy.n_traces, segy.n_samples, segy.dt_ms))
        finally:
            segy.close()
    files.sort(key=lambda f: (f.start, f.name))
    return files, skipped


def split_segments(files: list[SeriesFile]) -> list[list[int]]:
    """Group file indices into continuous runs (no time gap, same trace count and sample interval)."""
    segments: list[list[int]] = []
    for i, f in enumerate(files):
        if segments:
            p = files[segments[-1][-1]]
            expected = p.start + timedelta(seconds=p.duration_s)
            gap = abs((f.start - expected).total_seconds())
            if gap <= GAP_TOLERANCE_S and f.n_traces == p.n_traces and abs(f.dt_ms - p.dt_ms) < 1e-9:
                segments[-1].append(i)
                continue
        segments.append([i])
    return segments


def plan_units(files: list[SeriesFile], files_per_task: int, traces_per_task: int) -> list[dict]:
    """Task units: {first, count, trace_start, trace_count, segment} over the continuous segments."""
    files_per_task = max(1, int(files_per_task))
    traces_per_task = max(1, int(traces_per_task))
    units = []
    for seg_index, segment in enumerate(split_segments(files)):
        for k in range(0, len(segment), files_per_task):
            group = segment[k : k + files_per_task]
            n_traces = files[group[0]].n_traces
            for t in range(0, n_traces, traces_per_task):
                units.append(
                    {
                        'first': group[0],
                        'count': len(group),
                        'trace_start': t,
                        'trace_count': min(traces_per_task, n_traces - t),
                        'segment': seg_index,
                    }
                )
    return units


def summarize(files: list[SeriesFile], skipped: list[dict], units: list[dict]) -> dict:
    """JSON description of a scanned directory, for previews and import responses."""
    segments = []
    for seg in split_segments(files):
        a, b = files[seg[0]], files[seg[-1]]
        segments.append(
            {
                'start': a.start.isoformat(),
                'end': (b.start + timedelta(seconds=b.duration_s)).isoformat(timespec='milliseconds'),
                'file_count': len(seg),
                'first_file': a.name,
                'last_file': b.name,
            }
        )
    first = files[0] if files else None
    return {
        'file_count': len(files),
        'task_count': len(units),
        'segments': segments,
        'skipped': skipped,
        'n_traces': first.n_traces if first else 0,
        'dt_ms': first.dt_ms if first else 0,
        'total_seconds': round(sum(f.duration_s for f in files), 3),
    }


def window_files(files: list[dict], first: int, count: int) -> list[SeriesFile]:
    if first < 0 or count < 1 or first + count > len(files):
        raise SeriesError(f'File window {first}+{count} out of range (0..{len(files)})')
    return [SeriesFile.from_dict(d) for d in files[first : first + count]]


def stitch(parts: list[tuple[str, 'SegyFile']], trace_start: int, trace_count: int):
    """Stitch traces [trace_start, trace_start+trace_count) of consecutive open files along time.

    `parts` is [(name, SegyFile)]; all files must have the same trace count and sample interval.
    Returns (data [n, sum of samples], boundaries [{time_ms, name}]).
    """
    first = parts[0][1]
    for name, segy in parts[1:]:
        if segy.n_traces != first.n_traces or abs(segy.dt_ms - first.dt_ms) > 1e-9:
            raise SeriesError(
                f'{name} does not match {parts[0][0]}: {segy.n_traces} traces at {segy.dt_ms} ms '
                f'vs {first.n_traces} at {first.dt_ms} ms'
            )
    total = sum(segy.n_samples for _, segy in parts)
    n = max(0, min(trace_count, first.n_traces - trace_start))
    if trace_start < 0 or n < 1:
        raise SeriesError(f'Trace window {trace_start}+{trace_count} out of range (0..{first.n_traces - 1})')
    if n * total > MAX_WINDOW_VALUES:
        raise SeriesError('Requested window is too large: use fewer files or traces per task')
    out = np.empty((n, total), dtype=np.float32)
    boundaries = []
    pos = 0
    for name, segy in parts:
        out[:, pos : pos + segy.n_samples] = segy.traces(trace_start, n)
        boundaries.append({'time_ms': pos * first.dt_ms, 'name': name})
        pos += segy.n_samples
    return out, boundaries


def read_window(directory: str, files: list[SeriesFile], trace_start: int, trace_count: int):
    """Stitch a window of an imported directory. Returns (data, boundaries, SegyFile of the first file)."""
    parts = []
    for f in files:
        segy = open_segy(os.path.join(directory, f.name))
        if segy.n_traces != files[0].n_traces or segy.n_samples != f.n_samples:
            raise SeriesError(f'{f.name} changed since it was imported')
        parts.append((f.name, segy))
    data, boundaries = stitch(parts, trace_start, trace_count)
    return data, boundaries, parts[0][1]
