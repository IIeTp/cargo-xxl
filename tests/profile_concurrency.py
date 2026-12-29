"""Measure overlap on separate HTTP connections or multiplexed HTTPS streams."""
import argparse,hashlib,json,os,sqlite3
from bisect import bisect_right
from concurrent.futures import ThreadPoolExecutor,wait
from contextlib import ExitStack,closing,contextmanager,nullcontext
from http.client import HTTPConnection
from itertools import pairwise
from pathlib import Path
from random import Random
from select import select
from statistics import median
from threading import Barrier
from time import perf_counter,perf_counter_ns,sleep

from profile_statement import launch_server,running_server,server,timing,rss_bytes,sample_memory,own_time
from profile_store import ROOT,populate

def phase_times(details,extra=()):
    # SQLite and packing alternate within one contiguous, CPU-timed loop.
    # Subtract that interval just once from its caller.
    nested=dict(details)
    for name,p in details.items():
        loop=p.get('cursor')
        if not loop:continue
        select=nested.pop(loop['selection'],None)
        if not select:
            p.pop('cursor')
            continue
        loop['ms']=round(select['ms']+p['ms'],4)
        nested[name]=dict(loop,caller=p['caller'])
    children_by_caller={}
    for c in (*nested.values(),*extra):
        children_by_caller.setdefault(c['caller'],[]).append((c['ms'],c.get('cpuMs')))
    for name,p in details.items():
        p.update(own_time(p['ms'],p.get('cpuMs'),children_by_caller.get(name,())))
    return {k:v['ms'] for k,v in details.items()}

def attribution(metrics):
    details,workspaces={},{}
    for metric in metrics:
        phase=timing(metric)
        ordinal=phase.pop('ordinal',None)
        group=details if ordinal is None else workspaces.setdefault(ordinal,{})
        group[phase.pop('name')]=phase
    phases=phase_times(details,(group['init_secondary'] for group in workspaces.values()))
    owner=details.get('queue') or details.get('validate_page') or details.get('evbuffer_add_reference',{})
    report=dict(worker=owner.get('worker'),phases=phases,details=details)
    if workspaces:
        report['secondary']=[dict(ordinal=i,ms=group['init_secondary']['ms'],phases=phase_times(group),details=group)
                             for i,group in workspaces.items()]
    return report

def measured_requests(value,path=''):
    """Find measured requests across bursts, upload probes and individual edits."""
    if isinstance(value,list):
        for i,item in enumerate(value):
            yield from measured_requests(item,f'{path}[{i}]')
    elif isinstance(value,dict):
        if 'details' in value:
            yield path or 'sample',value
            # Startup itself has timing details but no worker queue. Its
            # two authenticated reads run after the server is listening.
            if value.get('worker')=='startup':
                for key in ('firstState','repeatState'):
                    if key in value:yield (f'{path}.' if path else '')+key,value[key]
            return
        for key,item in value.items():
            if key!='warmup' and isinstance(item,(dict,list)):
                yield from measured_requests(item,f'{path}.{key}' if path else key)

def cursor_name(loop):
    return 'cursor_'+loop['selection'].removeprefix('select_')

def job_owner(job,begin,end):
    """Find the most time-consuming phase within this particular overlap."""
    ref,_,hotspot,phases=job
    owner=dict(ref,hotspot=hotspot) if hotspot else dict(ref)
    if end<=begin:return owner
    # Synchronous phases nest on one thread. Charge each slice to the
    # narrowest timed interval covering it. Within a SQL group only the
    # longest individual statement is located on the timeline.
    spans=[]
    for name,p in phases.items():
        span=p.get('longestStatement',p.get('cursor',p))
        if p['worker']!=ref['worker'] or 'startMs' not in span:continue
        a=max(begin,span['startMs'])
        b=min(end,span['startMs']+span['ms'])
        if a<b:spans.append((span['ms'],name,a,b))
    if not spans:return owner
    # Children are emitted first when rounded durations tie.
    spans.sort(key=lambda span:span[0])
    cuts=sorted({t for _,_,a,b in spans for t in (a,b)})
    elapsed={}
    for left,right in zip(cuts,cuts[1:]):
        for _,name,a,b in spans:
            if a<=left and right<=b:
                elapsed[name]=elapsed.get(name,0)+(right-left)
                break
    name=max(elapsed,key=elapsed.get)
    p=phases[name]
    label=cursor_name(p['cursor']) if 'cursor' in p else name
    owner['duringWait']=dict(name=label,file=p['file'],line=p.get('longestStatement',p)['line'],caller=p['caller'],
                             overlapMs=round(elapsed[name],4))
    return owner

def queue_dependencies(jobs):
    """Resolve the first recorded dependency only within this server run."""
    for ref,queue,_,_ in jobs.values():
        backlog=queue['backlog']
        prior=backlog.get('waitedFor')
        if not prior:continue
        delay=queue['ms']
        row=dict(**ref,queueMs=delay,reason=backlog['reason'],waitedFor=prior)
        if prior in jobs:
            _,other,_,_=jobs[prior]
            # A dependency may itself have waited, or finished before a
            # worker became free. Do not assign the whole delay to it.
            end=queue['work']['startMs']
            start=max(end-delay,other['work']['startMs'])
            stop=min(end,other['work']['endMs'])
            row['overlapMs']=round(max(0,stop-start),4)
            row['blocker']=job_owner(jobs[prior],start,stop)
        yield row

def queue_saturation(jobs):
    """Intersect each wait with observed service on both workers of its lane."""
    for pair in (('reader1','reader2'),('writer','writer2')):
        events=[]
        for ref,q,_,_ in jobs.values():
            if ref['worker'] not in pair:continue
            work=q['work']
            if work['endMs']<=work['startMs']:continue
            events.append((work['startMs'],1,ref['worker'],ref['requestId']))
            events.append((work['endMs'],0,ref['worker'],ref['requestId']))
        # End before start on a tie. Each handoff starts a new pair.
        active,spans={},[]
        for stamp,start,worker,ident in sorted(events):
            if len(active)==2 and stamp>last:
                spans.append((last,stamp,tuple(active[w] for w in pair)))
            if start:active[worker]=ident
            else:active.pop(worker,None)
            last=stamp
        if not spans:continue
        ends=[s[1] for s in spans]
        for ref,q,_,_ in jobs.values():
            if ref['worker'] not in pair or not q['ms']:continue
            end=q['work']['startMs']
            begin=end-q['ms']
            total=longest=0
            for i in range(bisect_right(ends,begin),len(spans)):
                a,b,owners=spans[i]
                if a>=end:break
                overlap=min(b,end)-max(a,begin)
                total+=overlap
                if overlap>longest:
                    longest=overlap
                    occupants=owners
                    left,right=max(a,begin),min(b,end)
            if longest:
                yield dict(**ref,queueMs=q['ms'],saturatedMs=round(total,4),longestMs=round(longest,4),
                           occupants=[job_owner(jobs[j],left,right) for j in occupants])

def add_phase(sites,name,phases,ref):
    p=phases[name]
    add_site(sites,name,p,ref)
    if 'cursor' in p:
        # A combined CPU site is never part of the wall-time ranking.
        loop=p['cursor']
        select=loop['selection']
        combined={**phases[select],**p,**loop,'parts':[select,name],**own_time(loop['ms'],loop.get('cpuMs'),())}
        add_site(sites,cursor_name(loop),combined,ref)

def add_site(sites,name,p,ref):
    worker,own=p['worker'],p['selfMs']
    key=(worker,name,p['file'],p['line'],p['caller'],ref.get('scope'))
    if key not in sites:
        sites[key]=dict(worker=worker,name=name,file=p['file'],line=p['line'],caller=p['caller'],
                        calls=0,selfMs=0,selfCpuMs=0,selfOffCpuMs=0,maxSelfMs=0,example=ref,inclusive=dict(ms=0,cpuMs=0))
        if 'scope' in ref:sites[key]['scope']=ref['scope']
        if 'parts' in p:sites[key]['parts']=p['parts']
    site=sites[key]
    site['calls']+=p.get('calls',1)
    site['selfMs']+=own
    for field in ('selfCpuMs','selfOffCpuMs'):
        if field not in p:site.pop(field,None)
        elif field in site:site[field]+=p[field]
    if 'selfCpuMs' not in site:
        site.pop('cpuExample',None)
        site.pop('maxSelfCpuMs',None)
    elif p['selfCpuMs']>site.get('maxSelfCpuMs',0):
        site.update(maxSelfCpuMs=p['selfCpuMs'],cpuExample=ref)
    if own>site['maxSelfMs']:site.update(maxSelfMs=own,example=ref)
    if 'longestStatement' in p and p['longestStatement']['ms']>site.get('longestStatement',{}).get('ms',-1):
        site.update(longestStatement=p['longestStatement'],longestExample=ref)
    # Resource counters include nested operations. Sum deltas,
    # never gauges such as cache size or pool capacity.
    totals=site['inclusive']
    totals['ms']+=p['ms']
    if 'rows' in p:totals['rows']=totals.get('rows',0)+p['rows']
    if 'cpuMs' not in p:totals.pop('cpuMs',None)
    elif 'cpuMs' in totals:totals['cpuMs']+=p['cpuMs']
    for field in ('pages','jsonAllocations','sqlite'):
        if field not in p:continue
        counters=totals.setdefault(field,{})
        for counter,value in p[field].items():
            if isinstance(value,int):counters[counter]=counters.get(counter,0)+value

def rank_sites(sites):
    for site in sites.values():
        for field in ('selfMs','selfCpuMs','selfOffCpuMs'):
            if field in site:site[field]=round(site[field],4)
        totals=site['inclusive']
        for field in ('ms','cpuMs'):
            if field in totals:totals[field]=round(totals[field],4)
    cpu_sites=(s for s in sites.values() if s.get('selfCpuMs',0)>0)
    wall_sites=(s for s in sites.values() if 'parts' not in s)
    return dict(hotspots=sorted(wall_sites,key=lambda s:-s['selfMs'])[:10],
                cpuHotspots=sorted(cpu_sites,key=lambda s:-s['selfCpuMs'])[:10])

def startup_summary(samples):
    """Report boot work separately from requests in both HTTP and HTTP/2 traces."""
    sites,workspaces={},[]
    totals=dict(totalMs=0,profiledMs=0,unattributedMs=0,excessMs=0)
    boundary=dict(beforeMainMs=0,untilBannerMs=0)
    runs=0
    for index,sample in enumerate(samples):
        boot=sample.get('startup',sample)
        if boot.get('worker')!='startup' or not boot.get('details'):continue
        runs+=1
        if 'boundary' not in boot:boundary.clear()
        for key in boundary:boundary[key]+=boot['boundary'][key]
        tracked=0
        for group in (boot,*boot.get('secondary',[])):
            ref=dict(sample=index,scope='main')
            if 'ordinal' in group:
                ref.update(scope='secondary',ordinal=group['ordinal'])
                workspaces.append(dict(**ref,ms=group['ms']))
            for name,p in group['details'].items():
                tracked+=p['selfMs']
                add_phase(sites,name,group['details'],ref)
        elapsed=boot['ms']
        totals['totalMs']+=elapsed
        totals['profiledMs']+=tracked
        totals['unattributedMs']+=max(0,elapsed-tracked)
        totals['excessMs']+=max(0,tracked-elapsed)
    if not runs:return None
    summary=dict(runs=runs,workspaces=sorted(workspaces,key=lambda w:-w['ms'])[:10],
                 **{k:round(v,4) for k,v in totals.items()},**rank_sites(sites))
    if boundary:summary['boundary']={k:round(v,4) for k,v in boundary.items()}
    return summary

def service_summary(samples):
    """Sum worker time, not client latency. Simultaneous workers each contribute."""
    workers,sites,gaps,cpu_gaps,waits,saturation={},{},[],[],[],[]
    for index,sample in enumerate(samples):
        jobs={}
        for path,r in measured_requests(sample):
            phases=r['details']
            queue=phases.get('queue',{})
            work=queue.get('work')
            if not work:continue
            worker=queue['worker']
            ref=dict(sample=index,request=path,requestId=queue['backlog']['requestId'],worker=worker)
            if 'stream' in r:ref['stream']=r['stream']
            if 'clientSession' in r:ref['clientSession']=r['clientSession']
            cost=workers.setdefault(worker,dict(requests=0,serviceMs=0,profiledMs=0,unattributedMs=0,
                                                excessMs=0,queueMs=0,replyQueueMs=0,cpuMs=0,
                                                profiledCpuMs=0,unattributedCpuMs=0,excessCpuMs=0))
            cost['requests']+=1
            cost['queueMs']+=queue['ms']
            cost['replyQueueMs']+=phases.get('reply_queue',{}).get('ms',0)
            elapsed=work['endMs']-work['startMs']
            tracked=tracked_cpu=0
            unmeasured={}
            hottest=None
            for name,p in phases.items():
                if name in ('queue','reply_queue') or p['worker']!=worker:continue
                own=p['selfMs']
                tracked+=own
                if 'selfCpuMs' in p:tracked_cpu+=p['selfCpuMs']
                elif own>0:unmeasured[name]=dict(name=name,file=p['file'],line=p['line'],caller=p['caller'],selfMs=own)
                if hottest is None or own>hottest['selfMs']:
                    hottest=dict(name=name,file=p['file'],line=p['line'],caller=p['caller'],selfMs=own)
                add_phase(sites,name,phases,ref)
            # Keep excess separate: overlapping or mismatched instrumentation
            # on one request must not erase a gap in an unrelated request.
            cost['serviceMs']+=elapsed
            cost['profiledMs']+=tracked
            cost['excessMs']+=max(0,tracked-elapsed)
            cost['unattributedMs']+=max(0,elapsed-tracked)
            if elapsed>tracked:gaps.append(dict(**ref,unattributedMs=round(elapsed-tracked,4)))
            if 'cpuMs' not in work:
                for field in ('cpuMs','profiledCpuMs','unattributedCpuMs','excessCpuMs'):cost.pop(field,None)
            else:
                for name,p in phases.items():
                    loop=p.get('cursor')
                    if not loop or 'cpuMs' not in loop or p['worker']!=worker:continue
                    tracked_cpu+=loop['cpuMs']
                    unmeasured.pop(name,None)
                    unmeasured.pop(loop['selection'],None)
                gap=round(work['cpuMs']-tracked_cpu,4)
                if 'cpuMs' in cost:
                    cost['cpuMs']+=work['cpuMs']
                    cost['profiledCpuMs']+=tracked_cpu
                    cost['unattributedCpuMs']+=max(0,gap)
                    cost['excessCpuMs']+=max(0,-gap)
                if gap>0:
                    # The remaining wall durations locate missing counters.
                    # They cannot tell us how the CPU time was divided.
                    cpu_gaps.append(dict(**ref,unattributedCpuMs=gap,
                                         unmeasured=sorted(unmeasured.values(),key=lambda p:-p['selfMs'])))
            jobs[ref['requestId']]=ref,queue,hottest,phases
        waits.extend(queue_dependencies(jobs))
        saturation.extend(queue_saturation(jobs))
    if not workers:return None
    for row in workers.values():
        for name,value in row.items():row[name]=round(value,4)
    ranking=rank_sites(sites)
    scripts=[s for s in sites.values() if s['file'].endswith('.sql')]
    if scripts:ranking['scripts']=sorted(scripts,key=lambda s:-s['selfMs'])
    return dict(workers=workers,**ranking,
                cpuGaps=sorted(cpu_gaps,key=lambda g:-g['unattributedCpuMs'])[:10],
                waits=sorted(waits,key=lambda w:-w['queueMs'])[:10],
                saturation=sorted(saturation,key=lambda w:-w['saturatedMs'])[:10],
                gaps=sorted(gaps,key=lambda g:-g['unattributedMs'])[:10])

def transfer_summary(samples):
    """Rank client read intervals separately from server work, including release builds."""
    totals=dict(streams=0,bytes=0,chunks=0,interleavedStreams=0)
    for index,sample in enumerate(samples):
        for path,r in measured_requests(sample):
            t=r.get('transfer')
            if not t:continue
            totals['streams']+=1
            totals['bytes']+=t['bytes']
            totals['chunks']+=t['chunks']
            totals['interleavedStreams']+=bool(t['peerBytes'])
            ref=dict(sample=index,request=path,stream=r['stream'],worker=r['worker'],encoding=r['encoding'])
            if 'clientSession' in r:ref['clientSession']=r['clientSession']
            for name,interval in [('maxDeferred',dict(ms=t['readStartMs']-r['firstByteMs'])),
                                  ('maxRead',dict(ms=r['ms']-t['readStartMs'],bytes=t['bytes'],peerBytes=t['peerBytes'])),
                                  ('maxGap',t.get('largestGap'))]:
                if interval and (name not in totals or interval['ms']>totals[name]['ms']):
                    totals[name]=dict(**ref,**interval)
    return totals if totals['streams'] else None

def worker_activity(requests):
    """Measure unions of service intervals on the same server, excluding queue and transfer."""
    events=[]
    for r in requests:
        work=r['details'].get('queue',{}).get('work')
        if not work or work['endMs']==work['startMs']:continue
        events.append((work['startMs'],1,r['worker']))
        events.append((work['endMs'],-1,r['worker']))
    if not events:return None
    active=set()
    busy=concurrent=read_write=write_write=last=peak=0
    # End before start on a tie. A worker cannot serve two jobs at once.
    for stamp,delta,worker in sorted(events):
        elapsed=stamp-last
        if active:busy+=elapsed
        if len(active)>1:
            concurrent+=elapsed
            writers=len(active & {'writer','writer2'})
            if 0<writers<len(active):read_write+=elapsed
            if writers>1:write_write+=elapsed
        if delta<0:active.remove(worker)
        else:active.add(worker)
        peak=max(peak,len(active))
        last=stamp
    return dict(maxWorkers=peak,busyMs=round(busy,4),concurrentMs=round(concurrent,4),
                readWriteMs=round(read_write,4),writeWriteMs=round(write_write,4))

def process_memory(pid):
    """Capture one process at a time, including the peak since exec."""
    names={'VmRSS':'rssBytes','VmHWM':'peakBytes','RssAnon':'anonymousBytes',
           'RssFile':'fileBytes','RssShmem':'sharedBytes'}
    try:
        rows=Path(f'/proc/{pid}/status').read_text().splitlines()
    except OSError:
        return None
    fields={}
    for row in rows:
        key,_,value=row.partition(':')
        if key in names:fields[names[key]]=int(value.split()[0])*1024
    return fields or None

def startup_profile(root,n,runs,*,varied=False,shuffled=False,weighed_load=0,release=False,secondary=False):
    """Restart with an existing session. Exclude initial setup, login and population."""
    root=root.resolve()
    samples=[]
    executable='cargo' if release else 'profile-server'
    with server(root,executable=executable) as (db,http,headers,child),ExitStack() as stack:
        path=Path(db.execute('PRAGMA database_list').fetchone()[2])
        if secondary:
            target,headers=secondary_workspace(db,http,headers)
            db=stack.enter_context(closing(sqlite3.connect(target,isolation_level=None)))
        http.close()
        child.terminate()
        if child.wait(timeout=5):raise RuntimeError('Initial server did not stop')
        populate_readers(db,n,varied,shuffled=shuffled,weighed_load=weighed_load)
        if not varied:db.executescript("""
            BEGIN;
            INSERT INTO pdd_details(order_id,stage) SELECT id,'transit' FROM orders;
            INSERT INTO loads(id,name) VALUES(1,'Fixture');
            INSERT INTO load_items SELECT id,1 FROM orders WHERE position%5<>0;
            COMMIT;
        """)
        db.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchall()
        for _ in range(runs):
            sample={}
            with launch_server(root,path,executable,startup=sample) as (port,origin,process):
                with closing(HTTPConnection('127.0.0.1',port,timeout=30)) as client:
                    client.request('GET','/api/health')
                    response=client.getresponse()
                    body=response.read()
                    start=sample.pop('start')
                    sample['healthMs']=(perf_counter_ns()-start)/1e6
                    if response.status!=200 or json.loads(body)['service']!='cargo-xxl':
                        raise RuntimeError('Health check failed')
                    sample['memory']=process_memory(process.pid)
                    request={**headers,'Origin':origin,'X-Cargo-State':'rows-v1'}
                    first=None
                    for key in ('firstState','repeatState'):
                        begin=perf_counter()
                        client.request('GET','/api/state',headers=request)
                        stats,raw,_=receive(client,begin)
                        sample[key+'Ms']=(perf_counter_ns()-start)/1e6
                        stats['memory']=process_memory(process.pid)
                        sample[key]=stats
                        if stats['status']!=200 or (first is not None and raw!=first):
                            raise AssertionError('Inconsistent state after restart')
                        if first is None:first=raw
                    decoded=json.loads(first)
                    if len(decoded['orders'])!=n or decoded['account']['space']!=headers['X-Cargo-Space']:
                        raise AssertionError('Unexpected account or order count after restart')
                    if varied:sample['idDescents']=sum(a[1]>b[1] for a,b in pairwise(decoded['orders']))
                    if weighed_load:check_state_delivery(decoded,sample,n,weighed_load)
                sample.update(attribution(sample.pop('metrics')))
                sample['worker']='startup'
                samples.append(sample)
        if db.execute('SELECT count(*) FROM orders').fetchone()!=(n,):raise AssertionError('Changed startup fixture')
    memory={}
    for key in ('ready','firstState','repeatState'):
        points=[(s if key=='ready' else s[key])['memory'] for s in samples]
        if all(points):
            memory[key]={m:median(p[m] for p in points) for m in points[0] if all(m in p for p in points)}
    return dict(orders=n,executable=executable,varied=varied,secondary=secondary,sequence='shuffled' if shuffled else 'ascending',
                medianMs=median(s['ms'] for s in samples),medianHealthMs=median(s['healthMs'] for s in samples),
                medianFirstStateMs=median(s['firstStateMs'] for s in samples),
                medianRepeatMs=median(s['repeatState']['ms'] for s in samples),medianMemory=memory,samples=samples)

def receive(conn,start):
    response=conn.getresponse()
    first=perf_counter()
    body=response.read()
    end=perf_counter()
    phases=attribution(response.headers.get_all('Server-Timing',[]))
    return dict(status=response.status,ms=round(1000*(end-start),3),firstByteMs=round(1000*(first-start),3),
                bodyMs=round(1000*(end-first),3),
                bytes=len(body),**phases),body,end

def result(conn,start):
    stats,body,_=receive(conn,start)
    return stats,json.loads(body)

def report_profile(root,n,owned,runs):
    """Measure an anonymous recipient link with one shared, partly weighed load."""
    if not 1<=owned<=n<=100000 or runs<1:raise ValueError('Invalid order, report item or sample count')
    samples=[]
    with server(root.resolve()) as (db,http,headers,_):
        populate(db,n,'empty')
        db.execute('BEGIN')
        db.execute("""UPDATE orders SET who=CASE WHEN position<=? THEN 'Test' ELSE 'Other' END,
                      grams=CASE WHEN position%2=1 THEN 100 END""",(owned,))
        db.execute("INSERT INTO loads(id,name,gross,tare,charge) VALUES(1,'Test',?,0,?)",(100*n,2*n))
        db.execute('INSERT INTO load_items SELECT id,1 FROM orders')
        db.commit()
        headers['Content-Type']='application/json'
        http.request('POST','/api/link',json.dumps({'name':'Test'}),headers)
        status,link=result(http,perf_counter())
        if status['status']!=200:raise AssertionError('Cannot create recipient link')
        data=json.dumps(link)
        public={k:v for k,v in headers.items() if k not in ('Cookie','X-Cargo-Space')}
        for i in range(-1,runs):
            start=perf_counter()
            http.request('POST','/api/report',data,public)
            sample,body=result(http,start)
            if sample['status']!=200 or body['name']!='Test' or len(body['items'])!=owned:
                raise AssertionError('Incomplete recipient report')
            for index,item in enumerate(body['items']):
                if item['delivery']!=(None if index%2 else 2):raise AssertionError('Wrong delivery allocation')
            if i>=0:samples.append(sample)
    return dict(orders=n,items=owned,medianMs=median(s['ms'] for s in samples),samples=samples)

def secondary_workspace(db,http,owner,login='second'):
    """Create an independent account on the same synthetic HTTP server."""
    headers={'Origin':owner['Origin'],'X-Cargo':'8777','Content-Type':'application/json'}
    if 'Host' in owner:headers['Host']=owner['Host']
    http.request('POST','/api/register',json.dumps(dict(login=login,password='only-for-tests-456')),headers)
    registered=http.getresponse()
    registered.read()
    if registered.status!=200:raise AssertionError('Cannot create a second workspace')
    headers['Cookie']=registered.getheader('Set-Cookie').split(';')[0]
    http.request('GET','/api/state',headers=headers)
    account=json.load(http.getresponse())['account']
    if account['super'] or account['space']==owner['X-Cargo-Space']:raise AssertionError('Expected a separate workspace')
    headers['X-Cargo-Space']=account['space']
    main=db.execute('PRAGMA database_list').fetchone()[2]
    return Path(main+'.'+account['space']+'.sqlite3'),headers

def thread_counters(pid):
    """Read Linux scheduler counters at a measurement boundary."""
    snapshot={}
    try:
        for task in (Path('/proc')/str(pid)/'task').iterdir():
            fields=dict(line.split(':',1) for line in (task/'status').read_text().splitlines() if ':' in line)
            name='network' if task.name==str(pid) else fields['Name'].strip()
            if name not in ('network','writer','writer2','reader1','reader2'):continue
            cpu,ready,_=map(int,(task/'schedstat').read_text().split())
            snapshot[name]=dict(cpuMs=cpu/1e6,readyMs=ready/1e6,voluntary=int(fields['voluntary_ctxt_switches']),
                                involuntary=int(fields['nonvoluntary_ctxt_switches']))
    except (OSError,ValueError,KeyError):
        return {}
    return snapshot

def thread_usage(before,pid):
    return {name:{k:round(value-before[name][k],6) for k,value in row.items()}
            for name,row in thread_counters(pid).items() if name in before}

def keepalive_profile(root,n,runs,secondary=False):
    """Alternate state and extension sync on the same established socket."""
    samples=[]
    with server(root.resolve()) as (db,http,headers,child):
        if secondary:
            path,headers=secondary_workspace(db,http,headers)
            with closing(sqlite3.connect(path,isolation_level=None)) as other:populate(other,n,'empty')
        else:populate(db,n,'empty')
        headers['X-Cargo-State']='rows-v1'
        sock=http.sock
        expected={}
        for i in range(-1,runs):
            if i==0:before=thread_counters(child.pid)
            sample={}
            for action in ('state','pdd'):
                start=perf_counter()
                http.request('GET','/api/'+action,headers=headers)
                stats,body,_=receive(http,start)
                if stats['status']!=200 or sock is None or http.sock is not sock:
                    raise AssertionError('HTTP connection was not reused')
                if i<0:
                    data=json.loads(body)
                    if len(data['orders'] if action=='state' else data)!=n:raise AssertionError('Unexpected order count')
                    if action=='state' and data['account']['space']!=headers['X-Cargo-Space']:
                        raise AssertionError('Unexpected workspace')
                    expected[action]=body
                elif body!=expected[action]:raise AssertionError('Response changed after warmup')
                sample[action]=stats
            if i>=0:samples.append(sample)
        usage=thread_usage(before,child.pid)
    return dict(orders=n,secondary=secondary,samples=samples,threadUsage=usage,medianMs={
        action:{key:median(s[action][key] for s in samples) for key in ('firstByteMs','bodyMs','ms')}
        for action in expected})

def ocr_profile(root,runs):
    """Measure the network loop while all the OCR resources are in flight."""
    root=root.resolve()
    files=['ocr/'+f for f in ('tesseract-core-lstm.wasm','eng.traineddata.gz','tesseract.min.js',
                             'worker.min.js','tesseract-core-lstm.js')]
    expected={f:(root/'public'/f).read_bytes() for f in files}
    samples=[]
    with running_server(root) as (_,port,_,_),ExitStack() as stack:
        def connect():
            conn=stack.enter_context(closing(HTTPConnection('127.0.0.1',port,timeout=10)))
            conn.connect()
            return conn
        assets={f:connect() for f in files}
        health=connect()
        for _ in range(runs):
            # Issue all requests first, then read the health reply before
            # draining the file bodies, to include slow-client backpressure.
            starts={}
            for f,conn in assets.items():
                starts[f]=perf_counter()
                conn.request('GET','/'+f)
            begin=perf_counter()
            health.request('GET','/api/health')
            probe,body=result(health,begin)
            if probe['status']!=200 or body['service']!='cargo-xxl':raise AssertionError('Health check failed')
            downloads={}
            for f,conn in assets.items():
                stats,body,end=receive(conn,starts[f])
                if stats['status']!=200 or body!=expected[f]:raise AssertionError('Incorrect body for '+f)
                downloads[f]=stats
            samples.append(dict(assets=downloads,health=probe,totalMs=round(1000*(end-min(starts.values())),3)))
    return dict(samples=samples,medianHealthMs=median(s['health']['ms'] for s in samples),
                medianTotalMs=median(s['totalMs'] for s in samples))

def stream_timings(requests,release=False):
    # Stream numbers are local to the one HTTP/2 session in this sample.
    streams={}
    backlogs=[]
    for request in requests:
        if release and request['metrics']:raise AssertionError('Unexpected Server-Timing in a release build')
        request.update(attribution(metric.strip() for metric in request.pop('metrics').split(',') if metric.strip()))
        backlog=request['details'].get('queue',{}).get('backlog',{})
        if 'requestId' in backlog:
            streams[backlog['requestId']]=request['stream']
            backlogs.append(backlog)
    for backlog in backlogs:
        backlog['activeStreams']={worker:streams[job] for worker,job in backlog['active'].items() if job in streams}
        if backlog.get('waitedFor') in streams:backlog['waitedForStream']=streams[backlog['waitedFor']]

@contextmanager
def hold_both_readers(db,pid):
    """Test only. A fast reader could otherwise serve an entire burst by itself."""
    db.execute('BEGIN EXCLUSIVE')
    held={}
    try:
        before=thread_counters(pid)
        start=perf_counter()
        yield held
        # A reader waiting in SQLite's busy handler sleeps between retries.
        # Release well before the 1200 ms busy timeout. On systems without
        # scheduler counters give the second worker time to enter SQLite.
        names=('reader1','reader2')
        if all(name in before for name in names):
            while perf_counter()-start<.8:
                used=thread_usage(before,pid)
                if all(used.get(name,{}).get('voluntary',0)>0 for name in names):break
                sleep(.002)
        else:sleep(.1)
        held['holdMs']=1000*(perf_counter()-start)
    finally:db.rollback()

def populate_readers(db,n,varied,mixed=False,shuffled=False,weighed_load=0):
    if not (varied or mixed):
        populate(db,n,'empty')
        return
    db.execute('CREATE TEMP TABLE profile_size AS SELECT ? AS total,? AS shuffled,? AS weighed',
               (n,shuffled,weighed_load))
    name='mixed-sync.sql' if mixed else 'varied.sql'
    db.executescript(Path(__file__).with_name(name).read_text(encoding='utf-8'))

def second_session(http,headers):
    """Use a separate login to exercise both readers on the same workspace."""
    data=json.dumps(dict(login='admin',password='only-for-tests-123'))
    http.request('POST','/api/login',data,{'X-Cargo':'8777','Origin':headers['Origin'],'Content-Type':'application/json'})
    response=http.getresponse()
    response.read()
    if response.status!=200:raise AssertionError('Second fixture login failed')
    cookie=response.getheader('Set-Cookie').split(';')[0]
    if cookie==headers['Cookie']:raise AssertionError('Expected independent sessions')
    return dict(headers,Cookie=cookie)

@contextmanager
def restart_backend(root,db,executable,journal,backend,pids,prepare_secondary=None):
    """Keep the original TLS client and Caddy, replace only their upstream."""
    child=backend['child']
    child.terminate()
    if child.wait(timeout=5):raise RuntimeError('Initial backend did not stop')
    path=Path(db.execute('PRAGMA database_list').fetchone()[2])
    # The TLS client created the other workspace before signaling ready.
    # Keep fixture population outside both timed intervals.
    if prepare_secondary:
        with closing(sqlite3.connect(secondary_path(db),isolation_level=None)) as other:
            prepare_secondary(other)
    startup={}
    with launch_server(root,path,executable,backend['origin'],journal,startup,port=backend['port']) as (_,_,process):
        pids['server']=process.pid
        yield startup

def launch_details(startup):
    details=attribution(startup['metrics'])
    details.update(worker='startup',ms=startup['ms'])
    if 'boundary' in startup:details['boundary']=startup['boundary']
    return details

def measure_streams(args,pids,lock_db=None,restart=None):
    """Bracket only the burst, excluding warmup, handshakes and decoding."""
    from profile_https import client_output,https_client,wait_for
    with https_client(args) as client,ExitStack() as stack:
        wait_for(client,'ready')
        startup=stack.enter_context(restart) if restart else None
        before=thread_counters(pids['server'])
        server_start=process_cpu(pids['server'])
        cpu=process_cpu(pids['proxy'])
        with sample_memory(pids['server']) as memory:
            with hold_both_readers(lock_db,pids['server']) if lock_db is not None else nullcontext({}) as held:
                client.stdin.write(b'go\n')
                client.stdin.flush()
            wait_for(client,'received',timeout=65)
            received=perf_counter_ns()
        end=process_cpu(pids['proxy'])
        server_end=process_cpu(pids['server'])
        usage=dict(serverMemory=memory,threadUsage=thread_usage(before,pids['server']),**held)
        if startup:
            usage['untilReadMs']=(received-startup['start'])/1e6
            usage['startup']=launch_details(startup)
        if server_start is not None and server_end is not None:usage['serverCpuMs']=server_end-server_start
        if cpu is not None and end is not None:usage['proxyCpuMs']=end-cpu
        return json.loads(client_output(client,b'decode\n')),usage

def check_delivery(report,n,weighed):
    expected=dict(assigned=n-n//5,weighedLoad=weighed,estimated=weighed,charge=13*weighed)
    if report.get('delivery')!=expected:raise AssertionError('Unexpected load membership or delivery estimates')

def check_state_delivery(decoded,report,n,weighed_load):
    report['delivery']=dict(assigned=sum(o[24] is not None for o in decoded['orders']),
                            weighedLoad=sum(o[24]==2 for o in decoded['orders']),
                            estimated=len(decoded['estimatedGrams']),charge=sum(decoded['delivery'].values()))
    check_delivery(report,n,weighed_load)

def read_burst(root,n,readers,http2=False,encoding='auto',*,hold_readers=False,two_sessions=False,varied=False,warm_encoding=None,
               with_sync=False,sync=False,mixed=False,shuffled=False,release=False,weighed_load=0,startup=False,secondary=False):
    """Release connected clients together. Decode only after all responses arrive."""
    if not 1<=readers<=32:raise ValueError('Expected 1 to 32 simultaneous readers')
    if warm_encoding and not http2:raise ValueError('Warmup streams need HTTP/2')
    if startup and (not http2 or warm_encoding or hold_readers):
        raise ValueError('Restart before an HTTP/2 burst requires no warmup or held readers')
    if secondary and not startup:raise ValueError('Secondary read bursts require a restart')
    if with_sync and (not http2 or readers>31):raise ValueError('Sync probes need HTTP/2 and at most 31 readers')
    if mixed and not sync:raise ValueError('The mixed sync fixture needs sync requests')
    if shuffled and not varied:raise ValueError('Shuffled state reads need the varied fixture')
    if weighed_load and (not varied or sync or not 1<=weighed_load<=n-n//5):
        raise ValueError('Expected a positive number of assigned purchases in a varied state read')
    sequence='shuffled' if shuffled else 'ascending'
    two_sessions=two_sessions or hold_readers
    if two_sessions and readers<2:raise ValueError('Two sessions require at least two readers')
    if sync and (with_sync or two_sessions or mixed and varied):raise ValueError('Incompatible sync fixtures')
    journal='delete' if hold_readers else None
    executable='cargo' if release else 'profile-server'
    if http2:
        from profile_https import https_server
        pids={}
        backend={} if startup else None
        with https_server(root.resolve(),executable,processes=pids,journal=journal,restart=backend) as (db,command):
            def prepare(target):
                populate_readers(target,n,varied,mixed,shuffled,weighed_load)
            if not secondary:prepare(db)
            args=[*command,str(readers),str(n),encoding,'with-sync' if with_sync else 'measure']
            fixture=''
            if two_sessions:fixture='scoped-sessions' if hold_readers else 'sessions'
            if sync:fixture='mixed-sync' if mixed else 'varied-sync' if varied else 'sync'
            args.extend((warm_encoding or '',fixture,'secondary' if secondary else 'root'))
            restart=restart_backend(root.resolve(),db,executable,journal,backend,pids,
                                    prepare if secondary else None) if startup else None
            sample,usage=measure_streams(args,pids,db if hold_readers else None,restart)
            sample.update(varied=varied,executable=executable,**usage)
            if weighed_load:check_delivery(sample,n,weighed_load)
            if varied:sample['sequence']=sequence
            measured=[*sample['requests'],*sample.get('probes',{}).values()]
            stream_timings([*measured,*sample.get('warmup',[])],release)
            if not release:sample['workerActivity']=worker_activity(measured)
            return sample
    with server(root.resolve(),journal=journal,executable=executable) as (db,http,headers,child):
        populate_readers(db,n,varied,mixed,shuffled,weighed_load)
        if not sync:headers['X-Cargo-State']='rows-v1'
        logins=[headers,second_session(http,headers)] if two_sessions else [headers]
        # Explicit and implicit workspace selection remain distinct. The
        # artificial lock test needs both readers to enter SQLite.
        if hold_readers:logins[1].pop('X-Cargo-Space')
        ready=Barrier(readers,timeout=10)
        def read(index):
            with closing(HTTPConnection(http.host,http.port,timeout=30)) as client:
                client.connect()
                ready.wait()
                start=perf_counter()
                client.request('GET','/api/pdd' if sync else '/api/state',headers=logins[index%len(logins)])
                stats,body,end=receive(client,start)
                if two_sessions:stats['clientSession']=1+index%2
                return start,end,dict(stats,client=index),body
        before=thread_counters(child.pid)
        server_start=process_cpu(child.pid)
        with ThreadPoolExecutor(max_workers=readers) as pool,sample_memory(child.pid) as memory:
            with hold_both_readers(db,child.pid) if hold_readers else nullcontext({}) as held:
                pending=[pool.submit(read,i) for i in range(readers)]
            results=[task.result() for task in pending]
        usage=thread_usage(before,child.pid)
        server_end=process_cpu(child.pid)
        first=min(row[0] for row in results)
        expected=results[0][3]
        requests=[]
        for start,end,stats,body in results:
            if stats['status']!=200 or body!=expected:raise AssertionError('Inconsistent read responses')
            if release and stats['phases']:raise AssertionError('Unexpected Server-Timing in a release build')
            stats.update(startMs=round(1000*(start-first),3),endMs=round(1000*(end-first),3))
            requests.append(stats)
        report=dict(protocol='http/1.1',totalMs=max(r['endMs'] for r in requests),requests=requests,
                    varied=varied,executable=executable,serverMemory=memory,threadUsage=usage,**held)
        if not release:report['workerActivity']=worker_activity(requests)
        if server_start is not None and server_end is not None:report['serverCpuMs']=server_end-server_start
        decoded=json.loads(expected)
        if sync:
            aliases=(n+6)//10 if mixed else 0
            if len(decoded)!=n+aliases:raise AssertionError('Unexpected sync count')
            report['sync']=dict(items=len(decoded),aliases=aliases,sha256=hashlib.sha256(expected).hexdigest(),
                                refresh=sum(p['refresh'] for p in decoded.values()),
                                refunded=sum(p.get('refunded',False) for p in decoded.values()))
        elif len(decoded['orders'])!=n:raise AssertionError('Unexpected order count')
        if weighed_load:check_state_delivery(decoded,report,n,weighed_load)
        if varied:
            ids=decoded if sync else (o[1] for o in decoded['orders'])
            report.update(sequence=sequence,idDescents=sum(a>b for a,b in pairwise(ids)))
        return report

def memory_delta(before,pid):
    held=rss_bytes(pid)
    return dict(beforeBytes=before,heldBytes=held,
                heldDeltaBytes=held-before if before is not None and held is not None else None)

def slow_https(root,n,readers,encoding,title):
    from profile_https import client_output,https_client,https_server,wait_for
    pids={}
    with https_server(root.resolve(),processes=pids) as (db,command):
        populate(db,n,'empty')
        db.execute('UPDATE orders SET title=?',(title,))
        version=db.execute('SELECT version FROM shipment').fetchone()[0]
        args=[*command,'slow',str(n),encoding,str(readers)]
        with https_client(args) as client:
            wait_for(client,'ready')
            before={name:rss_bytes(pid) for name,pid in pids.items()}
            counters=thread_counters(pids['server'])
            proxy_start=process_cpu(pids['proxy'])
            client.stdin.write(b'go\n')
            client.stdin.flush()
            wait_for(client,'held')
            memory={name:memory_delta(before[name],pid) for name,pid in pids.items()}
            held=thread_usage(counters,pids['server'])
            proxy_held=process_cpu(pids['proxy'])
            if proxy_start is not None and proxy_held is not None:
                memory['proxy']['heldCpuMs']=proxy_held-proxy_start
            sample=json.loads(client_output(client,b'continue\n'))
            sample.update(heldThreadUsage=held,threadUsage=thread_usage(counters,pids['server']))
        current,cost=db.execute('SELECT version,cost FROM shipment CROSS JOIN orders WHERE position=1').fetchone()
        if current!=version+1 or cost!=1042:raise AssertionError('Edit during transfer was not committed')
        sample.update(memory['server'],proxy=memory['proxy'],versions=current-version)
        measured=[*sample['requests'],sample['writer'],*sample['updated']]
        stream_timings(measured)
        sample['workerActivity']=worker_activity(measured)
        return sample

def slow_readers(root,n,readers,http2=False,encoding='auto'):
    """Keep the original responses in flight while replacing the snapshot."""
    if not 2<=readers<=30:raise ValueError('Expected 2 to 30 slow readers plus two probes')
    title='Синяя упаковка, размер M. '*5
    if http2:return slow_https(root,n,readers,encoding,title)
    with server(root.resolve()) as (db,http,headers,child),ExitStack() as stack:
        populate(db,n,'empty')
        db.execute('UPDATE orders SET title=?',(title,))
        headers['X-Cargo-State']='rows-v1'
        clients=[stack.enter_context(closing(HTTPConnection(http.host,http.port,timeout=30)))
                 for _ in range(readers+2)]
        # Check both readers before and after the edit. The slow clients
        # themselves share a session, just like multiple browser tabs.
        other=second_session(http,headers)
        other.pop('X-Cargo-Space') # Exercise both scoped and initial page reads.
        for conn in clients:conn.connect()
        def request(conn):
            begin=perf_counter()
            conn.request('GET','/api/state',headers=other if conn is clients[-1] else headers)
            response=conn.getresponse()
            elapsed=(perf_counter()-begin)*1000
            if response.status!=200:raise AssertionError(('Failed state read',response.status))
            return response,dict(firstByteMs=elapsed,**attribution(response.headers.get_all('Server-Timing',[])))
        with ThreadPoolExecutor(max_workers=readers) as pool:
            warm=list(pool.map(request,clients[-2:]))
            expected=warm[0][0].read()
            if warm[1][0].read()!=expected or len(json.loads(expected)['orders'])!=n:
                raise AssertionError('Inconsistent warmup snapshots')
            before=rss_bytes(child.pid)
            counters=thread_counters(child.pid)
            start=perf_counter()
            pending=list(pool.map(request,clients[:-2]))
            headers_ms=(perf_counter()-start)*1000
            memory=memory_delta(before,child.pid)
            held=thread_usage(counters,child.pid)
            # One reader disconnects. Replace the cached responses while
            # the other readers still need the old version's final bytes.
            pending[0][0].close()
            clients[0].close()
            db.execute("UPDATE orders SET title='New' WHERE id='000000000'")
            updated=list(pool.map(request,clients[-2:]))
            for response,_ in updated:
                if json.load(response)['orders'][0][2]!='New':raise AssertionError('Stale snapshot')
            for response,_ in pending[1:]:
                if response.read()!=expected:raise AssertionError('Changed bytes of an in-flight reply')
            return dict(orders=n,bytes=len(expected),cancelled=1,requests=[r for _,r in pending],
                        workerActivity=worker_activity(r for _,r in pending+updated),
                        heldThreadUsage=held,threadUsage=thread_usage(counters,child.pid),
                        updated=[r for _,r in updated],headersMs=headers_ms,totalMs=(perf_counter()-start)*1000,
                        protocol='http/1.1',**memory)

def secondary_path(db):
    space,=db.execute('SELECT space FROM accounts WHERE super=0').fetchone()
    return db.execute('PRAGMA database_list').fetchone()[2]+'.'+space+'.sqlite3'

def price_change(i,n):
    price=dict(who='',cost=1042+i,currency='BYN')
    return json.dumps(dict(version=i+1,pricesOnly=True,changes={f'{i%n:09d}':price}))

def workspace_profile(root,n,runs,http2=False,encoding='auto',release=False,edit_first=False):
    """Alternate two signed-in clients, first the page then its extension."""
    if not 2<=n<=100000 or runs<1:raise ValueError('Expected at least two orders and one run')
    executable='cargo' if release else 'profile-server'
    with ExitStack() as stack:
        enter=stack.enter_context
        if http2:
            from profile_https import client_output,https_client,https_server,wait_for
            pids={}
            db,command=enter(https_server(root.resolve(),executable,processes=pids))
            pid=pids['server']
            client=enter(https_client([*command,'workspaces',str(n),encoding,str(runs),'','edit' if edit_first else '']))
            wait_for(client,'ready')
            path=secondary_path(db)
        else:
            db,http,owner,child=enter(server(root.resolve(),executable=executable))
            pid=child.pid
            path,tenant=secondary_workspace(db,http,owner)
        populate(db,n,'empty')
        with closing(sqlite3.connect(path,isolation_level=None)) as other:populate(other,n-1,'empty')
        if http2:
            client.stdin.write(b'start\n')
            client.stdin.flush()
            wait_for(client,'warm')
            before=thread_counters(pid)
            data=json.loads(client_output(client,b'go\n'))
            samples=data['samples']
            for sample in samples:stream_timings(sample.values(),release)
        else:
            sock=http.sock
            expected,samples={},[]
            for i in range(-2,runs):
                if i==0:before=thread_counters(pid)
                sample={}
                if edit_first and i>=0:
                    change=price_change(i,n)
                    start=perf_counter()
                    http.request('PUT','/api/state',change,{**owner,'Content-Type':'application/json'})
                    stats,reply=result(http,start)
                    if stats['status']!=200 or http.sock is not sock or reply['version']!=i+2:
                        raise AssertionError('Expected a price change in the first workspace')
                    sample['firstEdit']=stats
                for name,headers,count in (('first',owner,n),('second',tenant,n-1)):
                    for kind in ('state','pdd'):
                        key=name+kind.title()
                        head=dict(headers)
                        if kind=='state':
                            del head['X-Cargo-Space']
                            head['X-Cargo-State']='rows-v1'
                        start=perf_counter()
                        http.request('GET','/api/'+kind,headers=head)
                        stats,raw,_=receive(http,start)
                        if stats['status']!=200 or sock is None or http.sock is not sock:
                            raise AssertionError('Expected a reply on the original connection')
                        if i==-2:
                            body=json.loads(raw)
                            if kind=='state' and body['account']['space']!=headers['X-Cargo-Space']:
                                raise AssertionError('Unexpected workspace')
                            if len(body['orders'] if kind=='state' else body)!=count:raise AssertionError('Wrong order count')
                            expected[key]=raw
                        elif edit_first and i>=0 and key=='firstState':
                            body=json.loads(raw)
                            if (body['account']['space']!=owner['X-Cargo-Space'] or len(body['orders'])!=n or
                                body['version']!=i+2 or body['orders'][i%n][13]!=1042+i):
                                raise AssertionError('Expected the edited snapshot')
                        elif raw!=expected[key]:raise AssertionError('Workspace response changed')
                        sample[key]=stats
                if i>=0:samples.append(sample)
            data=dict(protocol='http/1.1',samples=samples)
        data.update(orders=[n,n-1],runs=len(samples),editFirst=edit_first,executable=executable,threadUsage=thread_usage(before,pid),
                    medianMs={k:median(s[k]['ms'] for s in samples) for k in samples[0]})
        if not release:
            cached={'reuse_state','reuse_pdd','reuse_zstd'}
            data['reused']={k:sum(not cached.isdisjoint(s[k]['details']) for s in samples)
                            for k in samples[0] if k!='firstEdit'}
        return data

def edit_profile(root,n,runs,http2=False,encoding='auto',secondary=False,release=False):
    """Keep the connection open. Advance the revision only after an acknowledgement."""
    executable='cargo' if release else 'profile-server'
    with ExitStack() as stack:
        enter=stack.enter_context
        if http2:
            from profile_https import client_output,https_client,https_server,wait_for
            db,command=enter(https_server(root.resolve(),executable))
            client=enter(https_client([*command,'edits',str(n),encoding,str(runs),'','secondary' if secondary else 'root']))
            wait_for(client,'ready')
            if secondary:path=secondary_path(db)
        else:
            db,http,headers,_=enter(server(root.resolve(),executable=executable))
            if secondary:path,headers=secondary_workspace(db,http,headers)
            headers['Content-Type']='application/json'
        if secondary:db=enter(closing(sqlite3.connect(path,isolation_level=None)))
        populate(db,n,'empty')
        if http2:
            data=json.loads(client_output(client,b'start\n'))
            samples=data['samples']
            stream_timings(samples,release)
        else:
            sock=http.sock
            samples=[]
            for i in range(runs+1):
                change=price_change(i,n)
                start=perf_counter()
                http.request('PUT','/api/state',change,headers)
                stats,reply=result(http,start)
                if stats['status']!=200 or sock is None or http.sock is not sock or reply['version']!=i+2:
                    raise AssertionError('Expected consecutive updates on the original connection')
                samples.append(stats)
            data=dict(protocol='http/1.1',samples=samples)
        version=db.execute('SELECT version FROM shipment').fetchone()[0]
        changed=db.execute('SELECT id,cost,currency FROM orders WHERE cost IS NOT NULL ORDER BY position').fetchall()
        expected=[(f'{i:09d}',1042+i+(runs-i)//n*n,'BYN') for i in range(min(n,runs+1))]
        if version!=runs+2 or changed!=expected:raise AssertionError('Wrong saved prices or version')
        warmup=samples.pop(0)
        data.update(orders=n,secondary=secondary,executable=executable,versions=version-1,
                    warmup=warmup,medianMs=median(s['ms'] for s in samples))
        return data

def writer_trial(root,n,http2=False,encoding='auto',release=False,bulk=False):
    """Block the first workspace and enqueue a stale edit before an independent one."""
    executable='cargo' if release else 'profile-server'
    payload=import_payload(1,n,metadata=True) if bulk else None
    if payload and len(payload)>32*1024**2:raise ValueError('Reduce --orders to fit the 32 MiB request limit')
    with ExitStack() as stack:
        enter=stack.enter_context
        if http2:
            from profile_https import client_output,https_client,https_server,wait_for
            pids={}
            db,command=enter(https_server(root.resolve(),executable,processes=pids))
            pid=pids['server']
            client=enter(https_client([*command,'writers',str(n),encoding,str(len(payload) if bulk else 0)]))
            if bulk:
                wait_for(client,'upload')
                client.stdin.write(payload)
                client.stdin.flush()
            wait_for(client,'ready')
            path=secondary_path(db)
        else:
            db,first,headers,child=enter(server(root.resolve(),executable=executable))
            pid=child.pid
            path,secondary=secondary_workspace(db,first,headers)
            headers['Content-Type']='application/json'
            pool=enter(ThreadPoolExecutor(3))
            pending={}
            def send(name,who,cost,upload=None):
                conn=enter(closing(HTTPConnection(first.host,first.port,timeout=10)))
                data=upload or json.dumps(dict(version=1,pricesOnly=True,changes={'000000000':dict(who='',cost=cost,currency='BYN')}))
                begin=perf_counter()
                if upload:conn.request('POST','/api/orders',data,who)
                else:conn.request('PUT','/api/state',data,who)
                pending[name]=pool.submit(receive,conn,begin)
        other=enter(closing(sqlite3.connect(path,isolation_level=None)))
        for workspace in (db,other):populate(workspace,n,'empty')
        db.execute('BEGIN IMMEDIATE')
        try:
            before=thread_counters(pid)
            start=perf_counter()
            if http2:
                client.stdin.write(b'locked\n')
                client.stdin.flush()
                wait_for(client,'submitted')
            else:send('write',headers,1042)
            # HTTP/2 streams may reach the backend out of order. Observe
            # the first writer sleeping in SQLite before sending its rival.
            observed=None
            if 'writer' in before:
                while perf_counter()-start<.5:
                    if thread_usage(before,pid).get('writer',{}).get('voluntary',0)>0:
                        observed=round(1000*(perf_counter()-start),3)
                        break
                    sleep(.002)
                if observed is None:raise AssertionError('Did not observe the first writer waiting')
            else:sleep(.05)
            if http2:
                client.stdin.write(b'rival\n')
                client.stdin.flush()
                wait_for(client,'queued')
            else:
                send('rival',headers,1043)
                sleep(.015)
                send('other',secondary,2071,payload)
            # Use a fixed hold in both builds, even if the second edit
            # finishes immediately. SQLite's busy timeout is 1200 ms.
            sleep(.25)
        finally:
            held=(perf_counter()-start)*1000
            db.execute('ROLLBACK')
        if http2:
            data=json.loads(client_output(client))
            requests=data['requests']
            stream_timings(requests.values(),release)
        else:
            requests={}
            for name,future in pending.items():
                r,_,end=future.result()
                r['endMs']=round((end-start)*1000,3)
                r['startMs']=round(r['endMs']-r['ms'],3)
                requests[name]=r
            data=dict(protocol='http/1.1',requests=requests)
        usage=thread_usage(before,pid)
        if [requests[k]['status'] for k in ('write','rival','other')]!=[200,409,200]:
            raise AssertionError(('Expected one conflict in the first workspace',round(held,2),
                                  {key:(r['status'],r.get('startMs'),r.get('endMs'),
                                        r['details'].get('queue',{}).get('backlog'))
                                   for key,r in requests.items()}))
        for workspace,cost in ((db,1042),(other,None if bulk else 2071)):
            row=workspace.execute("SELECT version,cost FROM shipment CROSS JOIN orders WHERE orders.id='000000000'").fetchone()
            if row!=(2,cost):raise AssertionError('Wrong revision or workspace')
        if bulk:
            count,details=other.execute('SELECT count(*),(SELECT count(*) FROM pdd_details) FROM orders').fetchone()
            if (count,details)!=(n*2,n):raise AssertionError('Incomplete second import')
            data['imported']=n
        data.update(executable=executable,committed=2,holdMs=round(held,3),writerWaitObservedMs=observed,threadUsage=usage,
                    overlap=requests['other']['endMs']<requests['write']['endMs'])
        if not release:data['workerActivity']=worker_activity(requests.values())
        return data

def trial(root,n):
    with server(root.resolve()) as (db,writer,headers,_):
        populate(db,n,'empty')
        version=db.execute('SELECT version FROM shipment').fetchone()[0]
        key=db.execute('SELECT id FROM orders ORDER BY position LIMIT 1').fetchone()[0]
        headers.update({'Content-Type':'application/json','X-Cargo-State':'rows-v1'})
        change=json.dumps(dict(version=version,pricesOnly=True,changes={key:dict(who='',cost=1042,currency='BYN')}))
        samples={}
        connect=lambda:closing(HTTPConnection(writer.host,writer.port,timeout=10))
        with connect() as reader,connect() as rival:
            # A RESERVED lock delays another writer, but permits readers.
            # Use an already-established connection for the first write.
            db.execute('BEGIN IMMEDIATE')
            try:
                start=perf_counter()
                writer.request('PUT','/api/state',change,headers)
                sleep(.025)
                for name in ('health','state','pdd'):
                    begin=perf_counter()
                    reader.request('GET','/api/'+name,headers=headers)
                    samples[name],body=result(reader,begin)
                    if samples[name]['status']!=200:raise AssertionError((name,samples[name]))
                    if name=='state' and (body['version']!=version or len(body['orders'])!=n):
                        raise AssertionError('Expected the last committed version')
                    if name=='pdd' and len(body)!=n:raise AssertionError('Unexpected sync size')
                begin=perf_counter()
                reader.request('POST','/api/ai/settings','{}',headers)
                samples['settings'],body=result(reader,begin)
                if samples['settings']['status']!=200 or body.get('admins')!=[]:
                    raise AssertionError('Unexpected settings response')
                pending=not select([writer.sock],[],[],0)[0]
                second=perf_counter()
                rival.request('PUT','/api/state',change,headers)
                sleep(.015)
            finally:
                db.execute('ROLLBACK')
            samples['write'],_=result(writer,start)
            samples['rival'],_=result(rival,second)
            current,cost=db.execute('SELECT version,cost FROM shipment CROSS JOIN orders WHERE orders.id=?',(key,)).fetchone()
            return dict(overlap=pending,requests=samples,versions=current-version,cost=cost,
                        workerActivity=worker_activity(samples.values()))

def import_indices(n,shuffled):
    indices=range(n)
    if shuffled:
        indices=list(indices)
        Random(8777).shuffle(indices)
    return indices

def market_row(i,shared=False):
    """Same shops, accounts and parcel splits as profile-state --market."""
    shop,prefix=(('1688','a8-'),('taobao','tb-'),('dewu','dw-'))[i%3]
    account='first' if i%2 else 'second'
    identity=hashlib.sha256(f'{shop}/{account}/{i}/{i}'.encode()).hexdigest()[:32]
    label=i-6 if shared and (i-1)%12>=6 else i
    track=f'TRACK{label:09d}'
    row=dict(market=shop,account=account,orderId=str(i),lineId=str(i),id=prefix+identity,
             date='2026-03-31 13:15:12',title='Товар',original='商品',sku='Orange',path='',who='Test',
             carrier='ZTO',tracking=track,qty=1,cny=3990,paid=True,goodsId='1234567',skuId=str(i),
             stage='transit' if i%10 else 'refunded')
    if i%4==0:
        row.update(qty=3,cny=3991,parcels=[dict(tracking=track,carrier='ZTO',qty=1),
                                          dict(tracking=track+'B',carrier='ZTO',qty=2)])
    return row

def import_payload(version,n,compact=False,translated=False,metadata=False,shuffled=False,market=False,shared=False,update=False):
    template=dict(date='2026-03-11 12:45:00',title='Clips',qty=1,original='Food clips',sku='Blue',
                  carrier='ZTO',path='images/example.jpg',who='',cny=608,paid=True)
    if translated:template.update(title='Зажимы',translation=dict(variant='Синий'))
    rows=[]
    for i in import_indices(n,shuffled):
        if market:
            row=market_row(i+1,shared)
            if update:
                row.update(stage='signed',action='update')
                if row.pop('parcels',None):row['tracking']=''
            rows.append(row)
            continue
        row=dict(template,id=f'260311-{i:014d}',tracking=f'TRACK{i}')
        if metadata:row.update(stage='transit' if i%3 else 'signed',goodsId='9999',skuId=str(i))
        rows.append(row)
    payload=dict(version=version,rows=rows)
    if compact:
        columns='date id title original sku carrier tracking path who qty cny paid action stage goodsId skuId translation'.split()
        if market:columns+=['market','account','orderId','lineId','parcels']
        payload.update(rowFormat='market-v1' if market else 'pdd-v1',rows=[[row.get(k) for k in columns] for row in rows])
    return json.dumps(payload,separators=(',',':'),ensure_ascii=False).encode()

def seed_import(db,n,existing,shuffled):
    """Space prior purchases evenly through the exact sequence sent to the server."""
    if not 0<=existing<=n:raise ValueError('Existing purchases must fit in the batch')
    if not existing:return []
    prior=[i for pos,i in enumerate(import_indices(n,shuffled)) if (pos+1)*existing//n>pos*existing//n]
    db.execute('BEGIN')
    db.executemany("""INSERT INTO orders(id,ordered_at,title,original,sku,variant,carrier,tracking,image_path,qty,cny)
        VALUES(?, '2026-03-11 12:45:00','Earlier','','','','','','old.jpg',1,99)""",
        ((f'260311-{i:014d}',) for i in prior))
    db.commit()
    return prior

def verify_market(db,lines,orders,shared,update):
    saved,tracks=db.execute("""SELECT count(*),count(DISTINCT o.tracking)
        FROM orders o JOIN market_allocations a ON a.order_id=o.id
        JOIN market_lines m ON m.id=a.line JOIN pdd_details d ON d.order_id=o.id
        LEFT JOIN pdd_refunds r ON r.order_id=o.id
        WHERE m.line_id=m.external_id AND m.account=CASE m.line_id%2 WHEN 0 THEN 'second' ELSE 'first' END
          AND m.market=CASE m.line_id%3 WHEN 0 THEN '1688' WHEN 1 THEN 'taobao' ELSE 'dewu' END
          AND o.position=m.line_id+(m.line_id-1)/4+a.part-1 AND o.qty=a.part
          AND o.tracking=printf('TRACK%09d%s',m.line_id-CASE WHEN ? AND (m.line_id-1)%12>=6 THEN 6 ELSE 0 END,
                                CASE a.part WHEN 1 THEN '' ELSE 'B' END)
          AND o.cny=CASE WHEN a.part=2 THEN 2661 WHEN m.line_id%4=0 THEN 1330 ELSE 3990 END
          AND d.goods_id='1234567' AND d.sku_id=m.line_id AND (r.order_id IS NOT NULL)=(m.line_id%10=0)
          AND d.stage=CASE WHEN ? THEN 'signed' WHEN m.line_id%10=0 THEN '' ELSE 'transit' END""",(shared,update)).fetchone()
    if saved!=orders or db.execute('SELECT count(*) FROM market_lines').fetchone()[0]!=lines:
        raise AssertionError('Changed marketplace line or parcel details')
    return saved,tracks

def import_summary(db,version,n,write,result,reads,protocol,usage,prior,executable,compact=False,translated=False,metadata=False,
                   shuffled=False,market=False,shared=False,update=False,payments=False):
    release=executable=='cargo'
    if release and any(r['phases'] for r in [write,*reads]):
        raise AssertionError('Unexpected server timings in a release build')
    lines=n
    if market:n+=lines//4
    current,count=db.execute('SELECT version,(SELECT count(*) FROM orders) FROM shipment').fetchone()
    updated=n if update else 0
    added=n-len(prior)-updated
    if (write['status']!=200 or result!=dict(added=added,updated=updated,skipped=len(prior)) or count!=n
            or current!=version+int(added+updated>0)):
        raise AssertionError(('Order import failed',write))
    if update:
        # Every tenth line has a refund. Every twentieth includes a second refunded box.
        active=n-lines//10-lines//20
        if any(r['orders']!=n or r['refresh'] not in (0,active) for r in reads):
            raise AssertionError('Partial status update became visible')
    preserved=0
    expected=import_indices(n,shuffled)
    if prior:
        seen=set(prior)
        expected=prior+[i for i in expected if i not in seen]
        preserved=db.execute("""SELECT count(*) FROM orders o LEFT JOIN pdd_details d ON d.order_id=o.id
            WHERE o.position<=? AND o.title='Earlier' AND o.cny=99 AND d.order_id IS NULL""",(len(prior),)).fetchone()[0]
        if preserved!=len(prior):raise AssertionError('Changed pre-existing orders')
    if not market:
        stored=db.execute('SELECT id FROM orders ORDER BY position')
        for (key,),i in zip(stored,expected,strict=True):
            if key!=f'260311-{i:014d}':raise AssertionError('Changed purchase order')
    flags=db.execute("SELECT count(*),coalesce(sum(title_ru),0),coalesce(sum(variant_ru),0) FROM order_localization").fetchone()
    translations=0
    if translated:
        translations=db.execute("""SELECT count(*) FROM orders o JOIN order_localization l ON o.id=l.order_id
            WHERE title='Зажимы' AND variant='Синий' AND sku='Blue' AND title_ru AND variant_ru""").fetchone()[0]
        if translations!=added:raise AssertionError('Translation or source variant lost')
    saved=0
    if market:
        saved,tracks=verify_market(db,lines,n,shared,update)
    elif metadata:
        saved=db.execute("""SELECT count(*) FROM pdd_details WHERE goods_id='9999'
            AND order_id=printf('260311-%014d',sku_id)
            AND stage=CASE WHEN sku_id%3=0 THEN 'signed' ELSE 'transit' END""").fetchone()[0]
        if saved!=added:raise AssertionError('Missing or incorrect order details')
    report=dict(orders=n,added=added,updated=updated,skipped=len(prior),preserved=preserved,versions=current-version,writer=write,reads=reads,protocol=protocol,
                rowFormat=('market-v1' if market else 'pdd-v1') if compact else 'objects',translations=translations,detailsSaved=saved,
                sequence='shuffled' if shuffled else 'ascending',
                localization=dict(zip(('stored','titles','variants'),flags,strict=True)),
                threadUsage=usage,overlap=any(r['endMs']<write['endMs'] and r['status']==200 for r in reads),
                executable=executable,maxSessionMs=None if release else max(r['phases']['session_account'] for r in reads),
                maxWaitMs=max((r['ms'] for r in reads if r['orders']!=n or (update and r['refresh'])),default=None))
    if not release:report['workerActivity']=worker_activity([write,*reads])
    if market:report.update(lines=lines,tracks=tracks,shared=shared)
    if payments:
        # Timestamps tie. Payment numbers follow sorted order IDs, even
        # when inserts are shuffled or some IDs predate the upload.
        pairs=db.execute("""SELECT l.payment,l.kind,l.share,o.cost,o.currency
            FROM bank_links l JOIN orders o ON o.id=l.order_id
            WHERE o.position>? ORDER BY o.id""",(len(prior),))
        kind='repeat' if added>1 else 'exact'
        if (db.execute('SELECT count(*) FROM bank_links').fetchone()[0]!=added or
                any(pair!=(i,kind,304,304,'BYN') for i,pair in zip(range(1,added+1),pairs,strict=True))):
            raise AssertionError('Changed payment pairing or price')
        report['priced']=added
    return report

def process_cpu(pid):
    # Caddy can create and retire threads mid-upload. Use process totals.
    try:
        fields=(Path('/proc')/str(pid)/'stat').read_text().rsplit(')',1)[1].split()
        return (int(fields[11])+int(fields[12]))*1000/os.sysconf('SC_CLK_TCK')
    except (OSError,ValueError,KeyError,IndexError,AttributeError):
        return None

def prepare_import(db,n,existing,fixture):
    fixture=fixture.copy()
    payments=fixture.pop('payments',False)
    if payments and fixture.get('market'):raise ValueError('Waiting debits require PDD purchases')
    if fixture.get('update') and (not fixture.get('market') or existing):
        raise ValueError('Updates require an unseeded marketplace fixture')
    prior=seed_import(db,n,existing,fixture.get('shuffled',False))
    if payments and n>existing:
        # One identical debit per new 6.08 CNY purchase. Commit the
        # fixture before opening the measured writer transaction.
        db.execute("""WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<?)
            INSERT INTO bank_operations(id,day,posted,amount,byn,fee,retail,source,copy)
            SELECT i,'2026-03-11','2026-03-12',-608,-304,0,1,1,i FROM seq""",(n-existing,))
        db.commit()
    version=db.execute('SELECT version FROM shipment').fetchone()[0]
    seed=None
    if fixture.get('update'):
        seed=import_payload(version,n,**dict(fixture,update=False))
        version+=1
    payload=import_payload(version,n,**fixture)
    if max(len(payload),len(seed or b''))>32*1024*1024:raise ValueError('Reduce --orders to fit the 32 MiB request limit')
    return prior,version,payload,n+n//4 if fixture.get('market') else n,seed

def import_https(root,n,encoding,*,existing=0,release=False,call_cpu=False,**fixture):
    from profile_https import client_output,https_client,https_server,wait_for
    pids={}
    executable='cargo' if release else 'profile-server'
    with https_server(root.resolve(),executable,processes=pids,call_cpu=call_cpu) as (db,command):
        prior,version,payload,orders,seed=prepare_import(db,n,existing,fixture)
        options=['update',str(len(seed))] if seed else [str(existing)]
        with https_client([*command,'import',str(orders),encoding,*options]) as client:
            if seed:
                wait_for(client,'seed')
                client.stdin.write(seed)
                client.stdin.flush()
            wait_for(client,'ready')
            before=thread_counters(pids['server'])
            cpu=process_cpu(pids['proxy'])
            server_start=process_cpu(pids['server'])
            with sample_memory(pids['server']) as memory:
                output=client_output(client,payload)
            usage=thread_usage(before,pids['server'])
            server_end=process_cpu(pids['server'])
            end=process_cpu(pids['proxy'])
        sample=json.loads(output)
        write,reads=sample['writer'],sample['reads']
        write['serverMemory']=memory
        stream_timings([write,*reads],release)
        report=import_summary(db,version,n,write,sample['result'],reads,sample['protocol'],usage,prior,executable,**fixture)
        if server_start is not None and server_end is not None:report['serverCpuMs']=server_end-server_start
        if cpu is not None and end is not None:report['proxyCpuMs']=end-cpu
        return report

def during_import(root,n,*,existing=0,release=False,call_cpu=False,**fixture):
    """Observe sync requests throughout a real writer transaction, including commit."""
    executable='cargo' if release else 'profile-server'
    with server(root.resolve(),executable=executable,call_cpu=call_cpu) as (db,writer,headers,child):
        prior,version,payload,orders,seed=prepare_import(db,n,existing,fixture)
        headers['Content-Type']='application/json'
        if seed:
            writer.request('POST','/api/orders',seed,headers)
            response=writer.getresponse()
            if response.status!=200 or json.load(response)!=dict(added=orders,updated=0,skipped=0):
                raise AssertionError('Market seed failed')
        reads=[]
        def upload():
            begin=perf_counter()
            writer.request('POST','/api/orders',payload,headers)
            sent=perf_counter()
            write,body,end=receive(writer,begin)
            write.update(inputBytes=len(payload),sendMs=round((sent-begin)*1000,3),
                         startMs=round((begin-start)*1000,3),endMs=round((end-start)*1000,3))
            return write,json.loads(body)
        with (closing(HTTPConnection(writer.host,writer.port,timeout=30)) as reader,
              ThreadPoolExecutor(1) as pool,sample_memory(child.pid) as memory):
            reader.connect()
            writer.sock.settimeout(60)
            before=thread_counters(child.pid)
            server_start=process_cpu(child.pid)
            start=perf_counter()
            # Start probing before sendall completes. Large requests may
            # spend significant time in the network loop before admission.
            pending=pool.submit(upload)
            while True:
                begin=perf_counter()
                reader.request('GET','/api/pdd',headers=headers)
                stats,body,end=receive(reader,begin)
                plan=json.loads(body) if stats['status']==200 else None
                count=len(plan) if plan is not None else None
                if seed:stats['refresh']=sum(p['refresh'] for p in (plan or {}).values())
                if count not in (existing,orders,None):raise AssertionError('Partial import became visible')
                stats.update(orders=count,startMs=round((begin-start)*1000,3),endMs=round((end-start)*1000,3))
                reads.append(stats)
                if wait([pending],timeout=.01).done:break
            write,body=pending.result()
        server_end=process_cpu(child.pid)
        write['serverMemory']=memory
        report=import_summary(db,version,n,write,body,reads,'http/1.1',thread_usage(before,child.pid),prior,executable,**fixture)
        if server_start is not None and server_end is not None:report['serverCpuMs']=server_end-server_start
        return report

def page_profile(root,runs,encoding='auto'):
    from profile_https import https_server
    if runs<1:raise ValueError('Expected positive sample count')
    pids,startup={},{}
    with https_server(root.resolve(),processes=pids,startup=startup) as (_,command):
        report,usage=measure_streams([*command,'page',str(runs),encoding,'measure'],pids)
    report['startup']=launch_details(startup)
    report['burst'].update(usage)
    stream_timings([report['initial'],*report['samples'],report['changed'],*report['burst']['requests']])
    report['medianMs']=median(r['ms'] for r in report['samples'])
    return report

def profile(root,n,runs,readers=0,http2=False,encoding='auto',*,hold_readers=False,two_sessions=False,varied=False,warm_encoding=None,
            with_sync=False,sync=False,mixed=False,shuffled=False,release=False,weighed_load=0,startup=False,secondary=False):
    if not 1<=n<=100000 or runs<1:raise ValueError('Expected positive order and sample counts')
    if http2 and not readers:readers=4
    if readers:
        samples=[read_burst(root,n,readers,http2,encoding,hold_readers=hold_readers,two_sessions=two_sessions,
                            varied=varied,warm_encoding=warm_encoding,with_sync=with_sync,sync=sync,mixed=mixed,
                            shuffled=shuffled,release=release,weighed_load=weighed_load,startup=startup,secondary=secondary)
                 for _ in range(runs)]
        report=dict(orders=n,readers=readers,sessions=2 if two_sessions or hold_readers else 1,
                    samples=samples,medianMs=median(s['totalMs'] for s in samples))
        if startup:
            report.update(secondary=secondary,medianStartupMs=median(s['startup']['ms'] for s in samples),
                          medianUntilReadMs=median(s['untilReadMs'] for s in samples))
        return report
    samples=[trial(root,n) for _ in range(runs)]
    return dict(orders=n,overlap=sum(s['overlap'] for s in samples),samples=samples,
                medianMs={k:median(s['requests'][k]['ms'] for s in samples) for k in samples[0]['requests']})

if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--root',type=Path,default=ROOT)
    parser.add_argument('--orders',type=int,default=1200)
    parser.add_argument('--runs',type=int,default=5)
    parser.add_argument('--summary',action='store_true',help='Omit raw samples, keep totals, service hotspots and gaps')
    parser.add_argument('--http2',action='store_true',help='Use one verified TLS connection with concurrent HTTP/2 streams')
    parser.add_argument('--secondary',action='store_true',help='Measure --keep-alive, --edits or --startup in a separate account database')
    parser.add_argument('--bulk',action='store_true',help='Use a second workspace upload instead of a price edit with --writers')
    parser.add_argument('--compact',action='store_true',help='Send --import-orders as positional PDD or marketplace rows')
    parser.add_argument('--call-cpu',action='store_true',help='Read the thread CPU clock around each repeated import operation')
    parser.add_argument('--market',action='store_true',help='Import --orders marketplace lines with every fourth line split')
    parser.add_argument('--shared',action='store_true',help='Pair --market purchases on the same tracking number per account')
    parser.add_argument('--update',action='store_true',help='Time a second --market upload changing only shipping statuses')
    parser.add_argument('--release',action='store_true',help='Measure imports, readers or writers without Server-Timing')
    parser.add_argument('--translated',action='store_true',help='Include accepted translations with --import-orders')
    parser.add_argument('--metadata',action='store_true',help='Include shipping status and product IDs with --import-orders')
    parser.add_argument('--payments',action='store_true',help='Preload a matching debit per new PDD order for --import-orders')
    parser.add_argument('--shuffled',action='store_true',help='Permute --import-orders purchases or IDs in --varied state reads')
    parser.add_argument('--existing',type=int,help='Preload this many purchases from the incoming --import-orders batch')
    parser.add_argument('--varied',action='store_true',help='Vary products, payment history and loads with --readers or --startup')
    parser.add_argument('--weighed-load',type=int,help='Assigned purchases in a load with known gross in --varied state reads')
    parser.add_argument('--two-sessions',action='store_true',help='Alternate two independent logins on the same workspace')
    parser.add_argument('--edit-first',action='store_true',help='Change a price in the first workspace before each measured round')
    parser.add_argument('--with-sync',action='store_true',help='Add extension sync and health streams during HTTP/2 reads')
    parser.add_argument('--sync',action='store_true',help='Read the extension plan instead of state with --readers')
    parser.add_argument('--mixed',action='store_true',help='Include split purchases, missing first boxes and refunds with --sync')
    parser.add_argument('--warm-encoding',choices=['identity','gzip','zstd'],
                        help='Request two HTTP/2 state streams with this encoding before timing --readers')
    mode=parser.add_mutually_exclusive_group()
    mode.add_argument('--writers',action='store_true',help='Measure independent edits while one workspace is locked')
    mode.add_argument('--workspaces',action='store_true',help='Alternate page and sync reads for two workspaces on one connection')
    mode.add_argument('--edits',action='store_true',help='Measure successive price edits on one connection')
    mode.add_argument('--readers',type=int,default=0,help='Benchmark simultaneous state reads instead of a blocked write')
    mode.add_argument('--slow-readers',type=int,help='Hold state responses open while updating the database')
    mode.add_argument('--import-orders',action='store_true',help='Measure sync reads during an order import')
    parser.add_argument('--startup',action='store_true',help='Restart before the first state read or an HTTP/2 burst')
    mode.add_argument('--ocr',action='store_true',help='Measure health latency during concurrent OCR downloads')
    mode.add_argument('--keep-alive',action='store_true',help='Repeat state and sync reads on one HTTP/1.1 socket')
    mode.add_argument('--report-items',type=int,help='Recipient purchases in one shared load of --orders items')
    mode.add_argument('--page',action='store_true',help='Revalidate HTML and fetch it on four concurrent HTTP/2 streams')
    mode.add_argument('--browser',action='store_true',help='Exercise a blocked write in Chromium over HTTP/2')
    parser.add_argument('--encoding',choices=['auto','identity','gzip','zstd'],default='auto',help='HTTP/2 content encoding to request')
    args=parser.parse_args()
    if args.startup:
        if (args.writers or args.workspaces or args.edits or args.slow_readers is not None or args.import_orders or
                args.ocr or args.keep_alive or args.report_items is not None or args.page or args.browser or
                args.warm_encoding or (args.readers and not args.http2)):
            parser.error('--startup supports an initial page load or an HTTP/2 burst without warmup')
        if args.http2 and not args.readers:args.readers=4
    if not args.http2 and args.encoding!='auto':parser.error('--encoding requires --http2')
    if args.secondary and not (args.keep_alive or args.edits or args.startup):
        parser.error('--secondary requires --keep-alive, --edits or --startup')
    if args.bulk and not args.writers:parser.error('--bulk requires --writers')
    if args.edit_first and not args.workspaces:parser.error('--edit-first requires --workspaces')
    if args.compact and not args.import_orders:parser.error('--compact requires --import-orders')
    if args.call_cpu and (not args.import_orders or args.release):
        parser.error('--call-cpu requires --import-orders and the profiling server')
    if args.shared and not args.market:parser.error('--shared requires --market')
    if args.update and not args.market:parser.error('--update requires --market')
    if args.release and not (args.import_orders or args.readers or args.writers or args.edits or args.workspaces or args.startup):
        parser.error('--release requires --import-orders, --readers, --writers, --workspaces, --startup or --edits')
    if args.market and (not args.import_orders or args.orders>80000 or args.metadata
                        or args.translated or args.shuffled or args.existing is not None):
        parser.error('--market needs --import-orders with up to 80000 lines and no PDD fixture options')
    if args.translated and not args.import_orders:parser.error('--translated requires --import-orders')
    if args.metadata and not args.import_orders:parser.error('--metadata requires --import-orders')
    if args.payments and (not args.import_orders or args.market):
        parser.error('--payments requires --import-orders with PDD purchases')
    if args.shuffled and not (args.import_orders or args.varied):parser.error('--shuffled requires --import-orders or --varied')
    if args.existing is not None and not (args.import_orders and 0<=args.existing<=args.orders):
        parser.error('--existing needs --import-orders and a count between 0 and --orders')
    if args.varied and not (args.readers or args.startup):parser.error('--varied requires --readers or --startup')
    if args.weighed_load is not None and (not args.varied or args.sync or not 1<=args.weighed_load<=args.orders-args.orders//5):
        parser.error('--weighed-load needs --varied without --sync and a positive number of assigned purchases')
    if args.two_sessions and (args.sync or not 2<=args.readers<=32):
        parser.error('--two-sessions requires --readers 2..32 without --sync')
    if args.sync and (not args.readers or args.with_sync):parser.error('--sync requires --readers without --with-sync')
    if args.mixed and args.varied:parser.error('Choose either --mixed or --varied with --sync')
    if args.mixed and not args.sync:parser.error('--mixed requires --sync')
    if args.with_sync and not (args.http2 and 1<=args.readers<=31):parser.error('--with-sync requires --http2 --readers 1..31')
    if args.warm_encoding and not (args.http2 and args.readers):parser.error('--warm-encoding requires --http2 --readers')
    if args.runs<1 or not 1<=args.orders<=100000:parser.error('Invalid order or run count')
    if args.report_items is not None and not 1<=args.report_items<=args.orders:parser.error('Invalid report size')
    if args.http2 and (args.ocr or args.keep_alive or args.report_items):
        parser.error('--http2 supports concurrent reads and writes, --slow-readers, --import-orders, --browser or --page')
    if args.workspaces:
        if args.orders<2:parser.error('--workspaces requires at least two orders')
        report=workspace_profile(args.root,args.orders,args.runs,args.http2,args.encoding,args.release,args.edit_first)
    elif args.edits:
        report=edit_profile(args.root,args.orders,args.runs,args.http2,args.encoding,args.secondary,args.release)
    elif args.writers:
        samples=[writer_trial(args.root,args.orders,args.http2,args.encoding,args.release,args.bulk) for _ in range(args.runs)]
        report=dict(orders=args.orders,samples=samples,overlap=sum(s['overlap'] for s in samples),
                    medianMs={k:median(s['requests'][k]['ms'] for s in samples) for k in samples[0]['requests']})
    elif args.browser:
        if not args.http2 or args.encoding!='auto':parser.error('--browser needs --http2 and browser-selected encoding')
        from profile_https import browser_trial
        samples=[browser_trial(args.root,args.orders) for _ in range(args.runs)]
        for sample in samples:
            for request in [sample['document'],sample['initial'],*sample['requests'].values()]:
                request.update(attribution(request.pop('metrics')))
            sample['workerActivity']=worker_activity(sample['requests'].values())
        report=dict(orders=args.orders,samples=samples,
                    medianStartupMs={k:median(s['startup'][k] for s in samples) for k in samples[0]['startup']},
                    medianJsonMs={k:median((s['initial'] if k=='initial' else s['requests'][k])['body']['parsedMs']
                                          for s in samples) for k in ('initial',*samples[0]['requests'])},
                    medianMs={k:median(s['requests'][k]['ms'] for s in samples) for k in samples[0]['requests']})
    elif args.page:
        if not args.http2:parser.error('--page requires --http2')
        report=page_profile(args.root,args.runs,args.encoding)
    elif args.slow_readers is not None:
        samples=[slow_readers(args.root,args.orders,args.slow_readers,args.http2,args.encoding) for _ in range(args.runs)]
        report=dict(orders=args.orders,readers=args.slow_readers,samples=samples,
                    medianHeadersMs=median(s['headersMs'] for s in samples))
    elif args.keep_alive:
        report=keepalive_profile(args.root,args.orders,args.runs,args.secondary)
    elif args.report_items:
        report=report_profile(args.root,args.orders,args.report_items,args.runs)
    elif args.ocr:
        report=ocr_profile(args.root,args.runs)
    elif args.startup and not args.http2:
        report=startup_profile(args.root,args.orders,args.runs,varied=args.varied,shuffled=args.shuffled,
                               weighed_load=args.weighed_load or 0,release=args.release,secondary=args.secondary)
    elif args.import_orders:
        fixture=dict(compact=args.compact,translated=args.translated,metadata=args.metadata,shuffled=args.shuffled,call_cpu=args.call_cpu,
                     existing=args.existing or 0,market=args.market,shared=args.shared,release=args.release,update=args.update,
                     payments=args.payments)
        samples=[import_https(args.root,args.orders,args.encoding,**fixture) if args.http2
                 else during_import(args.root,args.orders,**fixture)
                 for _ in range(args.runs)]
        report=dict(orders=samples[0]['orders'],samples=samples,runs=len(samples),
                    overlap=sum(s['overlap'] for s in samples),
                    medianWriterMs=median(s['writer']['ms'] for s in samples),
                    medianMaxReadMs=median(max(r['ms'] for r in s['reads']) for s in samples),
                    medianMaxSessionMs=None if args.release else median(s['maxSessionMs'] for s in samples))
        if all('serverCpuMs' in s for s in samples):report['medianServerCpuMs']=median(s['serverCpuMs'] for s in samples)
        if all('proxyCpuMs' in s for s in samples):report['medianProxyCpuMs']=median(s['proxyCpuMs'] for s in samples)
        memory=[s['writer']['serverMemory'] for s in samples]
        if all(memory):report['medianSampledPeakBytes']=median(m['sampledPeakBytes'] for m in memory)
        if args.market:report['lines']=args.orders
        if args.payments:report['priced']=samples[0]['priced']
        if args.call_cpu:report['callCpu']=True
    else:
        report=profile(args.root,args.orders,args.runs,args.readers,args.http2,args.encoding,
                       varied=args.varied,warm_encoding=args.warm_encoding,with_sync=args.with_sync,sync=args.sync,
                       mixed=args.mixed,shuffled=args.shuffled,release=args.release,two_sessions=args.two_sessions,
                       weighed_load=args.weighed_load or 0,startup=args.startup,secondary=args.secondary)
    summary=service_summary(report['samples'])
    if args.startup:
        costs=startup_summary(report['samples'])
        if costs:report['startupCosts']=costs
    transfer=transfer_summary([report] if args.page else report['samples'])
    if args.summary:
        report={k:v for k,v in report.items() if k not in ('samples','warmup')}
    if summary:report={'service':summary,**report}
    if transfer:report={'transfer':transfer,**report}
    print(json.dumps(report,indent=2))
