"""Start the C server, check public releases daily, and supervise upgrades."""
import hashlib
import http.client
import json
import os
from pathlib import Path
import platform
import re
import shutil
import signal
import sqlite3
import stat
import subprocess
import sys
import tempfile
import threading
import time
from urllib.parse import urlsplit
import urllib.request
import zipfile

REPO = "IIeTp/cargo-xxl"
API = f"https://api.github.com/repos/{REPO}/releases/latest"
WIN = os.name == "nt"
PROGRAM = "cargo.exe" if WIN else "cargo"
BASE = Path(sys.executable if getattr(sys, "frozen", False) else __file__).resolve().parent
LIMIT = 128 * 1024 * 1024
DAY = 86400


def version(text):
    if not isinstance(text, str) or not re.fullmatch(r"(?:0|[1-9][0-9]{0,5})(?:\.(?:0|[1-9][0-9]{0,5})){2}", text):
        raise ValueError("Invalid version")
    return tuple(map(int, text.split(".")))


def installed(path):
    value = (path/"VERSION").read_text().strip()
    version(value)
    return value


def platform_asset():
    if (BASE/"platform").exists():
        target = (BASE/"platform").read_text().strip()
        if target in {"windows-amd64","linux-amd64","linux-arm64","linux-armv7"}:
            return f"cargo-xxl-{target}.zip"
        raise ValueError("Unsupported installation")
    arch = {"x86_64":"amd64", "amd64":"amd64", "aarch64":"arm64",
            "arm64":"arm64", "armv7l":"armv7"}.get(platform.machine().lower())
    if not arch:
        return None
    return "cargo-xxl-windows-amd64.zip" if WIN else f"cargo-xxl-linux-{arch}.zip"


def save(path, data):
    tmp = path.with_suffix(".tmp")
    with tmp.open("w", encoding="utf-8") as f:
        json.dump(data, f)
        f.flush()
        os.fsync(f.fileno())
    tmp.replace(path)


def load(path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}


class GitHubRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        url = urlsplit(newurl)
        if url.scheme != "https" or url.hostname not in {
            "github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com"
        }:
            raise ValueError("Unexpected release redirect")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def fetch(url):
    request = urllib.request.Request(url, headers={"User-Agent":"Cargo-XXL-Updater"})
    return urllib.request.build_opener(GitHubRedirect()).open(request, timeout=30)


def latest_release(asset):
    with fetch(API) as response:
        release = json.loads(response.read(1024*1024))
    tag = release["tag_name"]
    if not tag.startswith("v") or release.get("draft") or release.get("prerelease"):
        raise ValueError("Expected a stable release")
    version(tag[1:])
    result = {"version":tag[1:]}
    for item in release["assets"]:
        if asset and item["name"] == asset:
            digest = item.get("digest") or ""
            if not re.fullmatch("sha256:[a-f0-9]{64}", digest) or not 0 < item["size"] <= LIMIT:
                raise ValueError("No verifiable GitHub asset")
            result.update(asset=asset, sha256=digest[7:], size=item["size"])
            break
    return result


def download(release, output):
    if release["asset"] != platform_asset():
        raise ValueError("Wrong platform")
    tag = release["version"]
    version(tag)
    url = f"https://github.com/{REPO}/releases/download/v{tag}/{release['asset']}"
    h = hashlib.sha256()
    size = 0
    with fetch(url) as stream, output.open("xb") as file:
        while chunk := stream.read(1024*128):
            size += len(chunk)
            if size > min(LIMIT, release["size"]):
                raise ValueError("Oversized download")
            h.update(chunk)
            file.write(chunk)
    if size != release["size"] or h.hexdigest() != release["sha256"]:
        raise ValueError("Release verification failed")


def unpack(archive, target, expected):
    target.mkdir()
    with zipfile.ZipFile(archive) as z:
        if sum(f.file_size for f in z.infolist()) > 4*LIMIT:
            raise ValueError("Oversized release")
        for f in z.infolist():
            parts = f.filename.split("/")
            if (not all(p and p not in (".","..") and not p.endswith((" ",".")) for p in parts)
                    or "\\" in f.filename or ":" in f.filename or stat.S_ISLNK(f.external_attr >> 16)
                    or parts[0].lower() in {"data","backups","releases",".git"}):
                raise ValueError("Unexpected archive member")
            out = target.joinpath(*parts)
            out.parent.mkdir(parents=True, exist_ok=True)
            with z.open(f) as source, out.open("xb") as dest:
                shutil.copyfileobj(source,dest)
    if (target/"platform").exists() and "cargo-xxl-"+(target/"platform").read_text().strip()+".zip" != platform_asset():
        raise ValueError("Wrong release platform")
    if installed(target) != expected:
        raise ValueError("Unexpected release version")
    for name in (PROGRAM, "public/index.html", "schema.sql", "CargoXXL.exe" if WIN else "launcher.py"):
        if not (target/name).is_file():
            raise ValueError("Incomplete installation")
    if not WIN:
        (target/PROGRAM).chmod(0o700)
        (target/"start.sh").chmod(0o700)


def require_existing(folder):
    db = folder/"cargo.sqlite3"
    key = folder/"cargo.sqlite3.key"
    if not db.is_file() or not key.is_file() or key.stat().st_size != 32:
        raise RuntimeError("Missing database or installation key. Check the data mount.")
    conn = sqlite3.connect(db.resolve().as_uri()+"?mode=ro", uri=True)
    try:
        if conn.execute("SELECT COUNT(*) FROM accounts WHERE super=1").fetchone() != (1,):
            raise RuntimeError("An existing superadministrator is required")
    finally:
        conn.close()


def prepare_data(folder, app):
    folder.mkdir(exist_ok=True, mode=0o700)
    db = folder/"cargo.sqlite3"
    if db.exists():
        if not db.stat().st_size:
            raise RuntimeError("Empty database. Restore your backup.")
        return
    if any(folder.iterdir()):
        raise RuntimeError("Database missing in existing data directory. Restore your backup.")
    tmp = folder/"initial.tmp"
    conn = sqlite3.connect(tmp)
    try:
        conn.executescript((app/"schema.sql").read_text(encoding="utf-8"))
        conn.execute("INSERT INTO shipment(id,gross,tare,charge,sample) VALUES(1,1,0,0,'')")
        conn.commit()
    finally:
        conn.close()
    tmp.rename(db)


def backup(home):
    # The child has exited. Include the encryption key and every tenant database.
    root = home/"backups"
    root.mkdir(exist_ok=True)
    dest = root/str(time.time_ns())
    shutil.copytree(home/"data",dest)
    for db in dest.glob("*.sqlite3"):
        conn = sqlite3.connect(db)
        try:
            if conn.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
                raise RuntimeError("Backup integrity check failed")
        finally:
            conn.close()
    return dest


def stop(child):
    if child and child.poll() is None:
        child.terminate()
        try:
            child.wait(timeout=15)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()


class Server:
    def __init__(self, home, app, container):
        self.home, self.app, self.container = home, app, container
        self.current = installed(app)
        self.asset = None if container else platform_asset()
        self.status = home/"update-status.json"
        self.request = home/"update.request"
        self.cache = home/("container-check.json" if container else "release-check.json")
        self.enabled = os.environ.get("CARGO_CHECK_UPDATES") != "0"
        self.meta = load(self.cache) if self.enabled else {}
        self.child = None
        self.port = int(os.environ.get("CARGO_PORT","8777"))
        self.origin = os.environ.get("CARGO_ORIGIN",f"http://127.0.0.1:{self.port}")
        url = urlsplit(self.origin)
        if (url.scheme not in ("http","https") or not url.hostname or url.username
                or url.path or url.query or url.fragment or not self.origin.isascii()):
            raise ValueError("Expected an origin without a trailing slash")
        self.host = url.netloc

    def publish(self, phase="idle", error=""):
        latest = self.meta.get("version")
        if latest and version(latest) <= version(self.current):
            latest = None
        allowed = bool(latest and self.asset and self.asset == self.meta.get("asset")
                       and phase == "idle" and not self.meta.get("failed"))
        save(self.status,dict(current=self.current,latest=latest,phase=phase,container=self.container,
                              enabled=self.enabled,installable=allowed,checked=self.meta.get("checked",0),
                              error=error or ("check" if self.meta.get("failed") else "")))
        return allowed

    def check(self, now):
        last = self.meta.get("checked",0)
        if last and 0 <= now-last < DAY:
            return
        self.meta = {"checked":now,"failed":True}
        save(self.cache,self.meta)
        try:
            self.meta = dict(latest_release(self.asset),checked=now)
            save(self.cache,self.meta)
        except (ValueError,TypeError,KeyError,OSError,http.client.HTTPException):
            print("Cannot check GitHub release. Will retry tomorrow.",file=sys.stderr)
        self.publish()

    def start(self, app):
        env = os.environ.copy()
        env.pop("CARGO_LOCAL_AI",None)
        env["CARGO_UPDATE_STATUS"] = self.status.name
        env.pop("CARGO_UPDATE_REQUEST",None)
        if self.enabled and not self.container:
            env["CARGO_UPDATE_REQUEST"] = self.request.name
        self.child = subprocess.Popen([str(app/PROGRAM),"data/cargo.sqlite3",
                                      (app/"public/index.html").as_posix(),str(self.port)],
                                     cwd=self.home,env=env)
        for _ in range(150):
            if self.child.poll() is not None:
                break
            c = http.client.HTTPConnection("127.0.0.1",self.port,timeout=1)
            try:
                c.request("GET","/api/health",headers={"Host":self.host})
                r = c.getresponse()
                if r.status == 200 and json.loads(r.read()).get("service") == "cargo-xxl":
                    time.sleep(.1)
                    if self.child.poll() is None:
                        return
            except (OSError,ValueError,http.client.HTTPException):
                pass
            finally:
                c.close()
            time.sleep(.1)
        stop(self.child)
        raise RuntimeError("Server startup failed")

    def upgrade(self):
        requested = self.request.read_text().strip()
        self.request.unlink()
        if not self.publish() or requested != self.meta["version"]:
            return
        self.publish("installing")
        root = self.home/"releases"
        dest = root/requested
        try:
            root.mkdir(exist_ok=True)
            with tempfile.TemporaryDirectory(dir=root) as work:
                archive,stage = Path(work)/"release.zip", Path(work)/"app"
                download(self.meta,archive)
                unpack(archive,stage,requested)
                if dest.exists():
                    dest.rename(root/f"previous-{time.time_ns()}")
                stage.rename(dest)
        except Exception as exc:
            print("Download or validation failed:",type(exc).__name__,file=sys.stderr)
            self.publish(error="install")
            return
        stop(self.child)
        snapshot = None
        try:
            snapshot = backup(self.home)
            self.start(dest)
            save(self.home/"active.json",{"version":requested})
        except Exception as exc:
            stop(self.child)
            if snapshot:
                (self.home/"data").rename(self.home/f"failed-{time.time_ns()}")
                shutil.copytree(snapshot,self.home/"data")
            self.start(self.app)
            print("Previous version restored:",type(exc).__name__,file=sys.stderr)
            self.publish(error="install")
            return
        self.current,self.app = requested,dest
        self.publish()

    def run(self, finished):
        self.request.unlink(missing_ok=True)
        self.publish()
        existing = (self.home/"data/cargo.sqlite3").exists()
        marker = self.home/"installed.json"
        previous = load(marker).get("version")
        if previous and version(previous) > version(self.current):
            raise RuntimeError("Refusing to downgrade the database")
        if (previous or (self.home/"backups").exists()) and not existing:
            raise RuntimeError("Database missing. Restore your backup.")
        if os.environ.get("CARGO_EXISTING_ONLY") == "1":
            require_existing(self.home/"data")
        prepare_data(self.home/"data", self.app)
        if existing and previous != self.current:
            # An operator can opt out for one explicit container upgrade only.
            skip = self.home/("skip-backup-" + self.current)
            if self.container and previous and skip.is_file() and skip.stat().st_size == 0:
                skip.unlink()
            else:
                backup(self.home)
        try:
            self.start(self.app)
            save(marker,{"version":self.current})
            while not finished.wait(1):
                if self.child.poll() is not None:
                    return self.child.returncode or 1
                if self.enabled:
                    self.check(int(time.time()))
                if self.enabled and not self.container and self.request.exists():
                    self.upgrade()
                    save(marker,{"version":self.current})
        finally:
            stop(self.child)
        return 0


def main():
    os.umask(0o077)
    container = (BASE/"container").is_file()
    default = Path(os.environ["LOCALAPPDATA"])/"CargoXXL" if WIN else Path.home()/".local/share/cargo-xxl"
    home = Path("/data") if container else Path(os.environ.get("CARGO_HOME",default)).resolve()
    home.mkdir(mode=0o700,parents=True,exist_ok=True)
    if not container:
        active = load(home/"active.json").get("version")
        if active and version(active)>version(installed(BASE)):
            target=home/"releases"/active
            if installed(target)!=active:
                raise RuntimeError("Active release missing. Check your installation.")
            cmd=[str(target/"CargoXXL.exe")] if WIN else [sys.executable,"-I",str(target/"launcher.py")]
            os.execv(cmd[0],cmd)
    finished = threading.Event()
    for sig in (signal.SIGINT, signal.SIGTERM):
        signal.signal(sig,lambda *args:finished.set())
    with (home/"instance.lock").open("a+b") as lock:
        if WIN:
            import msvcrt
            lock.seek(0)
            msvcrt.locking(lock.fileno(),msvcrt.LK_NBLCK,1)
        else:
            import fcntl
            fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        return Server(home,BASE,container).run(finished)


if __name__=="__main__":
    sys.exit(main())
