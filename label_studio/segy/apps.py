from django.apps import AppConfig


class SegyConfig(AppConfig):
    default_auto_field = 'django.db.models.AutoField'
    name = 'segy'
    verbose_name = 'SEG-Y seismic data'
