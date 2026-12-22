"""Write a ZIP from CI build outputs in a fresh staging directory."""
import os
from pathlib import Path
import shutil
import sys
import zipfile

platform = sys.argv[1]
bundle = Path("bundle")
if platform.startswith("windows"):
    shutil.copytree("runtime/CargoXXL",bundle,dirs_exist_ok=True)
    shutil.copytree("public",bundle/"public")
    for f in ("VERSION","schema.sql","OCR-LICENSES.txt","PDD-LICENSES.txt"):
        shutil.copyfile(f,bundle/f)
else:
    (bundle/"container").unlink()
(bundle/"platform").write_text(platform)
shutil.copyfile("README.md",bundle/"README.md")
Path("dist").mkdir(exist_ok=True)
with zipfile.ZipFile("dist/cargo-xxl-"+platform+".zip","w",zipfile.ZIP_DEFLATED) as z:
    for f in sorted(bundle.rglob("*")):
        if f.is_dir():
            continue
        rel = f.relative_to(bundle)
        if (f.is_symlink() or {"data","backups",".git","__pycache__"}.intersection(rel.parts)
                or f.suffix.lower() in (".key",".sqlite3",".db",".env",".pdf",".bak",".csv")):
            raise ValueError(f"Unexpected package member {rel}")
        z.write(f,rel.as_posix())
