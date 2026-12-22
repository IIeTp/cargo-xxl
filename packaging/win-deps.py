"""Bundle only imported UCRT64 libraries with their package notices."""
from pathlib import Path
import re, shutil, subprocess
source = Path('/ucrt64/bin')
dest = Path('bundle')
dest.mkdir(exist_ok=True)
files = [Path('build/cargo.exe'), source/'pdftotext.exe']
available = {f.name.lower():f for f in source.glob('*.dll')}
copied = set()
while files:
    file = files.pop()
    if file.name.lower() in copied:
        continue
    copied.add(file.name.lower())
    shutil.copyfile(file, dest/file.name)
    headers = subprocess.check_output(['objdump','-p',file]).decode(errors='replace')
    for dll in re.findall(r'DLL Name: ([^\s]+)',headers):
        if dll.lower() in available:
            files.append(available[dll.lower()])
    if file.parent != source:
        continue
    package = subprocess.check_output(['pacman','-Qqo',file],text=True).strip()
    for path in subprocess.check_output(['pacman','-Qlq',package],text=True).splitlines():
        p=Path(path)
        if '/share/licenses/' in path and p.is_file():
            out=dest/'licenses'/package
            out.mkdir(parents=True,exist_ok=True)
            shutil.copyfile(p,out/p.name)
print('Packaged',len(copied),'Windows binaries')
