from django.urls import path

from . import api

app_name = 'segy'

urlpatterns = [
    path('api/segy/<int:pk>/traces', api.SegyTracesAPI.as_view(), name='segy-traces'),
    path('api/segy/<int:pk>/info', api.SegyInfoAPI.as_view(), name='segy-info'),
    path(
        'api/segy/projects/<int:pk>/picks.csv',
        api.SegyPicksExportAPI.as_view(),
        name='segy-picks-export',
    ),
    path('api/segy/tasks/<int:pk>/traces', api.SegyTaskTracesAPI.as_view(), name='segy-task-traces'),
    path(
        'api/segy/series/<int:pk>/traces',
        api.SegySeriesTracesAPI.as_view(),
        name='segy-series-traces',
    ),
    path(
        'api/segy/projects/<int:pk>/import-directory',
        api.SegyDirectoryImportAPI.as_view(),
        name='segy-import-directory',
    ),
    path('samples/seismic', api.SegySampleAPI.as_view(), name='segy-sample'),
]
