# SEG-Y seismic labeling (fork additions)

This fork of Label Studio adds first-class support for labeling seismic waveforms stored in SEG-Y files.

## Quick start

```bash
make frontend-install          # once (needs bun)
make segy-rebuild              # build the frontend + collect static files
make segy-serve                # http://localhost:8090, data kept in ./.ls-data
make segy-demo                 # writes demo_shots.sgy, demo_shots_earthquake.sgy and demo_series/
```

1. Create a project and choose a template from the **Seismic** group (first-break / horizon picking,
   earthquake phase picking, event & noise boxes) or write your own config (below).
2. Import `.sgy` / `.segy` files with the regular **Import** dialog. Each file is split into one task per gather.
3. Label, then export with any built-in format or **Export → Seismic picks (CSV)**.

## Docker

The standard `Dockerfile` and `docker-compose.yml` build and run the fork unchanged (segyio ships manylinux wheels,
so no compiler is needed). Uploads, imported directories and cloud storage work as above. Server-side SEG-Y folders
must be mounted into the container and allowed explicitly, for example in `docker-compose.yml` under `app`:

```yaml
    environment:
      - SEGY_DIRECTORY_ROOT=/segy                # directory import (UI/API)
      - LOCAL_FILES_SERVING_ENABLED=true         # task JSON files on Local files storage
      - LOCAL_FILES_DOCUMENT_ROOT=/segy
    volumes:
      - ./mydata:/label-studio/data:rw           # database, uploads and the SEG-Y cache (data/segy_cache)
      - /path/to/segy:/segy:ro
```

## Directories of sequential files

Continuous recordings are often stored as many short files named by their start time,
`<YY><MM><DD><HH><MM><SS>.SGY` (for example `240301120000.SGY`, `240301120020.SGY`, …). Instead of uploading one
big file you can import such a directory from the server:

* **UI:** *Import* → **SEG-Y directory on the server** → *Scan directory* shows the files, the continuous segments
  and the number of tasks → *Import*.
* **CLI:** `python label_studio/manage.py import_segy_dir <project_id> /data/run1 [--files-per-task 3] [--dry-run]`
* **API:** `POST /api/segy/projects/<id>/import-directory` with `{"path": "/data/run1", "files_per_task": 3, "commit": true}`
  (`commit: false` only previews).

How files are grouped:

* Files are ordered by the timestamp in their name. A file continues the previous one when it starts where the
  previous one ends (within the 1 s resolution of the names) and has the same trace count and sample interval;
  otherwise a new segment starts. Tasks never span a gap.
* Each task stitches `filesPerTask` consecutive files (attribute of `<Seismic>`, default 1, can be overridden at
  import) along time, split into at most `tracesPerTask` traces.
* Files are read in place, not copied, so they must stay in that directory. Other files in the directory are ignored;
  `.sgy` files with other names are reported as skipped.
* In the viewer, file boundaries are dashed lines labeled with the file name, and the status bar shows the
  wall-clock time and the file under the cursor. Pick times are stored relative to the task start; the task data
  holds `start_time` and `files` (name and offset of each file), and the CSV export adds `file`, `file_time_ms`
  (time within that file) and `abs_time` (wall-clock ISO time) for every pick.
* For safety the directory must be inside `SEGY_DIRECTORY_ROOT` (environment variable; when unset, Label Studio's
  `LOCAL_FILES_DOCUMENT_ROOT` is used if `LOCAL_FILES_SERVING_ENABLED=true`, otherwise the UI/API import is disabled).
  `make segy-serve` sets it (and the Local files storage root) to your home directory. The CLI command has no such restriction.

## Task JSON files in cloud or local storage

As with images in an object detection project, each task can be a JSON file in a bucket, holding the URIs of its
SEG-Y data instead of the data itself. Add a **Source Cloud Storage** (S3, GCS, Azure or Local files) with
*Treat every bucket object as a source file* **off** and a file filter like `.*\.json`, then sync.

```json
{"data": {"seismic": "s3://my-bucket/survey/shot_0001.sgy"}}
{"data": {"seismic": "s3://my-bucket/survey/line7.sgy", "trace_start": 480, "trace_count": 480}}
{"data": {"seismic": ["s3://my-bucket/run1/240301120000.SGY", "s3://my-bucket/run1/240301120020.SGY"]}}
{"data": {"seismic": "/data/local-files/?d=surveys/run1/240301120000.SGY"}}
```

* The field is the one used by `<Seismic value="$seismic">`. A list means consecutive files, stitched along time
  (they must have the same trace count and sample interval). `trace_start`/`trace_count` optionally select a range
  of traces. You can add any other fields, plus `annotations`/`predictions` as for any task.
* `gs://` and `azure-blob://` work the same way. The bucket must belong to a storage connected to the project. As for
  images, a task may reference objects outside the storage prefix, but other projects' tasks cannot read them.
* SEG-Y files are read **server side**: the editor gets `/api/segy/tasks/<id>/traces?field=seismic` instead of a
  proxy/presigned URL. Cloud objects are downloaded once into a local cache (`<data dir>/segy_cache`; settings
  `SEGY_CACHE_DIR`, `SEGY_CACHE_MAX_GB` = 20, `SEGY_CACHE_TTL_HOURS` = 24); local storage files are read in place
  (they must be under a Local files storage of the project, with `LOCAL_FILES_SERVING_ENABLED=true`).
* File names in the `YYMMDDHHMMSS.SGY` format give the viewer and the picks CSV a wall-clock time, as for
  directory imports. Tasks without `segy_file`/`gather` fields get them from the file names, for the templates'
  header.
* To create the JSON files for a directory of timestamped files (same grouping and gap detection as the directory
  import), run the command below on a local copy of the files, then upload the JSON files to the synced prefix:

  ```bash
  python label_studio/manage.py make_segy_tasks ./run1 ./run1_tasks --uri-prefix s3://my-bucket/run1/ --files-per-task 3
  ```

## Labeling config

```xml
<View>
  <Header value="$segy_file · $gather"/>
  <Seismic name="seismic" value="$seismic" snap="peak" gatherBy="auto" tracesPerTask="480"/>
  <SeismicLabels name="fb" toName="seismic" tool="horizon">
    <Label value="First break" background="#ff4d4f"/>
  </SeismicLabels>
  <SeismicLabels name="phases" toName="seismic" tool="pick">
    <Label value="P" background="#1677ff"/>
  </SeismicLabels>
  <SeismicLabels name="zones" toName="seismic" tool="box">
    <Label value="Noise" background="#a0d911"/>
  </SeismicLabels>
</View>
```

`<Seismic>` attributes:

| Attribute | Default | Meaning |
|---|---|---|
| `orientation` | `vertical` | `vertical`: time down (exploration); `horizontal`: time right (seismology) |
| `display` | `auto` | `wiggle`, `density`, `both`, or `auto` (wiggles when traces are ≥ 7 px apart) |
| `colormap` | `gray` | `gray`, `seismic`, `redblue`, `viridis` |
| `normalize` | `trace` | `trace`, `global`, `none` |
| `agc` | `0` | AGC window in ms |
| `clip` | `99` | Amplitude clipping percentile |
| `gain` | `1` | Initial gain |
| `snap` | `none` | Snap picks to `peak`, `trough`, `zero` crossing or `energy` onset |
| `snapWindow` | `10` | Snap half-window in ms (at least 8 px on screen) |
| `headerKey` | auto | Trace header on the trace axis (`cdp`, `offset`, `field_record`, …); auto picks CDP when the traces have distinct CDP numbers, then offset, channel |
| `timeUnit` | `ms` | Display unit (`ms` or `s`); results are always stored in ms |
| `height` | `560` | Plot height in px |
| `filterType` | `none` | Default trace filter: `none`, `lowpass`, `highpass`, `bandpass` (see *Filters*) |
| `lowCut` / `highCut` | `1` / `40` | Filter corners in Hz |
| `filterOrder` | `4` | Butterworth order |
| `zeroPhase` | `true` | Forward-backward filtering (no time shift) |
| `notch` | `50` | Power-line notch: `0` (off), `50` or `60` Hz |
| `harmonics` | `true` | Also notch the line frequency's harmonics up to Nyquist |
| `detrend` | `none` | `none`, `demean` or `linear` |
| `gatherBy` | `auto` | Import: header used to split files (`auto`, `none`, `ffid`, `cdp`, `inline`, …) |
| `tracesPerTask` | `480` | Import: maximum traces per task |
| `filesPerTask` | `1` | Directory import: consecutive files stitched into one task |

`<SeismicLabels tool="pick|horizon|box|any">`: `any` lets annotators choose the tool in the viewer toolbar.
Display settings changed by an annotator are remembered per browser.

## Interaction

| Action | How |
|---|---|
| Pick | select a label, click a trace (drag to adjust) |
| Horizon | drag across traces, one pick per trace that follows the event; drag over a selected horizon to correct it; `Alt`+drag erases |
| Box | drag a trace range × time window; move or resize it afterwards |
| Edit | drag picks, horizon points (`Shift`-drag a horizon line to shift it in time), box edges |
| Disable snapping | hold `Shift` |
| Pan | scroll / `Shift`+scroll, `Space`+drag, middle drag, or drag with no label selected |
| Zoom | `Ctrl`/`⌘`+scroll (pinch), `Alt`+scroll (time only), `[` `]`, toolbar |
| Stretch both axes | right-drag in the plot: horizontal motion stretches the horizontal axis, vertical motion the vertical one, around the point you grabbed (down/right stretches, up/left compresses) |
| Stretch one axis | drag along the time or trace axis ruler (down/right stretches, around the point you grabbed), scroll over it, `Alt`+scroll (time), `Ctrl`/`⌘`+`Shift`+scroll (traces), `Shift`+arrows (the axis along the arrow), or the toolbar's Time / Traces − + ⤢ buttons; double-click an axis to fit it |
| Plot height | drag the handle under the plot (remembered per project; double-click restores the config `height`) |
| Gain | `+` / `-` |
| Fit | `Home` |
| Delete / undo | `Backspace`, `Ctrl+Z` (standard Label Studio shortcuts) |

## Filters

The **Filters** button opens a panel whose settings apply to all traces of the task:

* **Detrend**: remove each trace's mean or linear trend.
* **Filter**: Butterworth low-pass, high-pass or band-pass (high-pass + low-pass) with corners in Hz and order 1–8.
  **Zero-phase** (default) filters forward and backward, so arrivals and picks are not shifted in time; the
  effective order doubles.
* **Notch**: 50 or 60 Hz power-line noise, optionally with harmonics up to the Nyquist frequency. **On by default:
  50 Hz + harmonics** (set `notch="0"` or `harmonics="false"` on the tag to change the project default).

Filtering runs in the background (in slices, with progress in the status bar), and the raw data stays on screen until
it finishes. Snapping and the amplitude readout use the filtered traces, i.e. what is on screen. Pick times are
stored in ms either way. Settings are checked against the Nyquist frequency and remembered per browser like the
other display settings. The `<Seismic>` filter attributes set the project default, and **Reset** returns to it. The
filters match SciPy's `butter` + `sosfiltfilt` (and `iirnotch`, Q = 30) to about 1e-7.

## Results

Traces are 0-based indices within the task's gather; times are in ms.

```json
{"type": "seismiclabels", "value": {"kind": "pick", "trace": 12, "time": 245.3, "seismiclabels": ["P"]}}
{"type": "seismiclabels", "value": {"kind": "horizon", "picks": [{"trace": 0, "time": 31.2}], "seismiclabels": ["First break"]}}
{"type": "seismiclabels", "value": {"kind": "box", "trace_start": 10, "trace_end": 30, "time_start": 400, "time_end": 900, "seismiclabels": ["Noise"]}}
```

Imported tasks carry `segy_file`, `gather`, `trace_start` and `trace_count`, so the absolute trace index is
`trace_start + trace`. The CSV export does this conversion for you.

## API

| Endpoint | Description |
|---|---|
| `GET /api/segy/<file_upload_id>/traces?start=&count=` | Binary trace slice (`SGYL` format, see `label_studio/segy/payload.py`) |
| `GET /api/segy/<file_upload_id>/info` | Textual and binary headers, sizes, sampling |
| `GET /api/segy/projects/<id>/picks.csv[?predictions=1]` | All picks / horizons / boxes, one row per picked trace |
| `POST /api/segy/projects/<id>/import-directory` | Preview / import a directory of sequential files |
| `GET /api/segy/series/<series_id>/traces?first=&files=&start=&count=` | Consecutive files stitched along time (`SGYL`) |
| `GET /api/segy/tasks/<task_id>/traces?field=[&start=&count=]` | SEG-Y file(s) a task references by storage URI (`SGYL`) |
| `GET /samples/seismic` | Synthetic gather used for config previews |

Other data sources for `<Seismic value>`: a URL to a small raw SEG-Y file (parsed in the browser), or JSON
`{"traces": [[...], ...], "dt_ms": 2, "headers": {"offset": [...]}}`, either inline or by URL.

## Implementation

* Backend: `label_studio/segy/` (reader built on segyio, importer, API, synthetic data, `make_segy_demo` command);
  the import hook is in `data_import/models.py`; templates are in `annotation_templates/seismic/`.
* Frontend: `web/libs/editor/src/tags/object/Seismic/` (data loading, processing and canvas rendering, view),
  `tags/control/SeismicLabels.jsx`, `regions/SeismicRegion.js`.
* Rendering: the processed data is kept with a max-magnitude decimation pyramid (factor 4 per level), so
  drawing cost depends on screen size, not record length. Wiggles are rasterized in software as pixel spans.
  A 130-trace × 120 000-sample record (60 s at 2 kHz) redraws within one or two frames.
* Tests: `label_studio/tests/test_segy.py`.
* Limitations: SEG-Y files must have fixed-length traces. Cloud files are downloaded whole before display (once,
  then cached).
