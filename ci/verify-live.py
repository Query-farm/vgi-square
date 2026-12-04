"""Read-only stock-DuckDB smoke test. Never prints records or credentials."""
import argparse
import json
import tempfile
from pathlib import Path
import duckdb

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--credentials-file', type=Path, required=True)
args = parser.parse_args()
key = json.loads(args.credentials_file.read_text())['square']['access_token']
worker = Path(__file__).resolve().parents[1] / 'bin/vgi-square-worker'
def sql_literal(value):
    return "'" + str(value).replace("'", "''") + "'"

try:
    with tempfile.TemporaryDirectory(prefix='vgi-square-live-') as directory:
        connection = duckdb.connect(config={'extension_repository_directory': directory})
        connection.execute("SET allow_extension_repositories = 'allowed'")
        connection.execute("CREATE EXTENSION REPOSITORY query_farm WITH PREFIX 'https://duckdb-extensions.query.farm'")
        connection.execute('INSTALL vgi FROM query_farm; LOAD vgi FROM query_farm')
        connection.execute("ATTACH 'square' (TYPE vgi, LOCATION " + sql_literal(worker) + ')')
        connection.execute("CREATE SECRET square_live (TYPE square, ENVIRONMENT 'sandbox', ACCESS_TOKEN " + sql_literal(key) + ')')
        results = {}
        failed = False
        for name in ['main.locations', 'main.merchants', 'commerce.orders', 'commerce.customers', 'commerce.products', 'commerce.refunds']:
            try:
                count = connection.execute(f'SELECT count(*) FROM (SELECT * FROM square.{name} LIMIT 5)').fetchone()[0]
                results[name] = {'status': 'passed', 'sample_rows': count}
            except Exception as error:
                failed = True
                results[name] = {'status': 'failed', 'error': str(error).replace(key, '<redacted>')}
        connection.close()
        print(json.dumps({'engine': 'stock DuckDB', 'version': duckdb.__version__, 'read_only': True, 'results': results}, indent=2))
        raise SystemExit(1 if failed else 0)
except Exception as error:
    print(str(error).replace(key, '<redacted>'))
    raise SystemExit(1)
