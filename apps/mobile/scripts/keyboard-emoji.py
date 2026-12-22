"""Rebuild the offline emoji search index with python3 scripts/keyboard-emoji.py."""

import gzip
import hashlib
import io
import json
from pathlib import Path
import tarfile
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
URL = "https://registry.npmjs.org/cldr-annotations-full/-/cldr-annotations-full-46.1.0.tgz"
SHA256 = "dceec626993464a8e5a0e492c3e89c3ab47abd55f30b36ebd1fd1f28549ac350"
LANGUAGES = "ar cs da de el en es et fi fr he hu it lt lv nl no pl pt ro ru sk sv tr uk".split()


def generate(source):
    if hashlib.sha256(source).hexdigest() != SHA256:
        raise ValueError("Unexpected CLDR archive digest")
    with tarfile.open(fileobj=io.BytesIO(source)) as archive:
        files = {"LICENSE": archive.extractfile("package/LICENSE").read().decode()}
        for code in LANGUAGES:
            path = f"package/annotations/{code}/annotations.json"
            records = json.load(archive.extractfile(path))["annotations"]["annotations"]
            lines = []
            for emoji, names in records.items():
                words = " ".join(names.get("tts", []) + names.get("default", []))
                keywords = " ".join(dict.fromkeys(words.lower().split()))
                if keywords:
                    lines.append(f"{emoji}\t{keywords}")
            files[code] = "\n".join(lines)
    data = json.dumps(files, ensure_ascii=False, separators=(",", ":")).encode()
    output = ROOT / "keyboard-extension" / "KeyboardEmojiKeywords.gz"
    output.write_bytes(gzip.compress(data, compresslevel=9, mtime=0))


if __name__ == "__main__":
    with urllib.request.urlopen(URL, timeout=30) as response:
        generate(response.read())
