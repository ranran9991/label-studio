"""Write one task JSON file per window of sequential SEG-Y files, for import through cloud or local storage."""

import json
import os

from django.core.management.base import BaseCommand, CommandError
from segy.series import plan_units, scan_directory, summarize


class Command(BaseCommand):
    help = (
        'Scan a local copy of a directory of YYMMDDHHMMSS.SGY files and write task JSON files that reference them '
        'by storage URI, e.g. --uri-prefix s3://bucket/run1/ (upload the JSON files to the bucket prefix a '
        'Label Studio source storage syncs, with "Treat every bucket object as a source file" off)'
    )

    def add_arguments(self, parser):
        parser.add_argument('segy_dir', help='Local directory with the SEG-Y files (or a copy with the same files)')
        parser.add_argument('out_dir', help='Where to write the task JSON files')
        parser.add_argument(
            '--uri-prefix',
            required=True,
            help='URI of the directory in the storage: s3://bucket/run1/, gs://..., azure-blob://..., '
            'or /data/local-files/?d=run1/ for local storage',
        )
        parser.add_argument('--field', default='seismic', help='Task data field of the <Seismic value="$field">')
        parser.add_argument('--files-per-task', type=int, default=1)
        parser.add_argument('--traces-per-task', type=int, default=100000)

    def handle(self, segy_dir, out_dir, uri_prefix, field, files_per_task, traces_per_task, **options):
        files, skipped = scan_directory(segy_dir)
        if not files:
            raise CommandError('No SEG-Y files named YYMMDDHHMMSS.SGY found')
        units = plan_units(files, files_per_task, traces_per_task)
        os.makedirs(out_dir, exist_ok=True)
        prefix = uri_prefix if uri_prefix.endswith(('/', '=')) else uri_prefix + '/'
        for unit in units:
            group = files[unit['first'] : unit['first'] + unit['count']]
            uris = [prefix + f.name for f in group]
            data = {field: uris if len(uris) > 1 else uris[0]}
            if unit['trace_count'] < group[0].n_traces:
                data.update(trace_start=unit['trace_start'], trace_count=unit['trace_count'])
            stem = os.path.splitext(group[0].name)[0]
            suffix = f'_tr{unit["trace_start"]}' if 'trace_start' in data else ''
            with open(os.path.join(out_dir, f'{stem}{suffix}.json'), 'w') as fh:
                json.dump({'data': data}, fh, indent=2)
        summary = summarize(files, skipped, units)
        self.stdout.write(
            self.style.SUCCESS(
                f'Wrote {len(units)} task files for {summary["file_count"]} files '
                f'({len(summary["segments"])} continuous segments) to {out_dir}'
            )
        )
        for s in skipped:
            self.stdout.write(f'skipped {s["name"]}: {s["reason"]}')
