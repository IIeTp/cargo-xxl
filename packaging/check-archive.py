"""Refuse runtime data in ZIP distributions and application layers of images."""
from pathlib import Path
import tarfile
import zipfile


def validate(name, stream):
    name=name.removeprefix("./").lstrip("/")
    if not name or not stream:
        return
    path=Path(name)
    if {"data","backups",".git",".env","tests"}.intersection(path.parts):
        raise ValueError(f"Unexpected directory: {name}")
    if path.suffix.lower() in {".db",".key",".sqlite",".sqlite3",".bak",".csv",".xlsx",".pdf",".pem"}:
        raise ValueError(f"Unexpected file: {name}")
    if stream.read(16)==b"SQLite format 3\0":
        raise ValueError(f"Unexpected SQLite database: {name}")


for archive in Path("dist").glob("*.zip"):
    with zipfile.ZipFile(archive) as z:
        for member in z.namelist():
            with z.open(member) as f:
                validate(member,f)
    print("Checked",archive)

for archive in Path("dist").glob("*.tar.gz"):
    import json
    with tarfile.open(archive) as image:
        manifest=json.load(image.extractfile("manifest.json"))
        for layer in manifest[0]["Layers"]:
            with tarfile.open(fileobj=image.extractfile(layer),mode="r|*") as t:
                for file in t:
                    name=file.name.removeprefix("./").lstrip("/")
                    if file.isfile() and name.startswith(("app/","data/")):
                        validate(name,t.extractfile(file))
    print("Checked",archive)
