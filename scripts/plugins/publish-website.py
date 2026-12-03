"""Manage atomic website catalog activation through the existing current pointer."""
import base64
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tempfile


METADATA = {'index-v4.json', 'catalog-v4.json', 'trust-desktop.json'}
ASSET = re.compile(
    r'packages/[a-z0-9.-]+/[0-9.]+/[a-f0-9]{64}\.bmplugin'
    r'|assets/[a-z0-9.-]+/[a-z0-9][a-z0-9.-]*\.(?:png|jpe?g|webp)'
)


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def fingerprint(directory):
    return {name: digest(directory / name) for name in METADATA}


def active(root):
    current = root / 'current'
    release = current.resolve(strict=True)
    if not current.is_symlink() or release.parent != root or not release.is_dir():
        raise ValueError('Invalid active directory')
    return os.readlink(current), release


def switch(root, target):
    with tempfile.TemporaryDirectory(prefix='.catalog-link-', dir=root) as temp:
        link = Path(temp) / 'current'
        link.symlink_to(target)
        os.replace(link, root / 'current')


def update(root, command, args):
    pointer, release = active(root)
    if command in {'check', 'stage', 'activate'} and fingerprint(release) != args['previous']:
        raise ValueError('Active website catalog changed')
    if command == 'check':
        if not os.access(root, os.W_OK | os.X_OK):
            raise ValueError('Publishing directory is unavailable')
        return {}
    if command == 'stage':
        files = args['files']
        if not set(files).issuperset(METADATA):
            raise ValueError('Incomplete candidate')
        stage = Path(tempfile.mkdtemp(prefix='v4-', dir=root))
        try:
            # Keep older distribution formats and unchanged URLs available.
            shutil.copytree(release, stage, symlinks=True, dirs_exist_ok=True)
            for name, descriptor in files.items():
                if name not in METADATA and not ASSET.fullmatch(name):
                    raise ValueError('Unexpected candidate path')
                dest = stage / name
                if not dest.resolve().is_relative_to(stage) or dest.is_symlink():
                    raise ValueError('Unsafe website destination')
                content = base64.b64decode(descriptor['content'], validate=True)
                if hashlib.sha256(content).hexdigest() != descriptor['hash']:
                    raise ValueError('Candidate file differs from the verified upload')
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(content)
                dest.chmod(0o644)
            if fingerprint(stage) != args['next']:
                raise ValueError('Staged metadata differs from the verified candidate')
            stage.chmod(release.stat().st_mode & 0o777)
            return {'pointer': pointer, 'target': stage.name}
        except BaseException:
            shutil.rmtree(stage)
            raise
    target = args['target']
    if not re.fullmatch(r'v4-[a-z0-9_]+', target):
        raise ValueError('Invalid staged website version')
    stage = root / target
    if stage.is_symlink():
        raise ValueError('Invalid staged website directory')
    if command == 'activate':
        if pointer != args['pointer'] or fingerprint(stage) != args['next']:
            raise ValueError('Website changed during deployment')
        switch(root, target)
    elif command == 'rollback':
        if pointer == target:
            previous = (root / args['pointer']).resolve(strict=True)
            if previous.parent != root or fingerprint(previous) != args['previous']:
                raise ValueError('Previous website snapshot changed')
            switch(root, args['pointer'])
    elif command == 'discard':
        if pointer != target and stage.is_dir():
            shutil.rmtree(stage)
    else:
        raise ValueError('Unknown publishing operation')
    return {}


root = Path(sys.argv[1]).resolve(strict=True)
command = sys.argv[2]
args = json.load(sys.stdin)
if command == 'check':
    # A smoke run must never create even a lock file on the live volume.
    result = update(root, command, args)
else:
    with (root / '.catalog-publisher.lock').open('a', encoding='utf-8') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        result = update(root, command, args)
print(json.dumps(result))
