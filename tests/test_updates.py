"""Simulate public release downloads, never contact GitHub or the real database."""
import hashlib
import http.client
import io
import json
import os
from pathlib import Path
import secrets
import socket
import sqlite3
import tempfile
import unittest
from unittest.mock import patch
import zipfile

import launcher as u


class Upgrades(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.app = self.home/"old"
        self.app.mkdir()
        (self.app/"VERSION").write_text("1.0.0")
        for file in ("schema.sql","public","build/cargo"):
            (self.app/Path(file).name).symlink_to(Path(file).resolve())
        with socket.socket() as sock:
            sock.bind(("127.0.0.1",0))
            self.port = sock.getsockname()[1]
        env = patch.dict(os.environ,CARGO_PORT=str(self.port),CARGO_ORIGIN="https://test.invalid")
        env.start()
        self.addCleanup(env.stop)
        self.server = u.Server(self.home,self.app,False)
        self.addCleanup(lambda: u.stop(self.server.child))
        self.cookie = ""
        self.space = ""
        self.db = self.home/"data/cargo.sqlite3"
        u.prepare_data(self.db.parent,self.app)

    def offer(self, broken=False):
        archive=io.BytesIO()
        with zipfile.ZipFile(archive,"w") as z:
            z.writestr("VERSION","1.1.0")
            for file in ("schema.sql","launcher.py","start.sh","public/index.html"):
                z.write(file)
            if broken:
                z.writestr("cargo","#!/bin/sh\nexit 1\n")
            else:
                z.write("build/cargo","cargo")
        payload=archive.getvalue()
        self.server.meta=dict(version="1.1.0",asset=u.platform_asset(),size=len(payload),
                              sha256=hashlib.sha256(payload).hexdigest())
        self.server.publish()
        return payload

    def api(self, path, body=None, expected=200):
        c=http.client.HTTPConnection("127.0.0.1",self.port,timeout=5)
        headers={"Host":"test.invalid","Origin":"https://test.invalid","Content-Type":"application/json",
                 "X-Cargo":"8777","Cookie":self.cookie}
        if self.space:
            headers["X-Cargo-Space"]=self.space
        try:
            c.request("POST" if body else "GET","/api/"+path,json.dumps(body) if body else None,headers)
            r=c.getresponse()
            self.assertEqual(r.status,expected,path)
            if r.getheader("Set-Cookie"):
                self.assertIn("Secure",r.getheader("Set-Cookie"))
                self.cookie=r.getheader("Set-Cookie").split(";")[0]
            return json.loads(r.read())
        finally:
            c.close()

    def login(self):
        self.server.start(self.app)
        self.api("setup",dict(login="root-test",password=secrets.token_urlsafe(30)))
        self.space=self.api("state")["account"]["space"]

    def scenario(self, broken):
        payload=self.offer(broken)
        self.login()
        self.assertTrue(self.api("updates")["installable"])
        self.api("updates",dict(version="1.2.0"),409)
        self.assertFalse(self.server.request.exists())
        key=Path(str(self.db)+".key")
        before=key.read_bytes()
        with sqlite3.connect(self.db) as con:
            con.execute("INSERT INTO recipients(name) VALUES('RecipientTest')")
        con.close()
        extra=self.db.with_name("workspace.sqlite3")
        with sqlite3.connect(extra) as con:
            con.execute("CREATE TABLE notes(value TEXT)")
            con.execute("INSERT INTO notes VALUES('synthetic')")
        con.close()
        self.api("updates",dict(version="1.1.0"))
        with patch.object(u,"fetch",return_value=io.BytesIO(payload)):
            self.server.upgrade()
        info=self.api("updates")
        self.assertEqual(info["current"],"1.0.0" if broken else "1.1.0")
        self.assertEqual(info["error"],"install" if broken else "")
        self.assertEqual(key.read_bytes(),before)
        self.assertIn("RecipientTest",self.api("state")["recipients"])
        backup,=list((self.home/"backups").iterdir())
        self.assertEqual((backup/key.name).read_bytes(),before)
        self.assertEqual(extra.read_bytes(),(backup/extra.name).read_bytes())
        self.assertEqual((self.home/"active.json").exists(),not broken)

    def test_success_and_backup(self):
        self.scenario(False)

    def test_rollback(self):
        self.scenario(True)

    def test_public_instance(self):
        with patch.dict(os.environ,CARGO_EXISTING_ONLY="1"):
            with self.assertRaises(RuntimeError):
                self.server.run(u.threading.Event())
        self.login()
        u.stop(self.server.child)
        u.require_existing(self.db.parent)
        with patch.dict(os.environ,CARGO_EXISTING_ONLY="1",CARGO_PROXY_IP="192.0.2.1"):
            self.server.start(self.app)
            self.assertTrue(self.api("state")["account"]["super"])
            self.space=self.cookie=""
            self.assertTrue(self.api("state",expected=401)["closed"])
            for endpoint in ("register","setup"):
                self.api(endpoint,dict(login="new-user",password=secrets.token_urlsafe(24)),403)
        Path(str(self.db)+".key").unlink()
        with self.assertRaises(RuntimeError):
            u.require_existing(self.db.parent)

    def test_admin_cannot_install(self):
        self.offer()
        self.login()
        self.api("register",dict(login="admin-test",password=secrets.token_urlsafe(30)))
        self.space=""
        self.space=self.api("state")["account"]["space"]
        self.api("updates",expected=403)
        self.api("updates",dict(version="1.1.0"),403)
        self.assertFalse(self.server.request.exists())

    def test_registration_in_apps(self):
        self.login()
        owner=(self.cookie,self.space)
        u.stop(self.server.child)
        with patch.dict(os.environ,CARGO_EXISTING_ONLY="1",CARGO_PROXY_IP="192.0.2.1"):
            self.server.start(self.app)
            self.assertFalse(self.api("ai/settings",{"read":True})["registrationOpen"])
            for body in ({"enabled":1},{"enabled":"true"},{"other":True},{"enabled":True,"super":True}):
                self.api("registration",body,422)
            self.assertEqual(self.api("registration",{"enabled":True}),{"enabled":True})
            self.assertTrue(self.api("ai/settings",{"read":True})["registrationOpen"])
            self.cookie=self.space=""
            self.api("registration",{"enabled":False},401)
            self.assertEqual(self.api("state",expected=401),{"setup":False})
            account=dict(login="new-admin",password=secrets.token_urlsafe(24))
            self.api("setup",account,403)
            self.api("register",dict(account,super=True),403)
            self.api("register",account)
            state=self.api("state")
            self.assertFalse(state["account"]["super"])
            self.assertFalse(state["account"]["granted"])
            self.assertNotEqual(owner[1],state["account"]["space"])
            self.assertFalse(state["orders"])
            self.space=state["account"]["space"]
            self.api("registration",{"enabled":False},403)
            self.assertNotIn("registrationOpen",self.api("ai/settings",{"read":True}))
            u.stop(self.server.child)
            self.server.start(self.app)
            self.cookie,self.space=owner
            self.assertTrue(self.api("ai/settings",{"read":True})["registrationOpen"])
            self.assertEqual(self.api("registration",{"enabled":False}),{"enabled":False})
            self.cookie=self.space=""
            self.assertTrue(self.api("state",expected=401)["closed"])
            self.api("register",dict(account,login="late"),403)
            self.api("login",account)
            self.assertEqual(self.api("state")["account"]["login"],"new-admin")
        # A saved choice also wins over the default on ordinary installations.
        u.stop(self.server.child)
        self.server.start(self.app)
        self.cookie=self.space=""
        self.assertTrue(self.api("state",expected=401)["closed"])
        self.api("register",dict(account,login="late"),403)
        self.cookie,self.space=owner
        self.api("registration",{"enabled":True})
        self.api("register",dict(account,login="late"))
        for _ in range(15):
            self.api("register",dict(account,password="short"),422)
        self.api("register",dict(account,login="overflow"),429)
        self.api("login",account)

    def test_container_notification_only(self):
        self.server=u.Server(self.home,self.app,True)
        self.offer()
        self.login()
        self.assertFalse(self.api("updates")["installable"])
        self.api("updates",dict(version="1.1.0"),403)
        self.assertFalse(self.server.request.exists())

    def test_container_backup_opt_out_is_explicit_and_versioned(self):
        done = u.threading.Event()
        done.set()
        marker = self.home/"installed.json"
        skip = self.home/"skip-backup-1.0.0"
        skip.touch()
        for container,previous,expected in [(False,"0.9.9",1),(True,None,1),(True,"0.9.9",0),(True,"0.9.9",1)]:
            u.save(marker,{"version":previous})
            server=u.Server(self.home,self.app,container)
            with patch.object(server,"start"),patch.object(u,"backup") as backup:
                self.assertEqual(server.run(done),0)
                self.assertEqual(backup.call_count,expected)
        self.assertFalse(skip.exists())
        for name,content in [("skip-backup-1.1.0",""),("skip-backup-1.0.0","not empty")]:
            (self.home/name).write_text(content)
            u.save(marker,{"version":"0.9.9"})
            with patch.object(server,"start"),patch.object(u,"backup") as backup:
                self.assertEqual(server.run(done),0)
                backup.assert_called_once_with(self.home)

    def test_daily_check_and_restart(self):
        with patch.object(u,"latest_release",return_value={"version":"1.0.9"}) as fetch:
            self.server.check(50000)
            restarted=u.Server(self.home,self.app,False)
            restarted.check(50000+u.DAY-1)
            fetch.assert_called_once()
            restarted.check(50000+u.DAY)
            self.assertEqual(fetch.call_count,2)
            fetch.side_effect=OSError()
            restarted.check(50000+2*u.DAY)
            restarted.check(50001+2*u.DAY)
            self.assertEqual(fetch.call_count,3)
            self.assertEqual(u.load(restarted.status)["error"],"check")

    def test_corrupt_release(self):
        payload=self.offer()
        self.login()
        old=self.server.child.pid
        self.api("updates",dict(version="1.1.0"))
        with patch.object(u,"fetch",return_value=io.BytesIO(payload[:-1]+b"X")):
            self.server.upgrade()
        self.assertEqual(self.server.child.pid,old)
        self.assertEqual(self.api("updates")["error"],"install")

    def test_github_assets(self):
        digest="a"*64
        asset={"name":u.platform_asset(),"size":512,"digest":"sha256:"+digest}
        release={"tag_name":"v1.2.0","assets":[{"name":"other-platform.zip"},asset]}
        with patch.object(u,"fetch",return_value=io.BytesIO(json.dumps(release).encode())) as fetch:
            data=u.latest_release(u.platform_asset())
            fetch.assert_called_once_with("https://api.github.com/repos/IIeTp/cargo-xxl/releases/latest")
            self.assertEqual(data["sha256"],digest)
            self.assertEqual(data["version"],"1.2.0")
        for invalid in [dict(release,tag_name="v1.2.1-rc"),dict(release,prerelease=True),
                        dict(release,assets=[dict(asset,digest=None)])]:
            with patch.object(u,"fetch",return_value=io.BytesIO(json.dumps(invalid).encode())):
                with self.assertRaises(ValueError):
                    u.latest_release(u.platform_asset())

    def test_unsafe_path(self):
        archive=io.BytesIO()
        with zipfile.ZipFile(archive,"w") as z:
            z.writestr("../data/cargo.sqlite3","bad")
        before=self.db.read_bytes()
        with self.assertRaises(ValueError):
            u.unpack(archive,self.home/"new","1.1.0")
        self.assertEqual(self.db.read_bytes(),before)

    def test_no_reinitialization(self):
        self.db.rename(self.db.with_suffix(".missing"))
        with self.assertRaises(RuntimeError):
            u.prepare_data(self.db.parent,self.app)
        self.assertFalse(self.db.exists())


if __name__=="__main__":
    unittest.main()
