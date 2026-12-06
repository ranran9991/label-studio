"""Turn uploaded SEG-Y files into Label Studio tasks (one task per gather / chunk of traces)."""

from __future__ import annotations

import logging
from dataclasses import dataclass
from urllib.parse import urlencode

from django.conf import settings
from lxml import etree

from .reader import open_segy, plan_gathers

logger = logging.getLogger(__name__)

SEGY_EXTENSIONS = ('.sgy', '.segy')
DEFAULT_TRACES_PER_TASK = 480


@dataclass
class SeismicImportOptions:
    data_key: str
    gather_by: str = 'auto'
    traces_per_task: int = DEFAULT_TRACES_PER_TASK
    files_per_task: int = 1


def is_segy_filename(name: str) -> bool:
    return str(name).lower().endswith(SEGY_EXTENSIONS)


def _attr(el, name, default=None):
    """Case-insensitive attribute lookup."""
    lname = name.lower()
    for key, value in el.attrib.items():
        if key.lower() == lname:
            return value
    return default


def options_from_label_config(label_config: str | None) -> SeismicImportOptions:
    """Read import options from the first <Seismic> tag of the labeling config."""
    options = SeismicImportOptions(data_key=settings.DATA_UNDEFINED_NAME)
    if not label_config:
        return options
    try:
        xml = etree.fromstring(label_config.encode('utf-8'))
    except etree.XMLSyntaxError:
        logger.warning('Unable to parse label config while importing SEG-Y', exc_info=True)
        return options
    for el in xml.iter():
        if not isinstance(el.tag, str) or el.tag.lower() != 'seismic':
            continue
        value = _attr(el, 'value', '') or ''
        if value.startswith('$') and len(value) > 1:
            options.data_key = value[1:]
        options.gather_by = _attr(el, 'gatherBy', options.gather_by) or options.gather_by
        for attr, field in (
            ('tracesPerTask', 'traces_per_task'),
            ('filesPerTask', 'files_per_task'),
        ):
            try:
                setattr(
                    options,
                    field,
                    max(1, int(_attr(el, attr, getattr(options, field)))),
                )
            except (TypeError, ValueError):
                pass
        break
    return options


def traces_url(file_upload_id: int, start: int, count: int) -> str:
    prefix = (settings.FORCE_SCRIPT_NAME or '').rstrip('/')
    return f'{prefix}/api/segy/{file_upload_id}/traces?' + urlencode({'start': start, 'count': count})


def tasks_from_segy(file_upload) -> list[dict]:
    """Create task dicts for a FileUpload holding a SEG-Y file."""
    options = options_from_label_config(file_upload.project.label_config)
    segy = open_segy(file_upload.file.path)
    units = plan_gathers(segy, options.gather_by, options.traces_per_task)
    # uploads are stored as "<8 random chars>-<original name>"
    original_name = file_upload.file_name.split('-', 1)[-1]
    tasks = []
    for unit in units:
        start, count = unit['trace_start'], unit['trace_count']
        if unit.get('gather_key'):
            gather = f'{unit["gather_key"]}={unit["gather_value"]}'
            if unit.get('gather_part'):
                gather += f' ({unit["gather_part"]})'
        else:
            gather = f'traces {start}-{start + count - 1}'
        tasks.append(
            {
                'data': {
                    options.data_key: traces_url(file_upload.id, start, count),
                    'segy_file': original_name,
                    'gather': gather,
                    'trace_start': start,
                    'trace_count': count,
                }
            }
        )
    logger.info('SEG-Y %s: %d traces -> %d tasks', original_name, segy.n_traces, len(tasks))
    return tasks


def series_traces_url(series_id: int, first: int, count: int, start: int, trace_count: int) -> str:
    prefix = (settings.FORCE_SCRIPT_NAME or '').rstrip('/')
    query = urlencode({'first': first, 'files': count, 'start': start, 'count': trace_count})
    return f'{prefix}/api/segy/series/{series_id}/traces?{query}'


def tasks_from_series(series, units: list[dict], data_key: str) -> list[dict]:
    """Task dicts for planned units (see series.plan_units) of an imported SegySeries."""
    from datetime import datetime, timedelta

    tasks = []
    for unit in units:
        files = series.files[unit['first'] : unit['first'] + unit['count']]
        start = datetime.fromisoformat(files[0]['start'])
        offsets, pos = [], 0.0
        for f in files:
            offsets.append({'name': f['name'], 'offset_ms': round(pos, 6)})
            pos += f['n_samples'] * f['dt_ms']
        end = start + timedelta(milliseconds=pos)
        names = files[0]['name'] if len(files) == 1 else f'{files[0]["name"]} … {files[-1]["name"]}'
        span = f'{start:%Y-%m-%d %H:%M:%S} → {end:%H:%M:%S}'
        n_traces = files[0]['n_traces']
        if unit['trace_count'] < n_traces:
            span += f' · traces {unit["trace_start"]}-{unit["trace_start"] + unit["trace_count"] - 1}'
        tasks.append(
            {
                'data': {
                    data_key: series_traces_url(
                        series.id,
                        unit['first'],
                        unit['count'],
                        unit['trace_start'],
                        unit['trace_count'],
                    ),
                    'segy_file': names,
                    'gather': span,
                    'segy_directory': series.directory,
                    'start_time': start.isoformat(),
                    'files': offsets,
                    'trace_start': unit['trace_start'],
                    'trace_count': unit['trace_count'],
                }
            }
        )
    return tasks


def import_directory(
    project,
    user,
    directory: str,
    files_per_task: int | None = None,
    commit: bool = True,
) -> dict:
    """Scan a directory of timestamped SEG-Y files and (if commit) create one task per window of files.

    `directory` must already be resolved and allowed (see series.resolve_directory). Returns a summary dict.
    """
    from django.db import transaction

    from .models import SegySeries
    from .series import SeriesError, plan_units, scan_directory, summarize

    options = options_from_label_config(project.label_config)
    if files_per_task:
        options.files_per_task = max(1, int(files_per_task))
    files, skipped = scan_directory(directory)
    if not files:
        raise SeriesError('No SEG-Y files named YYMMDDHHMMSS.SGY found in this directory')
    units = plan_units(files, options.files_per_task, options.traces_per_task)
    summary = summarize(files, skipped, units)
    summary.update(
        {
            'directory': directory,
            'files_per_task': options.files_per_task,
            'committed': False,
        }
    )
    if not commit:
        return summary

    with transaction.atomic():
        series = SegySeries.objects.create(
            project=project,
            directory=directory,
            files=[f.as_dict() for f in files],
            created_by=user,
        )
        task_dicts = tasks_from_series(series, units, options.data_key)
        task_ids = create_tasks(project, user, task_dicts)
    logger.info('SEG-Y directory %s: %d files -> %d tasks', directory, len(files), len(task_ids))
    summary.update({'committed': True, 'series_id': series.id, 'task_ids': task_ids})
    return summary


def create_tasks(project, user, task_dicts: list[dict]) -> list[int]:
    """Create tasks the way the import API does (validation, counters, data columns)."""
    from data_import.serializers import ImportApiSerializer

    serializer = ImportApiSerializer(data=task_dicts, many=True, context={'project': project, 'user': user})
    serializer.is_valid(raise_exception=True)
    tasks = serializer.save(project_id=project.id)
    project.update_tasks_counters_and_task_states(
        tasks_queryset=tasks,
        maximum_annotations_changed=False,
        overlap_cohort_percentage_changed=False,
        tasks_number_changed=True,
        recalculate_stats_counts={
            'task_count': len(tasks),
            'annotation_count': 0,
            'prediction_count': 0,
        },
    )
    project.summary.update_data_columns(task_dicts)
    return [t.id for t in tasks]
