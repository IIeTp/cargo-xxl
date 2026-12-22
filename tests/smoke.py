"""Run against the unpacked release or an already running container."""
import http.client
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile
import time
from synthetic_pdf import statement_pdf

cookie = ""
space = ""
def call(path, body=None, status=200):
    global cookie,space
    c = http.client.HTTPConnection("127.0.0.1",8777,timeout=5)
    headers = {"Content-Type":"application/json","X-Cargo":"8777","Cookie":cookie}
    if space:
        headers["X-Cargo-Space"]=space
    pdf=isinstance(body,bytes)
    if pdf:
        headers["Content-Type"]="application/pdf"
    try:
        c.request("POST" if body else "GET","/api/"+path,body if pdf else json.dumps(body) if body else None,headers)
        r=c.getresponse()
        raw=r.read()
        assert r.status==status,(path,r.status)
        if r.getheader("Set-Cookie"):
            cookie=r.getheader("Set-Cookie").split(";")[0]
        return json.loads(raw)
    finally:
        c.close()


def smoke(container):
    global space
    for _ in range(120):
        try:
            assert call("health")["protocol"]==1
            break
        except (OSError,http.client.HTTPException):
            time.sleep(.5)
    else:
        raise RuntimeError("Release did not start")
    call("updates",status=401)
    assert call("state",status=401)["setup"]
    call("setup",dict(login="test-user",password=secrets.token_urlsafe(24)))
    state=call("state")
    assert not state["orders"] and state["account"]["super"]
    space=state["account"]["space"]
    document=statement_pdf("31/01/24 Retail CHN -12.00 CNY 01/02/24 0.00 -5.50","WEIXIN*Panduo")
    expected=call("statement",document)
    assert len(expected["rows"])==1
    timed=statement_pdf("31.01.2024 18:02:15 Retail CHN City WEIXIN*Panduo -12.00 CNY 01.02.2024 0.00 -5.50",inline=True)
    assert call("statement",timed)==expected
    info=call("updates")
    assert info["container"]==container and not info["installable"]
    assert info["current"]==Path("VERSION").read_text().strip()
    call("updates",dict(version="99.0.0"),403)
    print("PASS: release startup, empty database, PDF, authentication and update permissions")


if sys.argv[1] in ("container","native"):
    smoke(sys.argv[1]=="container")
else:
    with tempfile.TemporaryDirectory() as home:
        env=dict(os.environ,CARGO_HOME=str(Path(home)/"Тест"),CARGO_CHECK_UPDATES="0")
        p=subprocess.Popen([str(Path("bundle/CargoXXL.exe").resolve())],env=env)
        try:
            smoke(False)
            assert (Path(home)/"Тест/data/cargo.sqlite3.key").stat().st_size==32
        finally:
            subprocess.run(["taskkill","/PID",str(p.pid),"/T","/F"],check=False)
            p.wait(timeout=10)
