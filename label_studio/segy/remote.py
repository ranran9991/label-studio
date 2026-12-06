"""SEG-Y files referenced by task data: cloud storage URIs (s3://, gs://, azure-blob://) or local storage files.

A task JSON synced from a storage (or imported) can point at its SEG-Y data the way an image task points at an
image:

    {"data": {"seismic": "s3://bucket/survey/shot_0001.sgy"}}
    {"data": {"seismic": ["s3://bucket/run1/240301120000.SGY", "s3://bucket/run1/240301120020.SGY"]}}

A list holds consecutive files that are stitched along time. When the editor asks for a task, the reference is
replaced by `/api/segy/tasks/<id>/traces?field=<field>` (see `Task.resolve_uris`), and that endpoint reads the
files server side: cloud objects through the project's import storage (same access rules as Label Studio's file
proxy), downloaded once into a local cache; local storage files in place.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import threading
import time
from dataclasses import dataclass
from functools import lru_cache
from urllib.parse import parse_qs, unquote, urlparse

from django.conf import settings
from lxml import etree

logger = logging.getLogger(__name__)

SEGY_SUFFIXES = ('.sgy', '.segy')
LOCAL_FILES_PREFIX = '/data/local-files/'
CHUNK_SIZE = 4 * 1024 * 1024


class RemoteSegyError(Exception):
    pass


# ---------------------------------------------------------------------- recognizing references
def _uri_path(uri: str) -> str:
    """Path part of a reference: the object key, or the `d` parameter of a local storage URL."""
    if uri.startswith(LOCAL_FILES_PREFIX):
        return unquote(parse_qs(urlparse(uri).query).get('d', [''])[0])
    return unquote(urlparse(uri).path)


def is_storage_uri(uri) -> bool:
    if not isinstance(uri, str):
        return False
    if uri.startswith(LOCAL_FILES_PREFIX):
        return True
    scheme = urlparse(uri).scheme
    return bool(scheme) and scheme not in ('http', 'https', 'data', 'file')


def is_segy_reference(value) -> bool:
    """A storage URI of a SEG-Y file, or a non-empty list of them."""
    items = value if isinstance(value, list) else [value]
    return bool(items) and all(is_storage_uri(v) and _uri_path(v).lower().endswith(SEGY_SUFFIXES) for v in items)


def reference_names(value) -> list[str]:
    items = value if isinstance(value, list) else [value]
    return [os.path.basename(_uri_path(v)) for v in items if isinstance(v, str)]


@lru_cache(maxsize=256)
def seismic_fields(label_config: str | None) -> tuple[str, ...]:
    """Task data fields used by <Seismic value="$field"> tags of a labeling config."""
    if not label_config or 'seismic' not in label_config.lower():
        return ()
    try:
        xml = etree.fromstring(label_config.encode('utf-8'))
    except etree.XMLSyntaxError:
        return ()
    fields = []
    for el in xml.iter():
        if isinstance(el.tag, str) and el.tag.lower() == 'seismic':
            value = next((v for k, v in el.attrib.items() if k.lower() == 'value'), '')
            if value.startswith('$') and len(value) > 1:
                fields.append(value[1:])
    return tuple(fields)


def task_traces_url(task_id: int, field: str) -> str:
    prefix = (settings.FORCE_SCRIPT_NAME or '').rstrip('/')
    return f'{prefix}/api/segy/tasks/{task_id}/traces?field={field}'


def rewrite_task_data(task, task_data: dict) -> set[str]:
    """Point SEG-Y references of Seismic fields at the task traces endpoint. Returns the rewritten fields."""
    done = set()
    for field in seismic_fields(task.project.label_config):
        if field in task_data and is_segy_reference(task_data[field]):
            _describe_for_editor(task_data, task_data[field])
            task_data[field] = task_traces_url(task.id, field)
            done.add(field)
    return done


def _describe_for_editor(task_data: dict, value) -> None:
    """Fill `segy_file` and `gather` (used by the Seismic templates' header) when the task JSON has none."""
    from .series import parse_timestamp

    names = reference_names(value)
    task_data.setdefault('segy_file', names[0] if len(names) == 1 else f'{names[0]} … {names[-1]}')
    if 'gather' not in task_data:
        start = parse_timestamp(names[0])
        parts = [f'{start:%Y-%m-%d %H:%M:%S}'] if start else []
        if len(names) > 1:
            parts.append(f'{len(names)} files')
        if task_data.get('trace_count'):
            first = int(task_data.get('trace_start') or 0)
            parts.append(f'traces {first}-{first + int(task_data["trace_count"]) - 1}')
        task_data['gather'] = ' · '.join(parts) or 'all traces'


# ---------------------------------------------------------------------- reading
@dataclass
class LocalCopy:
    name: str
    path: str


def _local_storage_path(uri: str, task) -> str:
    """Absolute path of a /data/local-files/?d=... URI, if a local storage of the task's project covers it."""
    from io_storages.localfiles.functions import build_local_files_path, is_within_storage
    from io_storages.localfiles.models import LocalFilesImportStorage

    if not settings.LOCAL_FILES_SERVING_ENABLED:
        raise RemoteSegyError('Local file serving is disabled (LOCAL_FILES_SERVING_ENABLED)')
    try:
        path = build_local_files_path(_uri_path(uri))
    except Exception:
        raise RemoteSegyError(f'Invalid local file path: {uri}')
    directory = os.path.normpath(os.path.dirname(path))
    storages = LocalFilesImportStorage.objects.filter(project=task.project)
    if not any(is_within_storage(directory, s.path) for s in storages):
        raise RemoteSegyError(f'No local storage of this project covers {uri}')
    if not os.path.isfile(path):
        raise RemoteSegyError(f'File not found: {uri}')
    return path


def cache_dir() -> str:
    path = getattr(settings, 'SEGY_CACHE_DIR', None) or os.path.join(settings.BASE_DATA_DIR, 'segy_cache')
    os.makedirs(path, exist_ok=True)
    return path


_locks_guard = threading.Lock()
_locks: dict[str, threading.Lock] = {}


def _lock_for(key: str) -> threading.Lock:
    with _locks_guard:
        return _locks.setdefault(key, threading.Lock())


def _cache_paths(uri: str) -> tuple[str, str]:
    digest = hashlib.sha256(uri.encode()).hexdigest()[:32]
    base = os.path.join(cache_dir(), f'{digest}-{os.path.basename(_uri_path(uri))[-80:]}')
    return base, base + '.json'


def _cache_fresh(path: str) -> bool:
    if not os.path.isfile(path):
        return False
    ttl_hours = float(getattr(settings, 'SEGY_CACHE_TTL_HOURS', 24) or 0)
    return ttl_hours <= 0 or time.time() - os.path.getmtime(path) < ttl_hours * 3600


def _download(storage, uri: str, target: str) -> None:
    stream, _content_type, metadata = storage.get_bytes_stream(uri)
    if stream is None:
        raise RemoteSegyError(f'Unable to read {uri} from {storage}')
    tmp = f'{target}.part-{os.getpid()}-{threading.get_ident()}'
    try:
        with open(tmp, 'wb') as fh:
            if hasattr(stream, 'iter_chunks'):
                try:
                    chunks = stream.iter_chunks(chunk_size=CHUNK_SIZE)
                except TypeError:
                    chunks = stream.iter_chunks()
                for chunk in chunks:
                    fh.write(chunk)
            else:
                while chunk := stream.read(CHUNK_SIZE):
                    fh.write(chunk)
        os.replace(tmp, target)
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)
        close = getattr(stream, 'close', None)
        if close:
            close()
    logger.info('SEG-Y cache: downloaded %s (%s bytes)', uri, metadata.get('ContentLength'))


def _prune_cache(keep: set[str]) -> None:
    """Drop the least recently used cache files above SEGY_CACHE_MAX_GB."""
    max_bytes = float(getattr(settings, 'SEGY_CACHE_MAX_GB', 20) or 0) * 1024**3
    if max_bytes <= 0:
        return
    root = cache_dir()
    entries = []
    for name in os.listdir(root):
        path = os.path.join(root, name)
        if name.endswith('.json') or '.part-' in name or not os.path.isfile(path):
            continue
        st = os.stat(path)
        entries.append((st.st_atime, st.st_size, path))
    total = sum(e[1] for e in entries)
    for _atime, size, path in sorted(entries):
        if total <= max_bytes:
            break
        if path in keep:
            continue
        for p in (path, path + '.json'):
            try:
                os.remove(p)
            except OSError:
                pass
        total -= size


def fetch(task, uri: str) -> LocalCopy:
    """A local file with the content of `uri` (a reference found in the task data)."""
    name = os.path.basename(_uri_path(uri))
    if uri.startswith(LOCAL_FILES_PREFIX):
        return LocalCopy(name, _local_storage_path(uri, task))

    from io_storages.functions import resolve_import_storage_for_request

    storage = resolve_import_storage_for_request(uri, task)
    if storage is None or not hasattr(storage, 'get_bytes_stream'):
        raise RemoteSegyError(f'No storage of this project can read {uri}')
    path, meta_path = _cache_paths(uri)
    with _lock_for(path):
        if not _cache_fresh(path):
            _download(storage, uri, path)
            if os.path.exists(meta_path):
                os.remove(meta_path)
    os.utime(path, None)  # mark as recently used for pruning and TTL
    _prune_cache(keep={path})
    return LocalCopy(name, path)


def fetch_all(task, value) -> list[LocalCopy]:
    items = value if isinstance(value, list) else [value]
    if not items:
        raise RemoteSegyError('No SEG-Y files referenced')
    return [fetch(task, uri) for uri in items]


def cached_file_info(task, value) -> list[dict] | None:
    """{name, n_samples, dt_ms} for every referenced file, without downloading anything (None if unknown).

    Used by the picks export to map task times to files; information is recorded when traces are served.
    """
    out = []
    for uri in value if isinstance(value, list) else [value]:
        name = os.path.basename(_uri_path(uri))
        if uri.startswith(LOCAL_FILES_PREFIX):
            try:
                from .reader import open_segy

                segy = open_segy(_local_storage_path(uri, task))
                out.append({'name': name, 'n_samples': segy.n_samples, 'dt_ms': segy.dt_ms})
                continue
            except Exception:
                return None
        _, meta_path = _cache_paths(uri)
        try:
            with open(meta_path) as fh:
                out.append(json.load(fh))
        except (OSError, ValueError):
            return None
    return out


def remember_file_info(uri: str, info: dict) -> None:
    if uri.startswith(LOCAL_FILES_PREFIX):
        return
    _, meta_path = _cache_paths(uri)
    if not os.path.exists(meta_path):
        try:
            with open(meta_path, 'w') as fh:
                json.dump(info, fh)
        except OSError:
            pass
