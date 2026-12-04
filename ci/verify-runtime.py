#!/usr/bin/env python3
"""Verify a release binary or Docker image with stock DuckDB and Orchard Passes.

Run with: uv run --no-project --with duckdb==2.0.1 --with cryptography==51.0.1
          python ci/verify-runtime.py --worker /path/to/extracted/binary
For an image, run on Linux with Docker: --image worker:candidate.
All API data and JWT keys are disposable fixtures. No vendor account is used.
"""
import argparse
import base64
import contextlib
import hashlib
import json
import os
from pathlib import Path
import queue
import re
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from socketserver import TCPServer

import duckdb
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature



class LoopbackHTTPServer(ThreadingHTTPServer):
    """Fixture servers need no reverse-DNS lookup during HTTPServer.server_bind."""
    def server_bind(self):
        TCPServer.server_bind(self)
        self.server_name = 'localhost'
        self.server_port = self.server_address[1]


ROOT = Path(__file__).resolve().parents[1]
CATALOG = json.loads((ROOT/'.vgi-starter.json').read_text())['name']
ISSUER = 'https://issuer.orchard.test'
AUDIENCE = 'https://desk.orchard.test/d/readiness'
BASE_ENV = {k: v for k, v in os.environ.items() if not k.startswith('VGI_') and k not in ['KLAVIYO_API_KEY', 'SQUARE_ACCESS_TOKEN']}
TOKENS = []
CHECKS = []

def check(name, condition):
    if not condition:
        raise AssertionError(name)
    CHECKS.append(name)

def literal(value):
    return "'" + str(value).replace("'", "''") + "'"

def b64(value):
    return base64.urlsafe_b64encode(value).decode().rstrip('=')

PRIVATE_KEY = ec.generate_private_key(ec.SECP256R1())
PUBLIC = PRIVATE_KEY.public_key().public_numbers()
JWK = {'kty': 'EC', 'crv': 'P-256', 'kid': 'readiness', 'alg': 'ES256', 'use': 'sig',
       'x': b64(PUBLIC.x.to_bytes(32, 'big')), 'y': b64(PUBLIC.y.to_bytes(32, 'big'))}

def mint(**overrides):
    now = int(time.time())
    payload = dict(iss=ISSUER, aud=AUDIENCE, sub='fixture-user', kind='user',
                   email='fixture@example.invalid', email_verified=True, name='Fixture',
                   org_id='fixture-org', org_name='Fixture', client_id='vgi-duckdb',
                   iat=now, nbf=now, exp=now+900, jti='readiness')
    payload.update(overrides)
    unsigned = b64(json.dumps({'alg': 'ES256', 'typ': 'at+jwt', 'kid': 'readiness'}).encode()) + '.' + b64(json.dumps(payload).encode())
    r, s = decode_dss_signature(PRIVATE_KEY.sign(unsigned.encode(), ec.ECDSA(hashes.SHA256())))
    token = unsigned + '.' + b64(r.to_bytes(32, 'big') + s.to_bytes(32, 'big'))
    TOKENS.append(token)
    return token

class JwksHandler(BaseHTTPRequestHandler):
    def log_message(self, *_): pass
    def do_GET(self):
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Cache-Control', 'max-age=60')
        self.end_headers()
        self.wfile.write(json.dumps({'keys': [JWK]}).encode())

@contextlib.contextmanager
def started(command, env, cwd):
    with tempfile.TemporaryFile(mode='w+b') as errors:
        process = subprocess.Popen(command, cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                                   stdout=subprocess.PIPE, stderr=errors)
        lines = queue.Queue()
        def read_output():
            for line in process.stdout:
                lines.put(line.decode(errors='replace').strip())
            lines.put(None)
        threading.Thread(target=read_output, daemon=True).start()
        try:
            deadline = time.monotonic() + 30
            while time.monotonic() < deadline:
                try: line = lines.get(timeout=1)
                except queue.Empty: continue
                if line is None: break
                match = re.fullmatch(r'PORT:(\d+)', line)
                if match:
                    yield process, int(match[1])
                    return
            errors.seek(0)
            raise RuntimeError(f'{Path(command[0]).name} subprocess did not become ready (exit={process.poll()}): ' + errors.read().decode(errors='replace')[-2000:])
        finally:
            process.terminate()
            try: process.wait(timeout=5)
            except subprocess.TimeoutExpired: process.kill(); process.wait(timeout=5)
            errors.seek(0)
            log = errors.read().decode(errors='replace')
            check('worker logs contain no Orchard Pass', all(token not in log for token in TOKENS))

def http(url, method='GET', token=None):
    req = urllib.request.Request(url, method=method, headers={'Authorization': 'Bearer '+token} if token else {})
    try:
        with urllib.request.urlopen(req, timeout=10) as response: return response.status, response.headers
    except urllib.error.HTTPError as response: return response.code, response.headers

def query_checks(connection, location, mock_url, token=None):
    auth = ', bearer_token ' + literal(token) if token else ''
    connection.execute(f'ATTACH {literal(CATALOG)} (TYPE vgi, LOCATION {literal(location)}{auth})')
    if CATALOG == 'square':
        secret = f"TYPE square, ACCESS_TOKEN 'test-token', BASE_URL {literal(mock_url)}"
        count_sql = 'SELECT count(*) FROM square.main.locations'
        expected = 12
    else:
        secret = f"TYPE klaviyo, API_KEY 'test-token', BASE_URL {literal(mock_url)}, ALLOW_WRITES true"
        count_sql = 'SELECT count(*) FROM klaviyo.main.profiles(page_size := 2)'
        expected = 5
    connection.execute(f'CREATE SECRET fixture ({secret})')
    check('paged API read through SQL', connection.execute(count_sql).fetchone() == (expected,))
    if CATALOG == 'square':
        check('exact money and customer privacy', connection.execute("SELECT total::VARCHAR FROM square.commerce.orders WHERE order_id = 'ORD2USDWEB'").fetchone() == ('29.9900',))
        check('no inferred marketing consent', connection.execute("SELECT email, accepts_marketing FROM square.commerce.customers WHERE customer_id = 'CUST1'").fetchone() == (None, None))
    else:
        profile = json.dumps({'type': 'profile', 'attributes': {'external_id': 'fixture-customer'}})
        result = connection.execute(f"SELECT status, submitted_rows FROM klaviyo.main.import_profiles((SELECT {literal(profile)} AS payload))").fetchall()
        check('default dry run', result == [('dry_run', 1)])
        result = connection.execute(f"SELECT status, submitted_rows, job_id FROM klaviyo.main.import_profiles((SELECT {literal(profile)} AS payload), dry_run := false)").fetchall()
        check('explicit profile submission to fixture only', result == [('accepted', 1, 'job-1')])
        check('per-record import errors', connection.execute("SELECT count(*) FROM klaviyo.main.profile_import_errors('job-1', page_size := 1)").fetchone() == (3,))
    connection.execute('DROP SECRET fixture')
    rejected = False
    try: connection.execute(count_sql).fetchall()
    except Exception as error: rejected = 'secret' in str(error).lower()
    check('no credential retained after secret removal', rejected)
    connection.execute(f"CREATE SECRET fixture ({secret.replace('test-token', 'wrong-token')})")
    rejected = False
    try: connection.execute(count_sql).fetchall()
    except Exception as error: rejected = '401' in str(error)
    check('caller secrets remain isolated', rejected)
    connection.execute('DROP SECRET fixture')
    connection.execute(f'DETACH {CATALOG}')

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument('--worker', type=Path)
    group.add_argument('--image')
    parser.add_argument('--report', type=Path)
    args = parser.parse_args()
    check('stock DuckDB 2.0.1', duckdb.__version__ == '2.0.1')
    worker = args.worker.resolve() if args.worker else None
    artifact = {'binary': str(worker), 'sha256': hashlib.sha256(worker.read_bytes()).hexdigest()} if worker else {'image': args.image}
    jwks = LoopbackHTTPServer(('127.0.0.1', 0), JwksHandler)
    threading.Thread(target=jwks.serve_forever, daemon=True).start()
    container_name = f'vgi-readiness-{CATALOG}-{os.getpid()}'
    try:
        with tempfile.TemporaryDirectory(prefix='vgi-packaged-proof-') as directory:
            mock_env = {**BASE_ENV, 'MOCK_API_TOKEN': 'test-token', 'MOCK_API_FLAKY': '1'}
            with started([sys.executable, str(ROOT/'test/mock_api/server.py')], mock_env, directory) as (_, mock_port):
                check('fixture API ready', True)
                connection = duckdb.connect(config={'extension_repository_directory': directory})
                try:
                    connection.execute("SET allow_extension_repositories = 'allowed'")
                    connection.execute("CREATE EXTENSION REPOSITORY query_farm WITH PREFIX 'https://duckdb-extensions.query.farm'")
                    connection.execute('INSTALL vgi FROM query_farm; LOAD vgi FROM query_farm')
                    if worker:
                        protocol = connection.execute("SELECT protocol_version FROM vgi_protocols(?) WHERE protocol_name = 'vgi.v3'", [worker.as_posix()]).fetchall()
                        check('VGI protocol 3.4', len(protocol) == 1 and re.fullmatch(r'3\.4(?:\.\d+)?', protocol[0][0]) is not None)
                        query_checks(connection, worker.as_posix(), f'http://127.0.0.1:{mock_port}')
                        refused = subprocess.run([str(worker)], input=b'', capture_output=True, timeout=15, cwd=directory, env={**BASE_ENV, 'VGI_ORCHARD_HOSTED': '1'})
                        check('hosted stdio refuses startup', refused.returncode != 0 and b'hosted' in refused.stderr.lower())
                        refused = subprocess.run([str(worker), '--http', '--port', '0'], input=b'', capture_output=True, timeout=15, cwd=directory, env={**BASE_ENV, 'VGI_ORCHARD_HOSTED': '1'})
                        check('hosted HTTP refuses missing signing key', refused.returncode != 0 and b'VGI_SIGNING_KEY' in refused.stderr)
                        refused = subprocess.run([str(worker), '--http', '--port', '0'], input=b'', capture_output=True, timeout=15, cwd=directory, env={**BASE_ENV, 'VGI_ORCHARD_HOSTED': '1', 'VGI_SIGNING_KEY': '17'*32})
                        check('hosted HTTP refuses missing issuer', refused.returncode != 0 and b'VGI_JWT_ISSUER' in refused.stderr)
                    with socket.socket() as listener:
                        listener.bind(('127.0.0.1', 0)); port = listener.getsockname()[1]
                    env = {**BASE_ENV, 'VGI_ORCHARD_HOSTED': '1', 'VGI_JWT_ISSUER': ISSUER,
                           'VGI_JWT_AUDIENCE': AUDIENCE, 'VGI_JWT_JWKS_URI': f'http://127.0.0.1:{jwks.server_port}/jwks',
                           'VGI_SIGNING_KEY': '17'*32, 'PORT': str(port), 'KLAVIYO_API_KEY': 'must-not-be-used-in-hosted-mode'}
                    if worker:
                        command = [str(worker), '--http', '--port', str(port)]
                    else:
                        command = ['docker', 'run', '--rm', '--name', container_name, '--pull', 'never', '--network', 'host']
                        for key in ['VGI_ORCHARD_HOSTED','VGI_JWT_ISSUER','VGI_JWT_AUDIENCE','VGI_JWT_JWKS_URI','VGI_SIGNING_KEY','PORT','KLAVIYO_API_KEY']:
                            command += ['-e', key]
                        command += [args.image]
                        artifact['image_id'] = subprocess.check_output(['docker','image','inspect',args.image,'--format','{{.Id}}'], text=True).strip()
                    with started(command, env, directory) as (_, actual_port):
                        check('HTTP honors PORT', actual_port == port)
                        base = f'http://127.0.0.1:{port}'
                        check('anonymous HEAD health', http(base+'/health', 'HEAD')[0] == 200)
                        for path in ['/health', '/', '/vgi']:
                            status, headers = http(base+path)
                            check('unauthenticated request rejected '+path, status == 401 and 'invalid_token' in headers.get('WWW-Authenticate','') and 'resource_metadata' not in headers.get('WWW-Authenticate',''))
                        token = mint()
                        check('valid Pass accepted', http(base+'/health', token=token)[0] == 200)
                        for label, invalid in [('wrong audience',mint(aud='https://wrong.invalid')), ('wrong issuer',mint(iss='https://wrong.invalid')), ('expired',mint(exp=int(time.time())-300))]:
                            check(label+' rejected', http(base+'/health', token=invalid)[0] == 401)
                        query_checks(connection, base, f'http://127.0.0.1:{mock_port}', token)
                        if args.image:
                            uid = subprocess.check_output(['docker','exec',container_name,'id','-u'],text=True).strip()
                            check('container runs unprivileged', uid != '0')
                            health = json.loads(subprocess.check_output(['docker','inspect',container_name,'--format','{{json .Config.Healthcheck.Test}}'],text=True))
                            check('container declares a health check', health[0] == 'CMD-SHELL')
                            subprocess.run(['docker','exec',container_name,'sh','-c',health[1]],check=True,timeout=10)
                            check('container health check succeeds in hosted mode', True)
                finally:
                    connection.close()
    finally:
        jwks.shutdown(); jwks.server_close()
        if args.image:
            subprocess.run(['docker','rm','-f',container_name],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    result = {'catalog': CATALOG, 'status': 'passed', 'engine': 'stock DuckDB 2.0.1', 'artifact': artifact, 'checks': CHECKS}
    if args.report:
        args.report.parent.mkdir(parents=True,exist_ok=True)
        args.report.write_text(json.dumps(result,indent=2)+'\n')
    print(json.dumps(result,indent=2))

if __name__ == '__main__':
    try: main()
    except Exception as error:
        message = str(error)
        for token in TOKENS: message = message.replace(token, '<fixture-pass>')
        print(json.dumps({'status':'failed','error':message,'passed_checks':CHECKS}))
        raise SystemExit(1)
