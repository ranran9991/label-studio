"""A directory of sequential SEG-Y files imported into a project (see segy/series.py)."""

from django.conf import settings
from django.db import models


class SegySeries(models.Model):
    project = models.ForeignKey('projects.Project', on_delete=models.CASCADE, related_name='segy_series')
    directory = models.TextField(help_text='Absolute path of the directory on the server')
    files = models.JSONField(
        default=list,
        help_text='Files in time order: name, start, n_traces, n_samples, dt_ms',
    )
    created_by = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, on_delete=models.SET_NULL, related_name='+')
    created_at = models.DateTimeField(auto_now_add=True)

    def has_permission(self, user):
        return self.project.has_permission(user)

    def __str__(self):
        return f'{self.directory} ({len(self.files)} files)'
