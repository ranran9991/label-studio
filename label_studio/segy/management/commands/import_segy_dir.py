"""Import a directory of sequential SEG-Y files (YYMMDDHHMMSS.SGY) into a project from the command line."""

import json

from django.core.management.base import BaseCommand, CommandError
from projects.models import Project
from segy.importer import import_directory
from segy.series import SeriesError, resolve_directory


class Command(BaseCommand):
    help = 'Import a directory of sequential SEG-Y files named YYMMDDHHMMSS.SGY into a project'

    def add_arguments(self, parser):
        parser.add_argument('project_id', type=int)
        parser.add_argument('directory')
        parser.add_argument(
            '--files-per-task',
            type=int,
            default=None,
            help='Override filesPerTask of the config',
        )
        parser.add_argument('--dry-run', action='store_true', help='Only show what would be imported')

    def handle(self, project_id, directory, files_per_task, dry_run, **options):
        try:
            project = Project.objects.get(pk=project_id)
        except Project.DoesNotExist:
            raise CommandError(f'Project {project_id} does not exist')
        try:
            # shell users may read any directory, so no root restriction here
            path = resolve_directory(directory, None)
            summary = import_directory(project, project.created_by, path, files_per_task, commit=not dry_run)
        except SeriesError as exc:
            raise CommandError(str(exc))
        summary.pop('task_ids', None)
        self.stdout.write(json.dumps(summary, indent=2))
