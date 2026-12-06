"""Compact binary transport for seismic traces ("SGYL" payload).

Layout (all little-endian):
    bytes 0..3   magic b'SGYL'
    bytes 4..7   uint32 format version (1)
    bytes 8..11  uint32 length N of the JSON metadata block
    bytes 12..   N bytes of UTF-8 JSON metadata, padded with spaces to a multiple of 4
    then         float32[n_traces * n_samples] amplitudes, trace-major

The JSON metadata contains at least n_traces, n_samples, dt_ms and t0_ms, plus optional
per-trace header arrays under "headers". It is parsed by the <Seismic> tag in the editor.
"""

from __future__ import annotations

import json
import struct

import numpy as np

MAGIC = b'SGYL'
VERSION = 1


def encode(data: np.ndarray, meta: dict) -> bytes:
    data = np.ascontiguousarray(data, dtype='<f4')
    meta = dict(meta)
    meta['n_traces'] = int(data.shape[0])
    meta['n_samples'] = int(data.shape[1]) if data.ndim == 2 else 0
    blob = json.dumps(meta, separators=(',', ':'), default=_json_default).encode('utf-8')
    pad = (-(12 + len(blob))) % 4
    blob += b' ' * pad
    return MAGIC + struct.pack('<II', VERSION, len(blob)) + blob + data.tobytes()


def decode(buf: bytes) -> tuple[np.ndarray, dict]:
    if buf[:4] != MAGIC:
        raise ValueError('Not an SGYL payload')
    _, n = struct.unpack('<II', buf[4:12])
    meta = json.loads(buf[12 : 12 + n].decode('utf-8'))
    data = np.frombuffer(buf, dtype='<f4', offset=12 + n).reshape(meta['n_traces'], meta['n_samples'])
    return data, meta


def _json_default(value):
    if isinstance(value, np.integer):
        return int(value)
    if isinstance(value, np.floating):
        return float(value)
    if isinstance(value, np.ndarray):
        return value.tolist()
    raise TypeError(f'Not serializable: {type(value)}')
