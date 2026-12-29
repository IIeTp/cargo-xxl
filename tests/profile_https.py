"""Run the shipped Caddy configuration privately with an isolated local CA."""
import json,os,shutil,socket,ssl,subprocess,tempfile,time
from contextlib import contextmanager
from pathlib import Path
from select import select

from profile_statement import running_server
from profile_store import ROOT,populate

def profile_strings(value):
    """Inspect keys and text values for fixture data, excluding numeric timings."""
    if isinstance(value,dict):
        yield from value
        value=value.values()
    elif isinstance(value,str):
        yield value
        return
    elif not isinstance(value,list):return
    for item in value:yield from profile_strings(item)

@contextmanager
def https_client(command,env=None):
    with subprocess.Popen(command,stdin=subprocess.PIPE,stdout=subprocess.PIPE,env=env) as client:
        try:
            yield client
        finally:
            if client.poll() is None:client.kill()

def wait_for(client,message,timeout=30):
    if not select([client.stdout],[],[],timeout)[0]:raise TimeoutError(message)
    if client.stdout.readline().strip()!=message.encode():raise RuntimeError('Expected '+message)

def client_output(client,payload=None,timeout=65):
    output,_=client.communicate(payload,timeout=timeout)
    if client.returncode:raise RuntimeError(f'HTTPS client exited with {client.returncode}')
    return output.decode().strip()

def locked_write(db,command,env=None):
    """Keep the write pending until the client has received all reads."""
    with https_client(command,env) as client:
        wait_for(client,'ready')
        db.execute('BEGIN IMMEDIATE')
        try:
            client.stdin.write(b'locked\n')
            client.stdin.flush()
            wait_for(client,'read')
        finally:
            db.execute('ROLLBACK')
        return client_output(client,timeout=15)

def browser_trial(root,n):
    # Trust the disposable test CA only in the temporary Chromium home.
    # Never change the system trust store or bypass certificate checks.
    with https_server(root.resolve()) as (db,command),tempfile.TemporaryDirectory(prefix='cargo-nss-') as name:
        populate(db,n,'empty')
        origin,ca=command[-2:]
        home=Path(name)
        nss=home/'.pki/nssdb'
        nss.mkdir(parents=True)
        env=dict(os.environ,HOME=name,XDG_CONFIG_HOME=str(home/'config'),XDG_DATA_HOME=str(home/'data'))
        certutil=['certutil','-d','sql:'+str(nss)]
        subprocess.run([*certutil,'-N','--empty-password'],env=env,check=True)
        subprocess.run([*certutil,'-A','-t','C,,','-n','cargo-test','-i',ca],env=env,check=True)
        version=db.execute('SELECT version FROM shipment').fetchone()[0]
        output=locked_write(db,['node',ROOT/'tests/http2-browser.cjs',origin,str(n),str(version)],env)
        sample=json.loads(output)
        sample['committed']=db.execute('SELECT cost FROM orders WHERE position=1').fetchone()==(1042,)
        return sample

@contextmanager
def https_server(root,executable='profile-server',*,processes=None,journal=None,startup=None,restart=None,call_cpu=False):
    with socket.socket() as sock:
        sock.bind(('127.0.0.1',0))
        port=sock.getsockname()[1]
    origin=f'https://localhost:{port}'
    with (tempfile.TemporaryDirectory(prefix='cargo-http2-') as name,
          running_server(root,executable,origin,journal,startup=startup,call_cpu=call_cpu) as (db,backend,_,child)):
        tmp=Path(name)
        caddy=shutil.which(os.getenv('CADDY','caddy'))
        if not caddy:raise RuntimeError('Install Caddy or set CADDY to its executable')
        caddy=Path(caddy).resolve()
        env=dict(os.environ,HOME=str(tmp),XDG_DATA_HOME=str(tmp/'data'),XDG_CONFIG_HOME=str(tmp/'config'),
                 CARGO_ORIGIN=origin,CARGO_UPSTREAM=f'127.0.0.1:{backend}')
        config=json.loads(subprocess.check_output([caddy,'adapt','--config',ROOT/'Caddyfile'],env=env))
        # Keep the actual routes, protocols and TLS negotiation. Only expose
        # the test port locally and never install the CA in the host store.
        config['admin']={'disabled':True}
        config['apps']['pki']={'certificate_authorities':{'local':{'install_trust':False}}}
        listener,=config['apps']['http']['servers'].values()
        listener['listen']=[f'127.0.0.1:{port}']
        listener['automatic_https']={'disable_redirects':True}
        path=tmp/'caddy.json'
        path.write_text(json.dumps(config))
        ca=tmp/'data/caddy/pki/authorities/local/root.crt'
        with subprocess.Popen([caddy,'run','--config',path],env=env,cwd=tmp,stderr=subprocess.PIPE) as proxy:
            try:
                for _ in range(200):
                    if proxy.poll() is not None:raise RuntimeError(proxy.stderr.read().decode())
                    if ca.exists():
                        try:
                            ctx=ssl.create_default_context(cafile=ca)
                            ctx.set_alpn_protocols(['http/1.1'])
                            with socket.create_connection(('127.0.0.1',port),timeout=2) as raw:
                                with ctx.wrap_socket(raw,server_hostname='localhost') as tls:
                                    if tls.selected_alpn_protocol()=='http/1.1':break
                        except OSError:pass  # Issuance of the localhost cert can finish after the listener starts.
                    time.sleep(.025)
                else:raise TimeoutError('No local HTTPS listener')
                if processes is not None:processes.update(server=child.pid,proxy=proxy.pid)
                if restart is not None:restart.update(child=child,port=backend,origin=origin)
                yield db,['node',ROOT/'tests/http2-client.cjs',origin,ca]
            finally:
                proxy.terminate()
                proxy.wait(timeout=10)
