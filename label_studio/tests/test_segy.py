"""Tests for SEG-Y support: reader, gather planning, import into tasks, trace API and pick export."""

import csv
import io
import json

import numpy as np
import pytest
from django.core.files.uploadedfile import SimpleUploadedFile
from projects.models import Project
from segy import payload
from segy.importer import options_from_label_config
from segy.reader import normalize_header_name, open_segy, plan_gathers
from segy.synthetic import earthquake_record, shot_gather, write_segy
from tasks.models import Annotation, Task

SEISMIC_CONFIG = """
<View>
  <Seismic name="seismic" value="$traces" gatherBy="ffid" tracesPerTask="50"/>
  <SeismicLabels name="fb" toName="seismic" tool="horizon">
    <Label value="First break"/>
  </SeismicLabels>
  <SeismicLabels name="phases" toName="seismic" tool="pick">
    <Label value="P"/>
  </SeismicLabels>
  <SeismicLabels name="zones" toName="seismic" tool="box">
    <Label value="Noise"/>
  </SeismicLabels>
</View>
"""


def _gathers(n=3, traces=40, samples=300):
    gathers, offsets = [], []
    for i in range(n):
        data, off, _ = shot_gather(n_traces=traces, n_samples=samples, seed=i)
        gathers.append(data)
        offsets.append(off)
    return gathers, offsets


@pytest.fixture
def segy_path(tmp_path):
    gathers, offsets = _gathers()
    path = tmp_path / 'shots.sgy'
    write_segy(str(path), gathers, dt_ms=2.0, offsets=offsets, fmt=1)
    return path, gathers, offsets


@pytest.mark.parametrize('fmt,endian', [(1, 'big'), (5, 'big'), (5, 'little')])
def test_reader_roundtrip(tmp_path, fmt, endian):
    gathers, offsets = _gathers()
    path = tmp_path / f'f{fmt}{endian}.sgy'
    write_segy(str(path), gathers, dt_ms=4.0, offsets=offsets, fmt=fmt, endian=endian)

    segy = open_segy(str(path))
    assert segy.endian == endian
    assert segy.n_traces == 120
    assert segy.n_samples == 300
    assert segy.dt_ms == 4.0
    np.testing.assert_allclose(segy.traces(40, 40), gathers[1], rtol=1e-6, atol=1e-6)
    np.testing.assert_array_equal(segy.header('offset', 40, 80), offsets[1])
    assert set(segy.header('field_record')) == {1000, 1001, 1002}
    info = segy.info()
    assert info['format_code'] == fmt
    assert 'SYNTHETIC' in info['text_header'] or 'C 1' in info['text_header']


def test_reader_rejects_non_segy(tmp_path):
    from segy.reader import SegyError

    path = tmp_path / 'junk.sgy'
    path.write_bytes(b'not a segy file' * 400)
    with pytest.raises(SegyError):
        open_segy(str(path))


def test_plan_gathers(segy_path):
    path, _, _ = segy_path
    segy = open_segy(str(path))

    auto = plan_gathers(segy, 'auto', 480)
    assert [(u['trace_start'], u['trace_count'], u['gather_value']) for u in auto] == [
        (0, 40, 1000),
        (40, 40, 1001),
        (80, 40, 1002),
    ]
    assert all(u['gather_key'] == 'field_record' for u in auto)

    split = plan_gathers(segy, 'ffid', 25)
    assert [(u['trace_start'], u['trace_count']) for u in split[:2]] == [
        (0, 25),
        (25, 15),
    ]
    assert split[0]['gather_part'] == '1/2'

    chunks = plan_gathers(segy, 'none', 50)
    assert [(u['trace_start'], u['trace_count']) for u in chunks] == [
        (0, 50),
        (50, 50),
        (100, 20),
    ]


def test_header_aliases():
    assert normalize_header_name('FFID') == 'field_record'
    assert normalize_header_name('cmp') == 'cdp'
    assert normalize_header_name('xline') == 'crossline'
    assert normalize_header_name('FieldRecord') == 'field_record'
    assert normalize_header_name('bogus') is None


def test_options_from_label_config():
    options = options_from_label_config(SEISMIC_CONFIG)
    assert options.data_key == 'traces'
    assert options.gather_by == 'ffid'
    assert options.traces_per_task == 50


def test_payload_roundtrip():
    data = np.random.default_rng(0).normal(size=(7, 33)).astype(np.float32)
    buf = payload.encode(data, {'dt_ms': 2.5, 'headers': {'offset': np.arange(7)}})
    assert buf[:4] == b'SGYL'
    assert (12 + int.from_bytes(buf[8:12], 'little')) % 4 == 0
    decoded, meta = payload.decode(buf)
    np.testing.assert_array_equal(decoded, data)
    assert meta['n_traces'] == 7 and meta['n_samples'] == 33 and meta['headers']['offset'] == list(range(7))


def test_earthquake_record_shapes():
    data, distances, p, s = earthquake_record(n_stations=5, n_samples=500)
    assert data.shape == (5, 500)
    assert np.all(s > p)
    assert np.all(np.diff(distances) >= 0)


@pytest.mark.django_db
def test_import_traces_api_and_pick_export(business_client, segy_path):
    path, gathers, offsets = segy_path
    response = business_client.post(
        '/api/projects/',
        data=json.dumps({'title': 'segy', 'label_config': SEISMIC_CONFIG}),
        content_type='application/json',
    )
    assert response.status_code == 201, response.content
    project = Project.objects.get(id=response.json()['id'])

    upload = SimpleUploadedFile('shots.sgy', path.read_bytes(), content_type='application/octet-stream')
    response = business_client.post(f'/api/projects/{project.id}/import', {'file': upload})
    assert response.status_code == 201, response.content

    tasks = list(Task.objects.filter(project=project).order_by('id'))
    # gatherBy="ffid", tracesPerTask=50 -> three 40-trace gathers
    assert len(tasks) == 3
    data = tasks[1].data
    assert data['segy_file'] == 'shots.sgy'
    assert data['gather'] == 'field_record=1001'
    assert data['trace_start'] == 40 and data['trace_count'] == 40
    assert data['traces'].startswith('/api/segy/')

    # binary trace payload
    response = business_client.get(data['traces'])
    assert response.status_code == 200
    traces, meta = payload.decode(response.content)
    np.testing.assert_allclose(traces, gathers[1], rtol=1e-6, atol=1e-6)
    assert meta['trace_start'] == 40
    assert meta['headers']['offset'] == offsets[1].tolist()
    assert meta['headers']['trace_index'][0] == 40

    file_upload_id = data['traces'].split('/')[3]
    info = business_client.get(f'/api/segy/{file_upload_id}/info').json()
    assert info['n_traces'] == 120 and info['format'] == 'IBM float32'

    # annotation with all three region kinds -> CSV export with absolute trace indices
    Annotation.objects.create(
        task=tasks[1],
        project=project,
        completed_by=business_client.user,
        result=[
            {
                'id': 'h1',
                'from_name': 'fb',
                'to_name': 'seismic',
                'type': 'seismiclabels',
                'value': {
                    'kind': 'horizon',
                    'picks': [{'trace': 0, 'time': 30.5}, {'trace': 1, 'time': 32.0}],
                    'seismiclabels': ['First break'],
                },
            },
            {
                'id': 'p1',
                'from_name': 'phases',
                'to_name': 'seismic',
                'type': 'seismiclabels',
                'value': {
                    'kind': 'pick',
                    'trace': 5,
                    'time': 120.25,
                    'seismiclabels': ['P'],
                },
            },
            {
                'id': 'b1',
                'from_name': 'zones',
                'to_name': 'seismic',
                'type': 'seismiclabels',
                'value': {
                    'kind': 'box',
                    'trace_start': 2,
                    'trace_end': 6,
                    'time_start': 100,
                    'time_end': 400,
                    'seismiclabels': ['Noise'],
                },
            },
        ],
    )
    response = business_client.get(f'/api/segy/projects/{project.id}/picks.csv')
    assert response.status_code == 200
    rows = list(csv.DictReader(io.StringIO(response.content.decode())))
    assert [(r['kind'], r['label'], r['trace_index'], r['time_ms']) for r in rows] == [
        ('horizon', 'First break', '40', '30.5'),
        ('horizon', 'First break', '41', '32.0'),
        ('pick', 'P', '45', '120.25'),
        ('box', 'Noise', '42', '100'),
    ]
    assert rows[-1]['trace_index_end'] == '46' and rows[-1]['time_end_ms'] == '400'


@pytest.mark.django_db
def test_segy_endpoints_require_permission(business_client, client, segy_path):
    response = client.get('/api/segy/1/traces')
    assert response.status_code in (401, 403)
    response = business_client.get('/samples/seismic?traces=10&samples=100')
    assert response.status_code == 200
    data, meta = payload.decode(response.content)
    assert data.shape == (10, 100)


@pytest.mark.django_db
def test_sample_task_contains_seismic_fields():
    from core.label_config import generate_sample_task_without_check

    task = generate_sample_task_without_check(SEISMIC_CONFIG)
    assert task['traces'].endswith('/samples/seismic')
    assert task['segy_file'] and task['gather']


# ---------------------------------------------------------------------- directories of sequential files
SERIES_CONFIG = """
<View>
  <Seismic name="seismic" value="$traces" filesPerTask="2"/>
  <SeismicLabels name="phases" toName="seismic" tool="pick">
    <Label value="P"/>
  </SeismicLabels>
</View>
"""


def _write_series(directory, names, n_traces=8, n_samples=200, dt_ms=0.5, seed=0):
    """Write one random file per name; returns the arrays in name order."""
    rng = np.random.default_rng(seed)
    arrays = []
    for name in names:
        data = rng.normal(size=(n_traces, n_samples)).astype(np.float32)
        write_segy(
            str(directory / name),
            [data],
            dt_ms=dt_ms,
            offsets=[np.arange(n_traces) * 10],
            fmt=5,
        )
        arrays.append(data)
    return arrays


def test_series_timestamps_and_segments(tmp_path):
    from datetime import datetime

    from segy.series import parse_timestamp, plan_units, scan_directory, split_segments

    assert parse_timestamp('240301120000.SGY') == datetime(2024, 3, 1, 12, 0, 0)
    assert parse_timestamp('240301120000.segy') == datetime(2024, 3, 1, 12, 0, 0)
    assert parse_timestamp('241301120000.SGY') is None  # month 13
    assert parse_timestamp('shot1.sgy') is None

    # 2000 samples at 0.5 ms = 1 s per file, matching the 1 s steps of the names
    names = [
        '240301120000.SGY',
        '240301120001.SGY',
        '240301120002.SGY',
        '240301120010.SGY',
    ]
    _write_series(tmp_path, names, n_samples=2000)
    (tmp_path / 'notes.sgy').write_bytes(b'x' * 4000)
    (tmp_path / '240301120003.SGY').write_bytes(b'not segy' * 500)
    files, skipped = scan_directory(str(tmp_path))
    assert [f.name for f in files] == names
    assert {s['name'] for s in skipped} == {'notes.sgy', '240301120003.SGY'}
    assert split_segments(files) == [[0, 1, 2], [3]]
    units = plan_units(files, files_per_task=2, traces_per_task=5)
    assert [(u['first'], u['count'], u['trace_start'], u['trace_count']) for u in units] == [
        (0, 2, 0, 5),
        (0, 2, 5, 3),
        (2, 1, 0, 5),
        (2, 1, 5, 3),
        (3, 1, 0, 5),
        (3, 1, 5, 3),
    ]


@pytest.mark.django_db
def test_directory_import_api(business_client, tmp_path, settings):
    root = tmp_path / 'root'
    series_dir = root / 'run1'
    series_dir.mkdir(parents=True)
    names = ['240301120000.SGY', '240301120001.SGY', '240301120002.SGY']
    arrays = _write_series(series_dir, names, n_samples=2000)
    settings.SEGY_DIRECTORY_ROOT = str(root)

    response = business_client.post(
        '/api/projects/',
        data=json.dumps({'title': 'series', 'label_config': SERIES_CONFIG}),
        content_type='application/json',
    )
    project = Project.objects.get(id=response.json()['id'])
    url = f'/api/segy/projects/{project.id}/import-directory'

    # outside the root -> rejected
    response = business_client.post(
        url,
        data=json.dumps({'path': str(tmp_path), 'commit': False}),
        content_type='application/json',
    )
    assert response.status_code == 400 and 'inside' in response.json()['detail']

    # preview
    response = business_client.post(
        url,
        data=json.dumps({'path': str(series_dir), 'commit': False}),
        content_type='application/json',
    )
    assert response.status_code == 200, response.content
    preview = response.json()
    assert preview['file_count'] == 3 and preview['task_count'] == 2 and len(preview['segments']) == 1
    assert Task.objects.filter(project=project).count() == 0

    # commit (filesPerTask=2 from the config -> files [0,1] and [2])
    response = business_client.post(
        url,
        data=json.dumps({'path': str(series_dir), 'commit': True}),
        content_type='application/json',
    )
    assert response.status_code == 201, response.content
    tasks = list(Task.objects.filter(project=project).order_by('id'))
    assert len(tasks) == 2
    data = tasks[0].data
    assert data['segy_file'] == '240301120000.SGY … 240301120001.SGY'
    assert data['start_time'] == '2024-03-01T12:00:00'
    assert data['files'] == [
        {'name': '240301120000.SGY', 'offset_ms': 0.0},
        {'name': '240301120001.SGY', 'offset_ms': 1000.0},
    ]

    response = business_client.get(data['traces'])
    assert response.status_code == 200, response.content
    traces, meta = payload.decode(response.content)
    np.testing.assert_allclose(traces, np.hstack(arrays[:2]), rtol=1e-6)
    assert meta['start_time'] == '2024-03-01T12:00:00'
    assert [b['time_ms'] for b in meta['file_boundaries']] == [0.0, 1000.0]
    assert meta['headers']['offset'] == list(range(0, 80, 10))

    # picks export resolves the file and the absolute time
    Annotation.objects.create(
        task=tasks[0],
        project=project,
        completed_by=business_client.user,
        result=[
            {
                'id': 'p1',
                'from_name': 'phases',
                'to_name': 'seismic',
                'type': 'seismiclabels',
                'value': {
                    'kind': 'pick',
                    'trace': 3,
                    'time': 1250.5,
                    'seismiclabels': ['P'],
                },
            }
        ],
    )
    rows = list(
        csv.DictReader(io.StringIO(business_client.get(f'/api/segy/projects/{project.id}/picks.csv').content.decode()))
    )
    assert rows[0]['file'] == '240301120001.SGY'
    assert rows[0]['file_time_ms'] == '250.5'
    assert rows[0]['abs_time'] == '2024-03-01T12:00:01.250'


@pytest.mark.django_db
def test_directory_import_disabled_without_root(business_client, settings):
    settings.SEGY_DIRECTORY_ROOT = None
    settings.LOCAL_FILES_SERVING_ENABLED = False
    project = Project.objects.create(
        title='x',
        label_config=SERIES_CONFIG,
        created_by=business_client.user,
        organization=business_client.user.active_organization,
    )
    response = business_client.post(
        f'/api/segy/projects/{project.id}/import-directory',
        data=json.dumps({'path': '/tmp'}),
        content_type='application/json',
    )
    assert response.status_code == 400 and 'disabled' in response.json()['detail']


# ---------------------------------------------------------------------- task JSON files in cloud / local storage
CLOUD_CONFIG = """
<View>
  <Seismic name="seismic" value="$seismic"/>
  <SeismicLabels name="phases" toName="seismic" tool="pick">
    <Label value="P"/>
  </SeismicLabels>
</View>
"""


def _segy_bytes(tmp_path, name, data, dt_ms=0.5):
    path = tmp_path / name
    write_segy(str(path), [data], dt_ms=dt_ms, offsets=[np.arange(data.shape[0]) * 10], fmt=5)
    return path.read_bytes()


@pytest.mark.django_db
def test_s3_task_json_with_segy_references(business_client, tmp_path, settings):
    import boto3
    import mock
    from io_storages.models import S3ImportStorage
    from moto import mock_s3

    settings.SEGY_CACHE_DIR = str(tmp_path / 'cache')
    rng = np.random.default_rng(1)
    a, b, single = (rng.normal(size=(6, 400)).astype(np.float32) for _ in range(3))
    with mock_s3():
        s3 = boto3.client('s3', region_name='us-east-1')
        s3.create_bucket(Bucket='seis')
        s3.put_object(Bucket='seis', Key='raw/240301120000.SGY', Body=_segy_bytes(tmp_path, 'a.sgy', a))
        s3.put_object(Bucket='seis', Key='raw/1/240301120000.SGY', Body=_segy_bytes(tmp_path, 'a1.sgy', a))
        s3.put_object(Bucket='seis', Key='raw/240301120001.SGY', Body=_segy_bytes(tmp_path, 'b.sgy', b))
        s3.put_object(Bucket='seis', Key='raw/shot.segy', Body=_segy_bytes(tmp_path, 's.sgy', single))
        tasks = [
            {'data': {'seismic': ['s3://seis/raw/240301120000.SGY', 's3://seis/raw/240301120001.SGY']}},
            {'data': {'seismic': 's3://seis/raw/shot.segy', 'trace_start': 2, 'trace_count': 3}},
        ]
        for i, t in enumerate(tasks):
            s3.put_object(Bucket='seis', Key=f'tasks/task{i}.json', Body=json.dumps(t))

        response = business_client.post(
            '/api/projects/',
            data=json.dumps({'title': 'cloud', 'label_config': CLOUD_CONFIG}),
            content_type='application/json',
        )
        project = Project.objects.get(id=response.json()['id'])
        storage = S3ImportStorage.objects.create(
            project=project, bucket='seis', prefix='tasks', use_blob_urls=False, regex_filter=r'.*\.json'
        )
        with mock.patch('io_storages.base_models.redis_connected', return_value=False):
            storage.sync()
        created = list(Task.objects.filter(project=project).order_by('id'))
        assert len(created) == 2

        # the editor gets the SEG-Y endpoint instead of storage proxy URLs
        editor_task = business_client.get(f'/api/tasks/{created[0].id}').json()
        assert editor_task['data']['seismic'] == f'/api/segy/tasks/{created[0].id}/traces?field=seismic'
        assert editor_task['data']['segy_file'] == '240301120000.SGY … 240301120001.SGY'
        assert editor_task['data']['gather'] == '2024-03-01 12:00:00 · 2 files'
        assert 'segy_file' not in Task.objects.get(id=created[0].id).data  # stored data is untouched

        traces, meta = payload.decode(business_client.get(editor_task['data']['seismic']).content)
        np.testing.assert_allclose(traces, np.hstack([a, b]), rtol=1e-6)
        assert meta['start_time'] == '2024-03-01T12:00:00'
        assert [x['name'] for x in meta['file_boundaries']] == ['240301120000.SGY', '240301120001.SGY']

        # single file + trace window from the task data
        url = business_client.get(f'/api/tasks/{created[1].id}').json()['data']['seismic']
        traces, meta = payload.decode(business_client.get(url).content)
        np.testing.assert_allclose(traces, single[2:5], rtol=1e-6)
        assert meta['trace_start'] == 2 and 'start_time' not in meta

        # served from the cache afterwards (no storage access)
        with mock.patch.object(S3ImportStorage, 'get_bytes_stream', side_effect=AssertionError('not cached')):
            assert business_client.get(url).status_code == 200

        # a task cannot read objects it does not reference outside the storage prefix
        Task.objects.filter(id=created[1].id).update(data={'seismic': 's3://seis/raw/240301120001.SGY'})
        response = business_client.get(f'/api/segy/tasks/{created[1].id}/traces?field=seismic')
        assert response.status_code == 200  # referenced by the task itself: allowed (like images)
        other = Project.objects.create(
            title='other',
            label_config=CLOUD_CONFIG,
            created_by=business_client.user,
            organization=business_client.user.active_organization,
        )
        stranger = Task.objects.create(project=other, data={'seismic': 's3://seis/raw/240301120001.SGY'})
        response = business_client.get(f'/api/segy/tasks/{stranger.id}/traces?field=seismic')
        assert response.status_code == 400  # no storage in that project

        # picks export knows file, time within the file and wall-clock time of each pick
        Annotation.objects.create(
            task=created[0],
            project=project,
            completed_by=business_client.user,
            result=[
                {
                    'id': 'p1',
                    'from_name': 'phases',
                    'to_name': 'seismic',
                    'type': 'seismiclabels',
                    'value': {'kind': 'pick', 'trace': 1, 'time': 250.0, 'seismiclabels': ['P']},
                }
            ],
        )
        rows = list(
            csv.DictReader(
                io.StringIO(business_client.get(f'/api/segy/projects/{project.id}/picks.csv').content.decode())
            )
        )
        assert rows[0]['segy_file'] == '240301120000.SGY … 240301120001.SGY'
        assert rows[0]['file'] == '240301120001.SGY' and rows[0]['file_time_ms'] == '50.0'
        assert rows[0]['abs_time'] == '2024-03-01T12:00:00.250'


@pytest.mark.django_db
def test_local_storage_task_json_with_segy_reference(business_client, tmp_path, settings):
    import mock
    from io_storages.localfiles.models import LocalFilesImportStorage

    root = tmp_path / 'root'
    (root / 'survey').mkdir(parents=True)
    data = np.random.default_rng(2).normal(size=(5, 300)).astype(np.float32)
    (root / 'survey' / 'line1.sgy').write_bytes(_segy_bytes(tmp_path, 'l.sgy', data))
    (root / 'survey' / 'line1.json').write_text(
        json.dumps({'data': {'seismic': '/data/local-files/?d=survey/line1.sgy'}})
    )
    settings.LOCAL_FILES_SERVING_ENABLED = True
    settings.LOCAL_FILES_DOCUMENT_ROOT = str(root)

    response = business_client.post(
        '/api/projects/',
        data=json.dumps({'title': 'local', 'label_config': CLOUD_CONFIG}),
        content_type='application/json',
    )
    project = Project.objects.get(id=response.json()['id'])
    storage = LocalFilesImportStorage.objects.create(
        project=project, path=str(root / 'survey'), use_blob_urls=False, regex_filter=r'.*\.json'
    )
    with mock.patch('io_storages.base_models.redis_connected', return_value=False):
        storage.sync()
    task = Task.objects.get(project=project)
    url = business_client.get(f'/api/tasks/{task.id}').json()['data']['seismic']
    assert url == f'/api/segy/tasks/{task.id}/traces?field=seismic'
    traces, meta = payload.decode(business_client.get(url).content)
    np.testing.assert_allclose(traces, data, rtol=1e-6)

    # paths outside the project's local storages are refused
    Task.objects.filter(id=task.id).update(data={'seismic': '/data/local-files/?d=../../etc/x.sgy'})
    assert business_client.get(url).status_code == 400
