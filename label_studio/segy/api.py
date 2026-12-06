"""SEG-Y HTTP endpoints: trace slices for the <Seismic> tag, file info, sample data and pick export."""

from __future__ import annotations

import csv
import io
import logging

from data_import.models import FileUpload
from django.http import HttpResponse
from django.shortcuts import get_object_or_404
from drf_spectacular.utils import extend_schema
from projects.models import Project
from rest_framework import status
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response
from rest_framework.views import APIView

from . import payload
from .importer import import_directory
from .models import SegySeries
from .reader import PAYLOAD_HEADERS, SegyError, open_segy
from .remote import RemoteSegyError, fetch_all, is_segy_reference, remember_file_info
from .series import (
    SeriesError,
    directory_root,
    parse_timestamp,
    read_window,
    resolve_directory,
    stitch,
    window_files,
)
from .synthetic import shot_gather

logger = logging.getLogger(__name__)

MAX_TRACES_PER_REQUEST = 5000


def _int_param(request, name, default, minimum=0):
    try:
        return max(minimum, int(request.GET.get(name, default)))
    except (TypeError, ValueError):
        return default


def _get_segy_upload(request, pk):
    file_upload = get_object_or_404(FileUpload, pk=pk)
    if not file_upload.has_permission(request.user):
        return None, Response(status=status.HTTP_403_FORBIDDEN)
    try:
        return open_segy(file_upload.file.path), None
    except (SegyError, OSError) as exc:
        return None, Response(
            {'detail': f'Unable to read SEG-Y file: {exc}'},
            status=status.HTTP_400_BAD_REQUEST,
        )


def _binary_response(data, meta):
    response = HttpResponse(payload.encode(data, meta), content_type='application/octet-stream')
    response['Cache-Control'] = 'private, max-age=3600'
    return response


@extend_schema(exclude=True)
class SegyTracesAPI(APIView):
    """Binary slice of traces of an uploaded SEG-Y file (SGYL payload, see segy/payload.py)."""

    permission_classes = (IsAuthenticated,)

    def get(self, request, pk):
        segy, error = _get_segy_upload(request, pk)
        if error:
            return error
        start = _int_param(request, 'start', 0)
        count = min(_int_param(request, 'count', segy.n_traces, 1), MAX_TRACES_PER_REQUEST)
        try:
            data = segy.traces(start, count)
        except SegyError as exc:
            return Response({'detail': str(exc)}, status=status.HTTP_400_BAD_REQUEST)
        stop = start + data.shape[0]
        headers = {name: segy.header(name, start, stop).tolist() for name in PAYLOAD_HEADERS}
        headers['trace_index'] = list(range(start, stop))
        meta = {
            'dt_ms': segy.dt_ms,
            't0_ms': segy.t0_ms,
            'trace_start': start,
            'total_traces': segy.n_traces,
            'format': segy.format_code,
            'headers': headers,
        }
        return _binary_response(data, meta)


@extend_schema(exclude=True)
class SegyInfoAPI(APIView):
    """JSON description of an uploaded SEG-Y file: textual/binary headers, sizes, sampling."""

    permission_classes = (IsAuthenticated,)

    def get(self, request, pk):
        segy, error = _get_segy_upload(request, pk)
        if error:
            return error
        return Response(segy.info())


@extend_schema(exclude=True)
class SegySampleAPI(APIView):
    """Synthetic shot gather used for labeling-config previews."""

    permission_classes = (IsAuthenticated,)

    def get(self, request):
        n_traces = min(_int_param(request, 'traces', 96, 2), 1000)
        n_samples = min(_int_param(request, 'samples', 1000, 16), 20000)
        dt = 2.0
        data, offsets, _ = shot_gather(n_traces=n_traces, n_samples=n_samples, dt_ms=dt)
        meta = {
            'dt_ms': dt,
            't0_ms': 0.0,
            'trace_start': 0,
            'total_traces': n_traces,
            'headers': {
                'field_record': [1001] * n_traces,
                'trace_number': list(range(1, n_traces + 1)),
                'offset': offsets.tolist(),
                'trace_index': list(range(n_traces)),
            },
        }
        return _binary_response(data, meta)


@extend_schema(exclude=True)
class SegySeriesTracesAPI(APIView):
    """Binary payload of consecutive files of an imported SEG-Y directory, stitched along time."""

    permission_classes = (IsAuthenticated,)

    def get(self, request, pk):
        series = get_object_or_404(SegySeries.objects.select_related('project'), pk=pk)
        if not series.has_permission(request.user):
            return Response(status=status.HTTP_403_FORBIDDEN)
        first = _int_param(request, 'first', 0)
        count = _int_param(request, 'files', 1, 1)
        start = _int_param(request, 'start', 0)
        trace_count = min(
            _int_param(request, 'count', MAX_TRACES_PER_REQUEST, 1),
            MAX_TRACES_PER_REQUEST,
        )
        try:
            files = window_files(series.files, first, count)
            data, boundaries, segy = read_window(series.directory, files, start, trace_count)
        except (SeriesError, SegyError, OSError) as exc:
            return Response(
                {'detail': f'Unable to read SEG-Y files: {exc}'},
                status=status.HTTP_400_BAD_REQUEST,
            )
        stop = start + data.shape[0]
        headers = {name: segy.header(name, start, stop).tolist() for name in PAYLOAD_HEADERS}
        headers['trace_index'] = list(range(start, stop))
        meta = {
            'dt_ms': files[0].dt_ms,
            't0_ms': 0.0,
            'trace_start': start,
            'total_traces': files[0].n_traces,
            'format': segy.format_code,
            'start_time': files[0].start.isoformat(),
            'file_boundaries': boundaries,
            'headers': headers,
        }
        return _binary_response(data, meta)


@extend_schema(exclude=True)
class SegyTaskTracesAPI(APIView):
    """Traces of the SEG-Y file(s) a task references by storage URI (e.g. tasks synced from cloud storage).

    `field` names the task data field; its value is one URI or a list of consecutive files stitched along time.
    `start`/`count` default to the task's `trace_start`/`trace_count`, or all traces.
    """

    permission_classes = (IsAuthenticated,)

    def get(self, request, pk):
        from tasks.models import Task

        task = get_object_or_404(Task.objects.select_related('project'), pk=pk)
        if not task.has_permission(request.user):
            return Response(status=status.HTTP_403_FORBIDDEN)
        field = request.GET.get('field') or ''
        data = task.data or {}
        value = data.get(field)
        if not is_segy_reference(value):
            return Response(
                {'detail': f'Task field "{field}" does not reference SEG-Y files in a storage'},
                status=status.HTTP_400_BAD_REQUEST,
            )
        uris = value if isinstance(value, list) else [value]
        try:
            copies = fetch_all(task, uris)
            parts = [(c.name, open_segy(c.path)) for c in copies]
            for uri, (name, segy) in zip(uris, parts):
                remember_file_info(uri, {'name': name, 'n_samples': segy.n_samples, 'dt_ms': segy.dt_ms})
            start = _int_param(request, 'start', data.get('trace_start') or 0)
            default_count = data.get('trace_count') or parts[0][1].n_traces
            count = min(_int_param(request, 'count', default_count, 1), MAX_TRACES_PER_REQUEST)
            traces, boundaries = stitch(parts, start, count)
        except (RemoteSegyError, SeriesError, SegyError, OSError) as exc:
            logger.warning('SEG-Y task %s field %s: %s', task.id, field, exc)
            return Response({'detail': f'Unable to read SEG-Y data: {exc}'}, status=status.HTTP_400_BAD_REQUEST)
        first = parts[0][1]
        stop = start + traces.shape[0]
        headers = {name: first.header(name, start, stop).tolist() for name in PAYLOAD_HEADERS}
        headers['trace_index'] = list(range(start, stop))
        meta = {
            'dt_ms': first.dt_ms,
            't0_ms': first.t0_ms if len(parts) == 1 else 0.0,
            'trace_start': start,
            'total_traces': first.n_traces,
            'format': first.format_code,
            'headers': headers,
        }
        start_time = parse_timestamp(parts[0][0])
        if start_time is not None:
            meta['start_time'] = start_time.isoformat()
        if len(parts) > 1:
            meta['file_boundaries'] = boundaries
        return _binary_response(traces, meta)


@extend_schema(exclude=True)
class SegyDirectoryImportAPI(APIView):
    """Import a server-side directory of sequential SEG-Y files named YYMMDDHHMMSS.SGY.

    POST {"path": "/data/run1", "files_per_task": 3, "commit": false} previews the import; commit=true creates tasks.
    """

    permission_classes = (IsAuthenticated,)

    def post(self, request, pk):
        project = get_object_or_404(Project, pk=pk)
        if not project.has_permission(request.user):
            return Response(status=status.HTTP_403_FORBIDDEN)
        root = directory_root()
        if root is None:
            return Response(
                {
                    'detail': 'Importing SEG-Y directories is disabled. Set SEGY_DIRECTORY_ROOT (or '
                    'LOCAL_FILES_SERVING_ENABLED=true and LOCAL_FILES_DOCUMENT_ROOT) to the folder that holds them.'
                },
                status=status.HTTP_400_BAD_REQUEST,
            )
        commit = str(request.data.get('commit', True)).lower() in ('1', 'true', 'yes')
        try:
            files_per_task = request.data.get('files_per_task') or None
            files_per_task = int(files_per_task) if files_per_task is not None else None
            directory = resolve_directory(request.data.get('path'), root)
            summary = import_directory(project, request.user, directory, files_per_task, commit=commit)
        except (SeriesError, ValueError, TypeError) as exc:
            return Response({'detail': str(exc)}, status=status.HTTP_400_BAD_REQUEST)
        return Response(summary, status=status.HTTP_201_CREATED if commit else status.HTTP_200_OK)


PICK_COLUMNS = [
    'task_id',
    'annotation_id',
    'annotator',
    'segy_file',
    'gather',
    'region_id',
    'label',
    'kind',
    'trace',
    'trace_index',
    'time_ms',
    'trace_end',
    'trace_index_end',
    'time_end_ms',
    'file',
    'file_time_ms',
    'abs_time',
]


def _storage_reference_info(task, fields):
    """segy_file / start_time / files offsets for a task whose Seismic field references storage files."""
    from .remote import cached_file_info, reference_names

    data = task.data or {}
    for field in fields:
        value = data.get(field)
        if not is_segy_reference(value):
            continue
        names = reference_names(value)
        info = {'segy_file': names[0] if len(names) == 1 else f'{names[0]} … {names[-1]}'}
        start = parse_timestamp(names[0])
        if start is not None:
            info['start_time'] = start.isoformat()
        if len(names) > 1:
            described = cached_file_info(task, value)
            if described:
                offsets, pos = [], 0.0
                for d in described:
                    offsets.append({'name': d['name'], 'offset_ms': pos})
                    pos += d['n_samples'] * d['dt_ms']
                info['files'] = offsets
        return info
    return {}


def _time_locator(data):
    """For multi-file / timestamped tasks: map task time (ms) to (file, time in file, absolute ISO time)."""
    from datetime import datetime, timedelta

    files = data.get('files') or []
    try:
        start = datetime.fromisoformat(data['start_time']) if data.get('start_time') else None
    except (TypeError, ValueError):
        start = None

    def locate(time_ms):
        if time_ms is None:
            return {}
        t = float(time_ms)
        out = {}
        if files:
            current = files[0]
            for f in files:
                if f.get('offset_ms', 0) <= t:
                    current = f
            out['file'] = current.get('name', '')
            out['file_time_ms'] = round(t - float(current.get('offset_ms', 0)), 3)
        if start is not None:
            out['abs_time'] = (start + timedelta(milliseconds=t)).isoformat(timespec='milliseconds')
        return out

    return locate


def iter_pick_rows(project, include_predictions=False):
    """Flatten seismic regions of all annotations of a project into CSV rows."""
    from tasks.models import Annotation, Prediction

    from .remote import seismic_fields

    fields = seismic_fields(project.label_config)
    reference_info = {}

    def rows_for(item, annotator):
        task = item.task
        data = task.data or {}
        if task.id not in reference_info:
            reference_info[task.id] = _storage_reference_info(task, fields)
        if reference_info[task.id]:
            data = {**reference_info[task.id], **data}
        offset = int(data.get('trace_start') or 0)
        locate = _time_locator(data)
        for result in item.result or []:
            if result.get('type') != 'seismiclabels':
                continue
            value = result.get('value') or {}
            labels = value.get('seismiclabels') or ['']
            base = {
                'task_id': task.id,
                'annotation_id': item.id,
                'annotator': annotator,
                'segy_file': data.get('segy_file', ''),
                'gather': data.get('gather', ''),
                'region_id': result.get('id', ''),
                'label': '|'.join(labels),
                'kind': value.get('kind', ''),
            }
            kind = value.get('kind')
            if kind == 'pick':
                yield {
                    **base,
                    'trace': value.get('trace'),
                    'trace_index': offset + int(value.get('trace', 0)),
                    'time_ms': value.get('time'),
                    **locate(value.get('time')),
                }
            elif kind == 'horizon':
                for p in value.get('picks') or []:
                    yield {
                        **base,
                        'trace': p.get('trace'),
                        'trace_index': offset + int(p.get('trace', 0)),
                        'time_ms': p.get('time'),
                        **locate(p.get('time')),
                    }
            elif kind == 'box':
                yield {
                    **base,
                    'trace': value.get('trace_start'),
                    'trace_index': offset + int(value.get('trace_start', 0)),
                    'time_ms': value.get('time_start'),
                    'trace_end': value.get('trace_end'),
                    'trace_index_end': offset + int(value.get('trace_end', 0)),
                    'time_end_ms': value.get('time_end'),
                    **locate(value.get('time_start')),
                }

    annotations = (
        Annotation.objects.filter(project=project, was_cancelled=False)
        .select_related('task', 'completed_by')
        .order_by('task_id', 'id')
    )
    for annotation in annotations.iterator():
        annotator = getattr(annotation.completed_by, 'email', '') if annotation.completed_by else ''
        yield from rows_for(annotation, annotator)
    if include_predictions:
        for prediction in Prediction.objects.filter(project=project).select_related('task').iterator():
            yield from rows_for(prediction, f'model:{prediction.model_version or ""}')


@extend_schema(exclude=True)
class SegyPicksExportAPI(APIView):
    """CSV of all seismic picks / horizons / boxes of a project, one row per picked trace."""

    permission_classes = (IsAuthenticated,)

    def get(self, request, pk):
        project = get_object_or_404(Project, pk=pk)
        if not project.has_permission(request.user):
            return Response(status=status.HTTP_403_FORBIDDEN)
        include_predictions = request.GET.get('predictions') in ('1', 'true', 'yes')
        buf = io.StringIO()
        writer = csv.DictWriter(buf, fieldnames=PICK_COLUMNS, extrasaction='ignore')
        writer.writeheader()
        for row in iter_pick_rows(project, include_predictions):
            writer.writerow({k: ('' if v is None else v) for k, v in row.items()})
        response = HttpResponse(buf.getvalue(), content_type='text/csv')
        response['Content-Disposition'] = f'attachment; filename="project-{project.id}-seismic-picks.csv"'
        return response
