"""Package the selected catalog's original documents and map images."""
import hashlib
import json
import os
from pathlib import Path
import re
import sys
import tempfile
from zipfile import ZipFile


def component(value):
    name = re.sub(r'[^\w -]+', '_', value).strip()[:80] or 'Unspecified'
    if re.fullmatch(r'CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9]', name, re.I):
        name = '_' + name
    return name


def export(destination, entries):
    if destination.suffix.lower() != '.zip' or destination.exists():
        raise ValueError('Choose a new .zip file.')
    used = set()
    with tempfile.TemporaryDirectory(dir=destination.parent) as temp:
        archive = Path(temp) / 'collection.zip'
        with ZipFile(archive, 'w') as bundle:
            for path, expected, folder, category, recording, item, extension in entries:
                parts = [folder]
                if category or folder == 'Documents':
                    parts.append(component(category))
                parts.append(component(recording or item))
                stem = '/'.join(parts)
                name = f'{stem}.{extension}'
                suffix = 1
                while name.casefold() in used:
                    suffix += 1
                    name = f'{stem}-{suffix}.{extension}'
                used.add(name.casefold())
                digest = hashlib.sha256()
                with open(path, 'rb') as source, bundle.open(name, 'w', force_zip64=True) as target:
                    while chunk := source.read(1024 * 1024):
                        digest.update(chunk)
                        target.write(chunk)
                if digest.hexdigest() != expected.lower():
                    raise ValueError(f'Catalog hash mismatch for {name}.')
        # On Windows rename fails atomically if another export claimed the destination.
        os.rename(archive, destination)


if __name__ == '__main__':
    export(Path(sys.argv[1]), json.load(sys.stdin))
