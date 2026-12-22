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
paths = subprocess.check_output(['pacman','-Ql'],text=True).splitlines()
packages = {name for name,path in (line.split(' ',1) for line in paths)
            if path.startswith('/ucrt64/bin/') and Path(path).name.lower() in copied}
for line in paths:
    name,path = line.split(' ',1)
    if name in packages and '/share/licenses/' in path and Path(path).is_file():
        out=dest/'licenses'/name
        out.mkdir(parents=True,exist_ok=True)
        shutil.copyfile(path,out/Path(path).name)
print('Packaged',len(copied),'Windows binaries')
