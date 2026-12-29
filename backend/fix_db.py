from django.apps import apps
from django.db import connection

for model in apps.get_app_config("api").get_models():
    table = model._meta.db_table
    known = {f.column for f in model._meta.local_fields}
    with connection.cursor() as c:
        for col in connection.introspection.get_table_description(c, table):
            if col.name not in known and not col.null_ok and col.default is None:
                c.execute(f'ALTER TABLE "{table}" ALTER COLUMN "{col.name}" DROP NOT NULL')
                print("FIXED:", table, col.name)