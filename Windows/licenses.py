"""Collect original notices in the portable distribution, alongside the DLLs."""
import importlib.metadata
import shutil
import sys
import urllib.request
from pathlib import Path

TEXTS = {
    "LGPL-3.0.txt": "https://raw.githubusercontent.com/qt/qtbase/v6.10.0/LICENSES/LGPL-3.0-only.txt",
    "GPL-3.0.txt": "https://raw.githubusercontent.com/qt/qtbase/v6.10.0/LICENSES/GPL-3.0-only.txt",
    "LGPL-2.1.txt": "https://raw.githubusercontent.com/FFmpeg/FFmpeg/n7.1/COPYING.LGPLv2.1",
    "Apache-2.0.txt": "https://www.apache.org/licenses/LICENSE-2.0.txt",
    "PyAudioWPatch.txt": "https://raw.githubusercontent.com/s0d3s/PyAudioWPatch/master/LICENSE.txt",
    "PortAudio.txt": "https://raw.githubusercontent.com/PortAudio/portaudio/v19.7.0/LICENSE.txt",
}


def collect(target):
    for name, url in TEXTS.items():
        with urllib.request.urlopen(url, timeout=30) as response:
            text = response.read()
        if len(text) < 500 or b"<html" in text.lower():
            raise ValueError(f"Invalid license downloaded for {name}")
        (target / name).write_bytes(text)
    shutil.copyfile(Path(sys.base_prefix) / "LICENSE.txt", target / "Python.txt")
    for dist in importlib.metadata.distributions():
        name = dist.metadata["Name"]
        for file in dist.files or []:
            if ".dist-info" in str(file) and file.name.lower().startswith(("license", "copying", "notice")):
                shutil.copyfile(dist.locate_file(file), target / f"{name}-{file.name}")


if __name__ == "__main__":
    collect(Path(sys.argv[1]))
