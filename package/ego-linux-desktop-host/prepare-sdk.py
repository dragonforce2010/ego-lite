#!/usr/bin/env python3
"""Prepare a verified, pinned SDK for the opt-in reference host."""
import argparse
import hashlib
from pathlib import Path
import stat
import tempfile
import urllib.request
import zipfile

ROOT = Path(__file__).resolve().parent
SDK_VERSION = '2.3.0'
SDK_URL = 'https://github.com/citrolabs/ego-lite/releases/download/v2.3.0/ego-browser-v2.3.0.zip'
SDK_SHA256 = '0f4ad8bade2472d3141d9e580ebfeda617644628ca7a4bc516351f2b27f7747a'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--archive', type=Path,
                        help='Use a pre-downloaded SDK ZIP; the pinned digest is still required')
    args = parser.parse_args()
    target = ROOT / 'sdk'
    if target.exists() or target.is_symlink():
        raise RuntimeError('SDK directory already exists; use a fresh checkout')
    # Validate and adapt in a private temporary stage before making it visible.
    with tempfile.TemporaryDirectory(prefix='.sdk-', dir=ROOT) as temporary:
        stage = Path(temporary)
        archive = stage / 'sdk.zip'
        # Build systems may own authenticated caching and bounded download retries.
        # Both paths use the same size, digest, extraction and adaptation checks.
        with (args.archive.open('rb') if args.archive else
              urllib.request.urlopen(SDK_URL, timeout=60)) as response, archive.open('xb') as output:
            digest = hashlib.sha256()
            total = 0
            while chunk := response.read(65536):
                total += len(chunk)
                if total > 32 * 1024 * 1024:
                    raise RuntimeError('SDK archive exceeds the size limit')
                digest.update(chunk)
                output.write(chunk)
        if digest.hexdigest() != SDK_SHA256:
            raise RuntimeError('SDK SHA-256 mismatch')
        extracted = stage / 'payload'
        extracted.mkdir()
        total = 0
        with zipfile.ZipFile(archive) as package:
            for item in package.infolist():
                entry = Path(item.filename)
                total += item.file_size
                if entry.is_absolute() or '..' in entry.parts or stat.S_ISLNK(item.external_attr >> 16) or total > 64 * 1024 * 1024:
                    raise RuntimeError('Unsafe SDK archive entry')
                destination = extracted / entry
                if item.is_dir():
                    destination.mkdir(parents=True, exist_ok=True)
                else:
                    destination.parent.mkdir(parents=True, exist_ok=True)
                    with destination.open('xb') as output:
                        output.write(package.read(item))
        bundle = extracted / 'index.js'
        text = bundle.read_text()
        # Keep the experimental host independent of native-app releases. The
        # original SDK bytes are pinned above; only these two hooks are adapted.
        clipboard = 'function beginNativeClipboardTransaction(input, platform = process.platform) {'
        identity = 'return `browser-host:${parentPid}`;'
        if text.count(clipboard) != 1 or text.count(identity) != 1:
            raise RuntimeError('Pinned SDK adaptation anchor changed')
        text = text.replace(
            clipboard,
            clipboard + '\n    if (platform === "linux" && typeof globalThis.ego?.beginClipboardTransaction === "function") return globalThis.ego.beginClipboardTransaction(input);',
            1,
        )
        text = text.replace(
            identity,
            'return typeof globalThis.ego?.browserInstanceId === "string" ? globalThis.ego.browserInstanceId : `browser-host:${parentPid}`;',
            1,
        )
        bundle.write_text(text)
        (extracted / 'LICENSE').write_bytes((ROOT.parents[1] / 'LICENSE').read_bytes())
        (extracted / 'SOURCE.txt').write_text(
            f'SDK v{SDK_VERSION}\n'
            f'Original SHA-256: {SDK_SHA256}\n'
            'Adaptations: Linux clipboard transaction; host instance identity\n'
            f'Adapted bundle SHA-256: {hashlib.sha256(bundle.read_bytes()).hexdigest()}\n'
        )
        extracted.rename(target)
    print(f'Prepared verified SDK v{SDK_VERSION}; only the two documented host adapters were applied')


if __name__ == '__main__':
    main()
