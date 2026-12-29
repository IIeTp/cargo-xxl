"""Time a real PDF upload, parsing and reconciliation against a disposable server."""
import argparse,json,os,re,socket,sqlite3,subprocess,tempfile
from contextlib import contextmanager,closing
from datetime import date
from http.client import HTTPConnection
from pathlib import Path
from statistics import median
from threading import Event,Thread
from time import get_clock_info,perf_counter_ns

from profile_store import CASES,ROOT,expected_links,populate
from synthetic_pdf import statement_pdf

def rss_bytes(pid):
    try:
        for line in Path(f'/proc/{pid}/status').read_text().splitlines():
            if line.startswith('VmRSS:'):return int(line.split()[1])*1024
    except OSError:
        return None

@contextmanager
def sample_memory(pid):
    # The lifetime peak includes password hashing during fixture setup.
    # Sample only the server process, excluding the pdftotext child.
    before=rss_bytes(pid)
    if before is None:
        yield None
        return
    result=dict(beforeBytes=before,sampledPeakBytes=before,samples=1,intervalMs=5)
    stop=Event()
    def sample():
        value=rss_bytes(pid)
        if value is not None:
            result['samples']+=1
            result['sampledPeakBytes']=max(value,result['sampledPeakBytes'])
        return value
    def monitor():
        while not stop.wait(result['intervalMs']/1000):sample()
    worker=Thread(target=monitor)
    worker.start()
    try:
        yield result
    finally:
        stop.set()
        worker.join()
        result['afterBytes']=sample()

def timing(metric):
    scope=re.match(r'workspace([0-9]+)\.',metric)
    if scope:metric=metric[scope.end():]
    name,ms,file,line,caller,calls,counters,cache,mutex,cpu,allocations,pool,process,backlog,jobs,reason,waited,work,snapshot,rows,vm,loop,longest,at,worker=re.fullmatch(
        r'(\w+);dur=([\d.]+);desc="(.+):(\d+) (\w+)(?: calls=(\d+))?(?: pages=([\d/]+))?'
        r'(?: cache=(\d+/\d+))?(?: mutex=([01]))?'
        r'(?: cpu=([\d.]+))?(?: json=(\d+/\d+))?(?: pool=(\d+/\d+/\d+))?(?: process=([\d/-]+))?'
        r'(?: backlog=((?:read|write)(?:/\d+){4,5}))?'
        r'(?: jobs=(\d+(?:/\d+){3,4}))?(?: reason=(\w+))?(?: waited=(\d+))?'
        r'(?: work=([\d.]+/[\d.]+(?:/[\d.]+)?))?(?: snapshot=(\d+/\d+/\d+/\d+))?'
        r'(?: rows=(\d+))?(?: vm=(\d+/\d+/\d+/\d+))?(?: cursor=(\w+/[\d.]+(?:/[\d.]+)?))?'
        r'(?: longest=(\d+/[\d.]+/[\d.]+(?:/[\d.]+)?))?'
        r'(?: at=([\d.]+))?(?: worker=(\w+))?"',metric).groups()
    phase=dict(name=name,ms=float(ms),file=file,line=int(line),caller=caller,worker=worker)
    if scope:phase['ordinal']=int(scope[1])
    if mutex is not None:phase['connectionMutex']=mutex=='1'
    if calls:phase['calls']=int(calls)
    if rows:phase['rows']=int(rows)
    if vm:
        fields=('vmSteps','fullScanSteps','sorts','autoIndexRows')
        phase['sqlite']=dict(zip(fields,map(int,vm.split('/')),strict=True))
    if cpu:phase['cpuMs']=float(cpu)
    if longest:
        line,start,duration,*used=longest.split('/')
        phase['longestStatement']=dict(line=int(line),startMs=float(start),ms=float(duration))
        if used:phase['longestStatement']['cpuMs']=float(used[0])
    if loop:
        selection,start,*used=loop.split('/')
        phase['cursor']=dict(selection=selection,startMs=float(start))
        if used:phase['cursor']['cpuMs']=float(used[0])
    if at:phase['startMs']=float(at)
    if allocations:
        count,size=map(int,allocations.split('/'))
        phase['jsonAllocations']=dict(calls=count,bytes=size)
        if pool:
            served,used,capacity=map(int,pool.split('/'))
            phase['jsonAllocations']['pool']=dict(calls=served,usedBytes=used,capacityBytes=capacity)
    if counters:
        names=('hits','misses','writes','spills')
        phase['pages']=dict(zip(names,map(int,counters.split('/')),strict=True))
    if cache:
        before,after=map(int,cache.split('/'))
        phase['pageCache']=dict(beforeBytes=before,afterBytes=after)
    if process:
        pid,user,system,peak,code=map(int,process.split('/'))
        phase['process']=dict(pid=pid,userMs=user/1000,systemMs=system/1000,peakRssBytes=peak*1024,exitCode=code)
    if backlog:
        lane,*counts=backlog.split('/')
        keys=('waiting','running','inFlight','inputBytes','requestBytes')
        phase['backlog']=dict(zip(keys,map(int,counts)),lane=lane)
        if jobs:
            request,*active=map(int,jobs.split('/'))
            workers=('writer','reader1','reader2','writer2')[:len(active)]
            phase['backlog'].update(requestId=request,active=dict(zip(workers,(i or None for i in active),strict=True)))
        if reason:phase['backlog']['reason']=reason
        if waited:phase['backlog']['waitedFor']=int(waited)
    if work:phase['work']=dict(zip(('startMs','endMs','cpuMs'),map(float,work.split('/'))))
    if snapshot:
        keys=('bytes','heldBytes','limitBytes','releasedBytes')
        phase['snapshot']=dict(zip(keys,map(int,snapshot.split('/')),strict=True))
    return phase

def own_time(ms,cpu,children):
    """Direct child intervals on this stack, with no CPU estimate for missing counters."""
    for wall,used in children:
        ms-=wall
        cpu=cpu-used if cpu is not None and used is not None else None
    own={'selfMs':round(max(0,ms),4)}
    if cpu is not None:
        own['selfCpuMs']=round(max(0,cpu),4)
        own['selfOffCpuMs']=round(max(0,own['selfMs']-own['selfCpuMs']),4)
    return own

def line(row):
    merchant={'taobao':'ALP*Taobao','dewu':'ALP*Dewu','1688':'1688.com'}.get(row.get('market'),'WEIXIN*Panduo')
    day=date.fromisoformat(row['date']).strftime('%d.%m.%Y')
    posted=date.fromisoformat(row['posted']).strftime('%d.%m.%Y')
    unit='USD' if 'usd' in row else 'CNY'
    amount=row[unit.lower()]/100
    return f"{day} 12:00:00 Retail CHN City {merchant} {amount:.2f} {unit} {posted} 0.00 {row['byn']/100:.2f}"

@contextmanager
def launch_server(root,path,executable='profile-server',origin=None,journal=None,startup=None,*,port=None,call_cpu=False):
    if port is None:
        with socket.socket() as sock:
            sock.bind(('127.0.0.1',0))
            port=sock.getsockname()[1]
    origin=origin or f'http://127.0.0.1:{port}'
    env={k:v for k,v in os.environ.items() if not k.startswith('CARGO_')}
    env.update(CARGO_BIND='127.0.0.1',CARGO_ORIGIN=origin)
    if journal:env['CARGO_SQLITE_JOURNAL']=journal
    timed=startup is not None and executable=='profile-server'
    if timed:env['CARGO_PROFILE_STARTUP']='1'
    if call_cpu and executable=='profile-server':env['CARGO_PROFILE_CALL_CPU']='1'
    start=perf_counter_ns()
    with subprocess.Popen([root/'build'/executable,path,root/'public/index.html',str(port)],
                          cwd=path.parent,env=env,stdout=subprocess.PIPE) as child:
        try:
            line=child.stdout.readline()
            if timed:
                marker=b'Startup-Timing: '
                if not line.startswith(marker):raise RuntimeError('Rebuild build/profile-server for startup profiling')
                banner=child.stdout.readline()
                clock=banner if banner.startswith(b'Startup-Clock: ') else None
                if clock:banner=child.stdout.readline()
                ready=perf_counter_ns()
                if clock and get_clock_info('perf_counter').implementation=='clock_gettime(CLOCK_MONOTONIC)':
                    begin,end=map(float,clock.split()[1:])
                    if start/1e6<=begin<=end<=ready/1e6:
                        startup['boundary']=dict(beforeMainMs=round(begin-start/1e6,4),
                                                 untilBannerMs=round(ready/1e6-end,4))
                startup.update(ms=(ready-start)/1e6,start=start,
                               metrics=line[len(marker):].decode().strip().split(','))
                line=banner
            elif startup is not None:
                startup.update(ms=(perf_counter_ns()-start)/1e6,start=start,metrics=[])
            if origin.encode() not in line:raise RuntimeError('Test server did not start')
            yield port,origin,child
        finally:
            if child.poll() is None:child.terminate()
            if child.wait(timeout=5):raise RuntimeError('Test server exited abnormally')

@contextmanager
def running_server(root,executable='profile-server',origin=None,journal=None,*,startup=None,call_cpu=False):
    with tempfile.TemporaryDirectory(prefix='cargo-statement-') as tmp:
        path=Path(tmp)/'synthetic.sqlite3'
        with closing(sqlite3.connect(path,isolation_level=None)) as db:
            db.executescript((root/'schema.sql').read_text())
            db.execute("INSERT INTO shipment(id,gross,tare,charge,sample) VALUES(1,1000,0,500,'')")
            db.execute('PRAGMA foreign_keys=ON')
            with launch_server(root,path,executable,origin,journal,startup,call_cpu=call_cpu) as (port,base,child):
                yield db,port,base,child

@contextmanager
def server(root,journal=None,origin=None,*,executable='profile-server',call_cpu=False):
    with running_server(root,executable,journal=journal,origin=origin,call_cpu=call_cpu) as (db,port,origin,child):
        headers={'X-Cargo':'8777','Origin':origin,'Content-Type':'application/json'}
        if origin.startswith('https://'):headers['Host']=origin[8:]
        with closing(HTTPConnection('127.0.0.1',port,timeout=20)) as http:
            http.request('POST','/api/setup',json.dumps(dict(login='admin',password='only-for-tests-123')),headers)
            response=http.getresponse()
            response.read()
            if response.status!=200:raise RuntimeError('Synthetic account setup failed')
            headers['Cookie']=response.getheader('Set-Cookie').split(';')[0]
            http.request('GET','/api/state',headers=headers)
            headers['X-Cargo-Space']=json.load(http.getresponse())['account']['space']
            headers['Content-Type']='application/pdf'
            yield db,http,headers,child

def profile(root,count,case,runs):
    if not 1<=count<=10000 or runs<1 or case=='empty' or case.startswith('batch') and count<2:
        raise ValueError('Expected a non-empty statement with at most 10,000 orders')
    actions={key:dict(samplesMs=[],phases=[]) for key in ('import','replay')}
    for i in range(-1,runs):
        with server(root.resolve()) as (db,http,headers,child):
            rows=json.loads(populate(db,count,case))
            pdf=statement_pdf(*(line(r) for r in rows),inline=True)
            for name,action in actions.items():
                headers['X-Cargo-Version']=str(db.execute('SELECT version FROM shipment').fetchone()[0])
                with sample_memory(child.pid) as memory:
                    start=perf_counter_ns()
                    http.request('POST','/api/bank',pdf,headers)
                    response=http.getresponse()
                    body=response.read()
                    elapsed=(perf_counter_ns()-start)/1e6
                if response.status!=200:raise RuntimeError((name,response.status))
                added=json.loads(body)['added']
                operations=db.execute('SELECT count(*) FROM bank_operations').fetchone()[0]
                linked=db.execute('SELECT count(*) FROM bank_links').fetchone()[0]
                expected=len(rows) if name=='import' and not case.startswith('legacy') else 0
                total=count if case in ('history','legacy-tail') else len(rows)
                if added!=expected or operations!=total or linked!=expected_links(count,case):
                    raise AssertionError((name,added,operations,linked))
                if i<0:continue
                action.update(added=added,operations=operations,linked=linked)
                action['samplesMs'].append(elapsed)
                action.setdefault('serverMemory',[]).append(memory)
                metrics=response.headers.get_all('Server-Timing',[])
                if not metrics:raise RuntimeError('Rebuild build/profile-server with timing enabled')
                for j,metric in enumerate(metrics):
                    current=timing(metric)
                    ms=current.pop('ms')
                    at=current.pop('startMs',None)
                    cpu=current.pop('cpuMs',None)
                    pages=current.pop('pages',None)
                    counters=current.pop('sqlite',None)
                    longest=current.pop('longestStatement',None)
                    cache=current.pop('pageCache',None)
                    allocations=current.pop('jsonAllocations',None)
                    process=current.pop('process',None)
                    backlog=current.pop('backlog',None)
                    work=current.pop('work',None)
                    if not i:action['phases'].append(dict(current,samplesMs=[]))
                    phase=action['phases'][j]
                    if phase['name']!=current['name']:raise AssertionError('Changed server timing sequence')
                    phase['samplesMs'].append(ms)
                    if at is not None:phase.setdefault('startSamplesMs',[]).append(at)
                    if cpu is not None:phase.setdefault('cpuSamplesMs',[]).append(cpu)
                    if pages:phase.setdefault('pages',[]).append(pages)
                    if counters:phase.setdefault('sqlite',[]).append(counters)
                    if longest:phase.setdefault('longestStatements',[]).append(longest)
                    if cache:phase.setdefault('pageCache',[]).append(cache)
                    if allocations:phase.setdefault('jsonAllocations',[]).append(allocations)
                    if process:phase.setdefault('process',[]).append(process)
                    if backlog:phase.setdefault('backlog',[]).append(backlog)
                    if work:phase.setdefault('work',[]).append(work)
    for action in actions.values():
        for entry in [action,*action['phases']]:
            if len(entry['samplesMs'])!=runs:raise AssertionError('Missing timing sample')
            entry['medianMs']=median(entry['samplesMs'])
            if 'cpuSamplesMs' in entry:
                if len(entry['cpuSamplesMs'])!=runs:raise AssertionError('Missing CPU sample')
                entry['cpuMs']=median(entry['cpuSamplesMs'])
        # Subtract synchronous children within each request before taking medians.
        def sample(p,i):
            return p['samplesMs'][i],p['cpuSamplesMs'][i] if 'cpuSamplesMs' in p else None
        for phase in action['phases']:
            children=[p for p in action['phases'] if p['caller']==phase['name']]
            own=[own_time(*sample(phase,i),(sample(p,i) for p in children)) for i in range(runs)]
            for key in own[0]:phase[key]=median(row[key] for row in own)
    return dict(source=str(root),case=case,orders=count,pdfBytes=len(pdf),pages=pdf.count(b'/Type /Page '),actions=actions)

if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--orders',type=int,default=2000)
    parser.add_argument('--case',choices=[c for c in CASES if c!='empty'],default='exact')
    parser.add_argument('--runs',type=int,default=5)
    parser.add_argument('--root',type=Path,default=ROOT)
    args=parser.parse_args()
    print(json.dumps(profile(args.root,args.orders,args.case,args.runs),indent=2))
