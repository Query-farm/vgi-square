#!/usr/bin/env python3
"""Build the native release archive, then test the extracted binary outside the checkout.

uv run --no-project --with duckdb==2.0.1 --with cryptography==51.0.1 python ci/package-local.py
The resulting unsigned candidate is local only; release CI signs and publishes artifacts.
"""
import hashlib
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import tarfile
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]
name = json.loads((ROOT/'.vgi-starter.json').read_text())['name']
version = json.loads((ROOT/'package.json').read_text())['version']
machine = platform.machine().lower()
arch = 'arm64' if machine in ['aarch64','arm64'] else 'amd64' if machine in ['x86_64','amd64'] else None
system = {'Darwin':'osx','Linux':'linux','Windows':'windows'}.get(platform.system())
if not system or not arch:
    raise SystemExit('Unsupported native release platform')
platform_name = f'{system}_{arch}'
binary = f'vgi-{name}-worker' + ('.exe' if os.name == 'nt' else '')
stem = f'vgi-{name}-v{version}-{platform_name}'
dist = ROOT/'dist'
dist.mkdir(exist_ok=True)
subprocess.run(['bun','build','src/worker.ts','--compile','--outfile',str(dist/binary)],cwd=ROOT,check=True)
with tempfile.TemporaryDirectory(prefix=f'vgi-{name}-archive-') as temporary:
    stage = Path(temporary)/'stage'; stage.mkdir()
    for source in [dist/binary, ROOT/'README.md', ROOT/'LICENSE']:
        target = stage/source.name
        shutil.copyfile(source,target)
        target.chmod(0o755 if source.name == binary else 0o644)
    archive = dist/f'{stem}.tar.gz'
    with tarfile.open(archive,'w:gz') as package:
        for file in sorted(stage.iterdir()): package.add(file,arcname=file.name)
    archives = [archive]
    if os.name == 'nt':
        archive_zip = dist/f'{stem}.zip'
        with zipfile.ZipFile(archive_zip,'w',zipfile.ZIP_DEFLATED) as package:
            for file in sorted(stage.iterdir()): package.write(file,file.name)
        archives.insert(0,archive_zip)
    (dist/f'{stem}.sha256').write_text(''.join(f'{hashlib.sha256(file.read_bytes()).hexdigest()}  {file.name}\n' for file in archives))
    extracted = Path(temporary)/'extracted'; extracted.mkdir()
    archive = archives[0]
    if archive.suffix == '.zip':
        with zipfile.ZipFile(archive) as package: package.extractall(extracted)
    else:
        with tarfile.open(archive) as package: package.extractall(extracted,filter='data')
    subprocess.run([sys.executable,str(ROOT/'ci/verify-runtime.py'),'--worker',str(extracted/binary),'--report',str(dist/f'{stem}.verification.json')],check=True,cwd=temporary)
    report = json.loads((dist/f'{stem}.verification.json').read_text())
    report['archive'] = {'name': archive.name, 'sha256': hashlib.sha256(archive.read_bytes()).hexdigest()}
    (dist/f'{stem}.verification.json').write_text(json.dumps(report,indent=2)+'\n')
print(json.dumps({'archive':str(archive),'verification':str(dist/f'{stem}.verification.json')}))
