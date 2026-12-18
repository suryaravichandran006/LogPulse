"""Restore ignored LogHub files on a clean checkout. Requires curl and Python 3."""
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory
import json
import subprocess
import tarfile
import zipfile

ROOT = Path(__file__).resolve().parents[1] / "data" / "loghub"
FILES = json.loads((ROOT / "manifest.json").read_text())["files"]


def download(meta, destination):
    headers = [arg for name, value in meta.get("headers", {}).items()
               for arg in ("-H", f"{name}: {value}")]
    subprocess.run(["curl", "--fail", "--silent", "--show-error", "--location",
                    "--retry", "3", "--max-time", "600", "--proto", "=https",
                    "--proto-redir", "=https", *headers,
                    "-o", str(destination), meta["url"]], check=True)


def provision(name, work):
    meta = FILES[name]
    target = ROOT / name
    if target.exists():
        if sha256(target.read_bytes()).hexdigest() != meta["sha256"]:
            raise ValueError(f"Checksum mismatch in {name}. Refusing to overwrite.")
        return
    if not name.endswith(".log"):
        raise FileNotFoundError(f"Restore tracked labels from git: {name}")
    source = work / "source"
    download(meta, source)
    if name == "BGL_2005-06-08.log":
        # Match the calendar date printed in column 3, not the Unix UTC day.
        with zipfile.ZipFile(source) as archive:
            member, = [m for m in archive.namelist() if Path(m).name == "BGL.log"]
            with archive.open(member) as stream:
                data = b"".join(line for line in stream
                                if line.split(None, 3)[2:3] == [b"2005.06.08"])
    elif name == "OpenStack_abnormal.log":
        with tarfile.open(source, "r:gz") as archive:
            member, = [m for m in archive if m.isfile()
                       and Path(m.name).name.lower() == "openstack_abnormal.log"]
            data = archive.extractfile(member).read()
    else:
        data = source.read_bytes()
    if sha256(data).hexdigest() != meta["sha256"]:
        raise ValueError(f"Upstream checksum mismatch for {name}")
    with target.open("xb") as output:
        output.write(data)
    print("Verified and restored", name)


if __name__ == "__main__":
    with TemporaryDirectory() as temp:
        for filename in FILES:
            provision(filename, Path(temp))
