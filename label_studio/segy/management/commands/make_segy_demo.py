"""Write demo SEG-Y files with synthetic data: shot gathers (first breaks) and an earthquake record (P/S phases)."""

import json
import os
from datetime import datetime, timedelta

from django.core.management.base import BaseCommand
from segy.synthetic import (
    earthquake_record,
    microseismic_array,
    shot_gather,
    write_segy,
)


class Command(BaseCommand):
    help = 'Write demo SEG-Y files: <path> with shot gathers and <path stem>_earthquake.sgy with a local event'

    def add_arguments(self, parser):
        parser.add_argument('path', nargs='?', default='demo_shots.sgy')
        parser.add_argument('--shots', type=int, default=5)
        parser.add_argument('--traces', type=int, default=120)
        parser.add_argument('--samples', type=int, default=1500)
        parser.add_argument(
            '--series',
            metavar='DIR',
            help='Also write a directory of sequential 20 s microseismic files named YYMMDDHHMMSS.SGY '
            '(4 continuous files, a 1 min gap, then 2 more)',
        )

    def handle(self, path, shots, traces, samples, series=None, **options):
        if series:
            self.write_series(series)
        gathers, offsets = [], []
        for i in range(shots):
            data, off, _ = shot_gather(
                n_traces=traces,
                n_samples=samples,
                seed=i,
                source_offset=(i + 1) * traces / (shots + 1) * 25,
            )
            gathers.append(data)
            offsets.append(off)
        write_segy(
            path,
            gathers,
            dt_ms=2.0,
            offsets=offsets,
            fmt=1,
            text='DEMO SHOT GATHERS (IBM FLOAT)',
        )
        self.stdout.write(self.style.SUCCESS(f'Wrote {shots} shot gathers x {traces} traces to {path}'))

        eq_path = os.path.splitext(path)[0] + '_earthquake.sgy'
        data, distances, _, _ = earthquake_record()
        write_segy(
            eq_path,
            [data],
            dt_ms=10.0,
            offsets=[distances],
            fmt=5,
            text='DEMO LOCAL EARTHQUAKE',
        )
        self.stdout.write(self.style.SUCCESS(f'Wrote earthquake record ({len(data)} stations) to {eq_path}'))

    def write_series(self, directory, n_files=6, file_seconds=20, sensors=130, fs_hz=2000.0):
        os.makedirs(directory, exist_ok=True)
        # seed 2 puts events in every pair of files
        data, positions, events = microseismic_array(
            n_sensors=sensors, duration_s=n_files * file_seconds, fs_hz=fs_hz, n_events=10, seed=2
        )
        per_file = int(file_seconds * fs_hz)
        t = datetime(2024, 3, 1, 12, 0, 0)
        starts = []
        for i in range(n_files):
            if i == 4:
                t += timedelta(minutes=1)  # a gap: the last files form a second continuous segment
            name = t.strftime('%y%m%d%H%M%S') + '.SGY'
            starts.append((name, t))
            chunk = data[:, i * per_file : (i + 1) * per_file]
            write_segy(
                os.path.join(directory, name),
                [chunk],
                dt_ms=1000.0 / fs_hz,
                offsets=[positions],
                fmt=5,
                text=f'DEMO MICROSEISMIC SERIES FILE {i + 1}/{n_files}',
            )
            t += timedelta(seconds=file_seconds)

        # answer key: P/S arrival per channel as file name + time within the file + wall-clock time
        def locate(ms):
            k = min(int(ms // (file_seconds * 1000)), n_files - 1)
            name, start = starts[k]
            within = ms - k * file_seconds * 1000
            return {
                'file': name,
                'time_ms': round(within, 2),
                'clock': (start + timedelta(milliseconds=within)).isoformat(),
            }

        key = [
            {
                'origin': locate(e['origin_s'] * 1000),
                'p': [locate(ms) for ms in e['p_ms']],
                's': [locate(ms) for ms in e['s_ms']],
            }
            for e in events
        ]
        with open(os.path.join(directory, 'events.json'), 'w') as fh:
            json.dump(key, fh)
        self.stdout.write(
            self.style.SUCCESS(f'Wrote {n_files} files of {file_seconds} s x {sensors} sensors to {directory}')
        )
