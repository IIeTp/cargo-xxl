"""Check the production server and the separate server-timing build over HTTP/2."""
import hashlib,json,subprocess,sys
from profile_concurrency import profile,writer_trial,edit_profile,service_summary
from profile_https import https_server,locked_write,profile_strings
from profile_store import ROOT,populate

def check_transfers(replies):
    total=sum(r['encodedBytes'] for r in replies)
    for r in replies:
        t=r['transfer']
        assert 0<=r['firstByteMs']<=t['readStartMs']<=r['ms']
        assert t['bytes']==r['encodedBytes'] and 0<=t['peerBytes']<=total-t['bytes']
        if t['bytes']:
            assert 0<t['maxChunkBytes']<=t['bytes']<=t['chunks']*t['maxChunkBytes']
            assert t['readStartMs']<=t['firstChunkMs']<=t['lastChunkMs']<=r['ms']
        else:
            assert not t['chunks'] and not {'firstChunkMs','lastChunkMs'} & t.keys()
        assert ('largestGap' in t)==(t['chunks']>1)
        if t['chunks']>1:
            gap=t['largestGap']
            assert t['firstChunkMs']<=gap['startMs']<=gap['endMs']<=t['lastChunkMs']
            assert 0<=gap['peerBytes']<=t['peerBytes']
            if gap['peerBytes']:
                assert gap['lastPeerStream'] in {peer['stream'] for peer in replies if peer!=r}
            else:assert 'lastPeerStream' not in gap

with https_server(ROOT,'cargo') as (db,command):
    populate(db,4,'empty')
    print(locked_write(db,command))
    assert db.execute('SELECT cost FROM orders WHERE id=?',('000000000',)).fetchone()==(1042,)

for release in (False,True):
    pair=writer_trial(ROOT,120,http2=True,release=release)
    assert pair['protocol']=='h2' and pair['overlap'] and pair['committed']==2
    if 'writer' in pair['threadUsage']:assert 0<pair['writerWaitObservedMs']<pair['holdMs']
    first,rival,other=(pair['requests'][key] for key in ('write','rival','other'))
    assert first['stream']<rival['stream']<other['stream']
    assert [first['status'],rival['status'],other['status']]==[200,409,200]
    assert not any('000000000' in s for s in profile_strings(pair))
    if release:
        assert all(not r['details'] for r in pair['requests'].values())
        continue
    assert pair['workerActivity']['writeWriteMs']>0 and not pair['workerActivity']['readWriteMs']
    assert first['worker']==rival['worker']=='writer' and other['worker']=='writer2'
    conflict=rival['details']['queue']['backlog']
    assert conflict['reason']=='workspace' and conflict['waitedForStream']==first['stream']
    wait,=service_summary([pair])['waits']
    assert wait['stream']==rival['stream'] and wait['blocker']['stream']==first['stream']
    assert wait['blocker']['hotspot']['name']=='begin_update' and wait['blocker']['worker']=='writer'
    assert 0<wait['overlapMs']<=wait['queueMs']
    assert other['details']['queue']['backlog']['activeStreams']['writer']==first['stream']
    assert other['details']['queue']['work']['endMs']<first['details']['queue']['work']['endMs']
print('PASS two independent workspace commits and an ordered conflict on one TLS connection')

bulk=writer_trial(ROOT,5000,http2=True,bulk=True)
upload=bulk['requests']['other']
assert bulk['workerActivity']['writeWriteMs']>0 and bulk['imported']==5000
assert upload['inputBytes']>1024**2 and upload['worker']=='writer2'
assert upload['details']['insert_group']['calls']==625
assert upload['details']['parse_input']['jsonAllocations']['pool']['usedBytes']>0
print('PASS independent upload overlaps a small locked edit on one HTTP/2 connection')

from profile_concurrency import workspace_profile
for release in (False,True):
    accounts=workspace_profile(ROOT,500,3,http2=True,encoding='zstd',release=release)
    assert accounts['protocol']=='h2' and accounts['orders']==[500,499]
    assert accounts['runs']==3
    if not release:assert accounts['reused']==dict.fromkeys(accounts['medianMs'],3)
    samples=[r for s in accounts['samples'] for r in s.values()]
    streams=[r['stream'] for r in samples]
    assert len(set(streams))==12 and streams==sorted(streams)
    assert not any('000000000' in s or 'cargo_session=' in s for s in profile_strings(accounts))
    for sample in samples:
        assert sample['encoding']=='zstd' and sample['status']==200
        if release:assert not sample['details']
        else:assert {'select_session','reuse_zstd'}<=sample['details'].keys()
print('PASS two isolated workspaces alternate compressed replies on one TLS connection')

for release in (False,True):
    edits=workspace_profile(ROOT,500,3,http2=True,encoding='zstd',release=release,edit_first=True)
    assert edits['editFirst'] and edits['protocol']=='h2'
    assert set(edits['medianMs'])=={'firstEdit','firstState','firstPdd','secondState','secondPdd'}
    streams=[r['stream'] for s in edits['samples'] for r in s.values()]
    assert streams==sorted(set(streams)) and len(streams)==15
    for sample in edits['samples']:
        assert all(r['status']==200 for r in sample.values())
        assert sample['firstEdit']['stream']<sample['firstState']['stream']
        assert sample['secondState']['encoding']=='zstd'
        if release:assert all(not r['details'] for r in sample.values())
        else:
            assert 'read_state' in sample['firstState']['phases']
            assert {'reuse_zstd','check_account','select_session'}<=sample['secondState']['phases'].keys()
            assert {'reuse_zstd','select_session'}<=sample['secondPdd']['phases'].keys()
print('PASS workspace price edits and independent snapshots on a single HTTP/2 connection')

for release in (False,True):
    edits=edit_profile(ROOT,5,8,http2=True,secondary=True,release=release)
    assert edits['protocol']=='h2' and edits['versions']==9 and len(edits['samples'])==8
    sequence=[edits['warmup'],*edits['samples']]
    assert all(a['stream']<b['stream'] for a,b in zip(sequence,sequence[1:]))
    assert all(r['status']==200 for r in sequence)
    if release:assert all(not r['phases'] for r in sequence)
    else:
        assert 'open_workspace' in edits['warmup']['phases']
        assert all('check_workspace' in r['phases'] and 'open_workspace' not in r['phases'] for r in edits['samples'])
print('PASS repeated price edits on one verified TLS connection')

report=profile(ROOT,1200,1,readers=4,http2=True,encoding='gzip',hold_readers=True)
sample,=report['samples']
assert sample['protocol']=='h2'
assert sample['holdMs']>0
activity=sample['workerActivity']
assert activity['maxWorkers']==2 and activity['busyMs']>=activity['concurrentMs']>0
assert not activity['readWriteMs']
assert report['medianMs']==sample['totalMs']
streams=sample['requests']
assert len({r['stream'] for r in streams})==4
assert {r['worker'] for r in streams}=={'reader1','reader2'}
assert all(r['status']==200 and 'session_account' in r['phases'] for r in streams)
assert {r['worker'] for r in streams if 'read_rows' in r['details']}=={'reader1','reader2'}
assert sum('reuse_state' in r['phases'] for r in streams)==2
by_job={r['details']['queue']['backlog']['requestId']:r['stream'] for r in streams}
assert len(by_job)==len(streams)
for r in streams:
    backlog=r['details']['queue']['backlog']
    active=[v for v in backlog['active'].values() if v is not None]
    assert len(active)==backlog['running']
    assert all(v in by_job and by_job[v]!=r['stream'] for v in active)
    assert backlog['activeStreams']=={worker:by_job[job] for worker,job in backlog['active'].items() if job in by_job}
    if 'waitedFor' in backlog:assert backlog['waitedForStream']==by_job[backlog['waitedFor']]
    work=r['details']['queue']['work']
    assert work['endMs']-work['startMs']>=r['phases']['session_account']-.001
    for other in streams:
        if other['worker']==r['worker'] and other!=r:
            peer=other['details']['queue']['work']
            assert work['endMs']<=peer['startMs'] or peer['endMs']<=work['startMs']
    assert backlog['lane']=='read' and 0<=backlog['running']<=2
    assert backlog['running']+backlog['waiting']<=backlog['inFlight']
    if 'reuse_state' in r['phases']:
        assert r['details']['reuse_state']['caller']=='route' and 'read_state' not in r['details']
    else:
        assert r['details']['read_rows']['caller']=='snapshot'
assert all(0<=r['startMs']<=r['endMs']<=sample['totalMs'] for r in streams)
assert all(r['firstByteMs']<=r['ms'] and r['bytes']>10000 for r in streams)
assert all(r['encoding']=='gzip' and 0<r['encodedBytes']<r['bytes'] and r['decodeMs']>=0 for r in streams)
check_transfers(streams)
print('PASS HTTP/2 stream timing, request attribution and identical compressed snapshots')

# The client and Caddy keep their TLS session while the backend restarts.
# Only the new process may supply the measurements of the first page.
def check_restart(release):
    restart=profile(ROOT,1200,1,readers=4,http2=True,encoding='zstd',startup=True,
                    varied=True,shuffled=True,weighed_load=31,with_sync=True,two_sessions=True,release=release)
    sample,=restart['samples']
    first=sample['startup']
    assert 0<first['ms']<=restart['medianStartupMs']<restart['medianUntilReadMs']==sample['untilReadMs']
    assert first['worker']=='startup' and sample['protocol']=='h2'
    assert sample['delivery']==dict(assigned=960,weighedLoad=31,estimated=31,charge=403)
    assert {r['clientSession'] for r in sample['requests']}=={1,2}
    streams=[*sample['requests'],*sample['probes'].values()]
    assert sample['loginStreams']==[1,3] and all(s['stream']>3 and s['status']==200 for s in streams)
    assert len({s['stream'] for s in streams})==6
    check_transfers(streams)
    if release:
        assert not first['details'] and all(not r['details'] for r in streams)
    else:
        assert first['details']['prime_reader']['worker']=='startup'
        if 'boundary' in first:
            assert abs(sum(first['boundary'].values())+first['details']['main']['ms']-first['ms'])<.001
        assert first['details']['cache_state']['snapshot']['bytes']==sample['requests'][0]['bytes']
        assert all('select_session' in r['phases'] for r in sample['requests'])
        counters=[r['details']['select_session']['sqlite'] for r in sample['requests']]
        assert counters[0]['vmSteps']>0 and counters==[counters[0]]*4
        assert sample['probes']['pdd']['details']['select_sync_json']['sqlite']['fullScanSteps']>=1199
        assert first['details']['restore_routes']['worker']=='startup'
        assert first['details']['select_routes']['rows']==first['details']['tag_routes']['rows']==2
        assert all('read_state' not in r['phases'] for r in sample['requests'])
        assert sum('reuse_state' in r['phases'] for r in sample['requests'])==1
        assert sum('reuse_zstd' in r['phases'] for r in sample['requests'])==3
        assert len({r['worker'] for r in sample['requests']})==1
    assert all('cargo_session=' not in value for value in profile_strings(sample))
for release in (False,True):check_restart(release)
print('PASS multiplexed reads on one established TLS session after restarting the backend')

def check_secondary_restart():
    report=profile(ROOT,1200,1,readers=4,http2=True,encoding='zstd',startup=True,secondary=True,
                   varied=True,shuffled=True,weighed_load=31,with_sync=True,two_sessions=True)
    sample,=report['samples']
    assert report['secondary'] and sample['loginStreams']==[3,5]
    assert sample['delivery']==dict(assigned=960,weighedLoad=31,estimated=31,charge=403)
    assert sample['probes']['pdd']['orders']==1200
    phase,=sample['startup']['secondary']
    assert phase['ordinal']==1 and 'backfill_missing' in phase['details']
    assert 'backfill_localization' in sample['startup']['details']
    assert {r['clientSession'] for r in sample['requests']}=={1,2}
    assert all(r['stream']>5 and 'select_session' in r['phases'] for r in sample['requests'])
    assert sum('read_state' in r['phases'] for r in sample['requests'])==1
    assert sum('reuse_zstd' in r['phases'] for r in sample['requests'])==3
    assert all('cargo_session=' not in value for value in profile_strings(sample))
check_secondary_restart()
print('PASS two sessions restart on a separate workspace through the same HTTP/2 connection')

program=ROOT/'tests/profile_concurrency.py'
for extra in [[],['--readers','1'],['--readers','2','--sync']]:
    result=subprocess.run([sys.executable,program,'--two-sessions',*extra],capture_output=True,timeout=10)
    assert result.returncode==2 and b'--two-sessions' in result.stderr
two=json.loads(subprocess.check_output([sys.executable,program,'--readers','6','--orders','1200','--runs','1',
                                       '--http2','--two-sessions','--with-sync','--warm-encoding','zstd'],timeout=60))
pair,=two['samples']
assert two['sessions']==2 and pair['protocol']=='h2' and 'holdMs' not in pair
assert [r['clientSession'] for r in pair['requests']]==[1,2]*3
assert [r['clientSession'] for r in pair['warmup']]==[1,2]
assert sum('read_state' in r['phases'] for r in pair['warmup'])==1
assert all('reuse_zstd' in r['phases'] and 'read_state' not in r['phases'] for r in pair['requests'])
assert all('session_account' in r['phases'] for r in pair['requests'])
assert pair['probes']['pdd']['orders']==1200
assert len({r['bytes'] for r in pair['requests']})==1
assert not any('cargo_session=' in s or '000000000' in s for s in profile_strings(two))
print('PASS two logins share an HTTP/2 connection without exposing session data')

# Normal profiles start after login and do not hold any SQLite locks.
burst=profile(ROOT,1200,1,readers=4,http2=True,encoding='auto',varied=True)['samples'][0]
assert 'holdMs' not in burst
assert len(burst['requests'])==4 and all(r['status']==200 for r in burst['requests'])
assert len({r['stream'] for r in burst['requests']})==4
assert burst['varied'] and all(r['bytes']>2*streams[0]['bytes'] for r in burst['requests'])
assert all('Широкая' not in s and 'YT000' not in s for s in profile_strings(burst))
if burst['requests'][0]['encoding']=='zstd':
    assert sum('reuse_zstd' in r['details'] for r in burst['requests'])>=2
    for r in burst['requests']:
        if 'compress_zstd' in r['details']:
            assert r['details']['cache_zstd']['snapshot']['bytes']==r['encodedBytes']
        else:assert 'reuse_zstd' in r['phases'] and 'read_state' not in r['phases']
if sys.platform=='linux':
    assert burst['proxyCpuMs']>=0 and burst['serverMemory']['samples']>=2
    assert burst['threadUsage']['writer']['cpuMs']==0
    assert sum(burst['threadUsage'][name]['cpuMs'] for name in ('reader1','reader2'))>0

# A sync from the extension can arrive while tabs are still loading.
mixed=json.loads(subprocess.check_output([sys.executable,ROOT/'tests/profile_concurrency.py','--http2',
    '--readers','4','--with-sync','--varied','--shuffled','--orders','1200','--runs','1'],timeout=70))
sample,=mixed['samples']
assert burst['sequence']=='ascending' and burst['idDescents']==0
assert sample['sequence']=='shuffled' and 400<sample['idDescents']<1000
assert sample['requests'][0]['bytes']==burst['requests'][0]['bytes']
states=sample['requests']
sync=sample['probes']['pdd']
health=sample['probes']['health']
all_streams=[*states,sync,health]
service=mixed['service']
assert sum(w['requests'] for w in service['workers'].values())==5
assert set(service['workers'])=={r['worker'] for r in [*states,sync]}
for site in service['hotspots']:
    ref=site['example']
    source,=[r for r in all_streams if r['stream']==ref['stream']]
    assert site['worker']==source['worker'] and ref['sample']==0
    assert ref['requestId']==source['details']['queue']['backlog']['requestId']
    assert site['selfMs']>=site['maxSelfMs']==source['details'][site['name']]['selfMs']
assert len(states)==4 and len({r['stream'] for r in all_streams})==6
assert all(r['stream']>max(s['stream'] for s in states) and r['status']==200 for r in (sync,health))
assert sync['orders']==1200 and sync['worker'] in ('reader1','reader2')
assert sync['details']['queue']['backlog']['lane']=='read' and 'read_pdd' in sync['phases']
assert health['worker']=='network' and 'queue' not in health['phases']
assert sample['totalMs']==mixed['medianMs']==max(r['endMs'] for r in all_streams)
assert sample['stateMs']==max(r['endMs'] for r in states)
assert all('session_account' in r['phases'] for r in states)
assert all('Широкая' not in s and 'YT000' not in s for s in profile_strings(sample))
print('PASS HTTP/2 state burst with concurrent extension sync and health probes')

for flags,protocol in [([], 'http/1.1'),(['--http2','--with-sync','--warm-encoding','gzip'],'h2')]:
    release=json.loads(subprocess.check_output([sys.executable,ROOT/'tests/profile_concurrency.py',*flags,
        '--release','--readers','4','--varied','--shuffled','--orders','1200','--runs','1'],timeout=70))
    plain,=release['samples']
    assert plain['protocol']==protocol and plain['executable']=='cargo'
    assert 'workerActivity' not in plain and plain['idDescents']==sample['idDescents']
    assert len(plain['requests'])==4 and all(r['bytes']==states[0]['bytes'] for r in plain['requests'])
    replies=[*plain['requests'],*plain.get('probes',{}).values(),*plain.get('warmup',[])]
    assert all(r['status']==200 and not r['details'] and not r['phases'] and r['worker'] is None for r in replies)
    if protocol=='h2':
        assert len(plain['warmup'])==2 and plain['probes']['pdd']['orders']==1200
        assert len({r['stream'] for r in replies})==len(replies)
        active=[*plain['requests'],*plain['probes'].values()]
        check_transfers(active)
        check_transfers(plain['warmup'])
        summary=release['transfer']
        assert summary['streams']==len(active)
        assert summary['bytes']==sum(r['encodedBytes'] for r in active)
        assert summary['interleavedStreams']==sum(bool(r['transfer']['peerBytes']) for r in active)
        assert summary['maxRead']['stream'] in {r['stream'] for r in active}
    else:assert 'transfer' not in release
    if sys.platform=='linux':
        assert plain['serverCpuMs']>=0
        assert sum(plain['threadUsage'][name]['cpuMs'] for name in ('reader1','reader2'))>0
print('PASS release reads, warmup and probes without diagnostic headers')

sync_samples=[]
for flags in ([],['--http2','--encoding','zstd']):
    report=json.loads(subprocess.check_output([sys.executable,ROOT/'tests/profile_concurrency.py',*flags,
        '--readers','4','--sync','--mixed','--orders','1200','--runs','1'],timeout=70))
    sample,=report['samples']
    summaries=sample['sync']
    assert (summaries['items'],summaries['refresh'],summaries['refunded'],summaries['aliases'])==(1320,720,240,120)
    assert sample['protocol']==('h2' if flags else 'http/1.1')
    assert report['medianMs']==sample['totalMs']==max(r['endMs'] for r in sample['requests'])
    assert len(sample['requests'])==4 and all('session_account' in r['phases'] for r in sample['requests'])
    cold,=[r for r in sample['requests'] if 'read_pdd' in r['phases']]
    assert cold['details']['read_pdd']['pages']['hits']>0
    for step in ('prepare_sync_json','prepare_pdd'):
        assert cold['details'][step]['caller']=='read_pdd' and 'sqlite' not in cold['details'][step]
    assert cold['details']['select_pdd']['sqlite']['vmSteps']>1200
    assert cold['details']['select_pdd']['sqlite']['fullScanSteps']>=1199
    assert cold['details']['select_sync_json']['sqlite']['fullScanSteps']==0
    assert 'sqlite' not in cold['details']['build_pdd']
    if sys.platform=='linux':
        loop=cold['details']['build_pdd']['cursor']
        root=cold['details']['read_pdd']
        assert loop['selection']=='select_pdd' and 0<loop['cpuMs']<=root['cpuMs']
        assert root['startMs']<=loop['startMs'] and loop['startMs']+loop['ms']<=root['startMs']+root['ms']+.001
        assert root['selfCpuMs']>=0
        assert any(p['name']=='cursor_pdd' for p in service_summary([sample])['cpuHotspots'])
    assert all('tb-' not in s and 'dw-' not in s for s in profile_strings(sample))
    if flags:
        assert len({r['stream'] for r in sample['requests']})==4
        assert all(r['encoding']=='zstd' for r in sample['requests'])
    sync_samples.append(summaries)
assert sync_samples[0]==sync_samples[1] and len(sync_samples[0]['sha256'])==64
print('PASS concurrent extension sync, aliases and refunds across HTTP versions')

assert subprocess.run([sys.executable,ROOT/'tests/profile_concurrency.py','--readers','4','--sync','--varied',
                       '--mixed'],capture_output=True,timeout=10).returncode==2
varied_sync=[]
for flags in ([],['--http2','--encoding','zstd']):
    report=json.loads(subprocess.check_output([sys.executable,ROOT/'tests/profile_concurrency.py',*flags,
        '--readers','4','--sync','--varied','--shuffled','--orders','1200','--runs','1'],timeout=70))
    sample,=report['samples']
    plan=sample['sync']
    assert sample['varied'] and sample['sequence']=='shuffled' and 500<sample['idDescents']<900
    assert (plan['items'],plan['refresh'],plan['refunded'],plan['aliases'])==(1200,800,0,0)
    assert sum('select_sync_json' in r['phases'] for r in sample['requests'])==1
    varied_sync.append((sample['idDescents'],plan))
assert varied_sync[0]==varied_sync[1]
print('PASS shuffled tracking and shipping history for sync over HTTP/1.1 and HTTP/2')

for option in ([],['--http2','--two-sessions','--with-sync']):
    weighed=json.loads(subprocess.check_output([sys.executable,ROOT/'tests/profile_concurrency.py',
        '--readers','4','--varied','--shuffled','--orders','1200','--weighed-load','61','--runs','1',*option],
        timeout=70))['samples'][0]
    assert weighed['delivery']==dict(assigned=960,weighedLoad=61,estimated=61,charge=793)
    owner=next(q['details'] for q in weighed['requests'] if 'read_state' in q['details'])
    assert owner['select_weights']['rows']==owner['build_weights']['rows']==61
for option in (['--varied','--weighed-load','961'],['--weighed-load','61'],['--varied','--sync','--weighed-load','10']):
    assert subprocess.run([sys.executable,ROOT/'tests/profile_concurrency.py','--readers','4','--orders','1200',
                           *option],capture_output=True).returncode==2
print('PASS partial delivery in concurrent state profiles over HTTP/1.1 and HTTP/2')

# Prime the same authenticated connection with a different representation.
warm=json.loads(subprocess.check_output([sys.executable,ROOT/'tests/profile_concurrency.py','--http2',
    '--readers','4','--warm-encoding','gzip','--encoding','identity','--varied','--orders','1200',
    '--runs','1'],timeout=70))['samples'][0]
initial=warm['warmup']
assert len(initial)==2 and len(warm['requests'])==4
assert all(r['encoding']=='gzip' and r['status']==200 and 'session_account' in r['phases'] for r in initial)
assert max(r['stream'] for r in initial)<min(r['stream'] for r in warm['requests'])
assert all(r['encoding']=='identity' and r['bytes']==initial[0]['bytes'] for r in warm['requests'])
assert warm['totalMs']==max(r['endMs'] for r in warm['requests'])
assert sum('reuse_state' in r['details'] for r in warm['requests'])>=3
print('PASS HTTP/2 separate warmup streams and identical state across encodings')

# After a same-session warmup the other reader may still have a cold cache.
# A repeat with both workers idle should keep using the warm connection.
from profile_concurrency import read_burst
hot=read_burst(ROOT,4000,4,True,'identity',varied=True,warm_encoding='identity')
assert len(hot['warmup'])==2
assert sum('read_state' in r['phases'] for r in hot['warmup'])==1
assert all('session_account' in r['phases'] and 'reuse_state' in r['phases'] for r in hot['requests'])
assert len({r['worker'] for r in [*hot['warmup'],*hot['requests']]})==1
print('PASS HTTP/2 repeated state streams reuse a single warm reader')

report=json.loads(subprocess.check_output([sys.executable,ROOT/'tests/profile_concurrency.py','--http2',
                                           '--import-orders','--orders','5000','--runs','1'],timeout=70))
sample,=report['samples']
writer,reads=sample['writer'],sample['reads']
assert report['service']['workers']['writer']['requests']==1
group,=[site for site in report['service']['hotspots'] if site['name']=='insert_group']
assert group['inclusive']['pages']==writer['details']['insert_group']['pages']
work=writer['details']['queue']['work']
assert report['service']['workers']['writer']['serviceMs']==round(work['endMs']-work['startMs'],4)
assert sample['protocol']=='h2' and sample['versions']==1 and sample['orders']==sample['added']==5000
assert writer['worker']=='writer' and writer['status']==200
assert writer['details']['queue']['backlog']['requestBytes']==writer['inputBytes']>1024*1024
assert writer['details']['insert_group']['calls']==625 and 0<writer['sendMs']<=writer['ms']
assert writer['chunks']>1 and 0<writer['maxQueuedBytes']<writer['inputBytes']
assert 0<=writer['drainMs']<=writer['sendMs']
assert len({r['stream'] for r in [writer,*reads]})==len(reads)+1
assert sample['overlap'] and any(r['endMs']<writer['endMs'] and r['orders']==0 for r in reads)
assert all(r['stream']>writer['stream'] and r['worker'] in ('reader1','reader2') for r in reads)
assert all(r['status']==200 and r['orders'] in (0,5000) for r in reads)
assert any('select_sync_json' in r['phases'] for r in reads)
assert report['medianMaxSessionMs']==max(r['phases']['session_account'] for r in reads)
assert report['medianWriterMs']==writer['ms'] and report['medianMaxReadMs']==max(r['ms'] for r in reads)
assert report['runs']==report['overlap']==1
if sys.platform=='linux':
    assert sample['threadUsage']['writer']['cpuMs']>0 and writer['serverMemory']['samples']>=2
    assert sample['proxyCpuMs']>=0
assert '260311-' not in json.dumps(sample)
print('PASS HTTP/2 import, concurrent sync streams, complete snapshots and a single commit')
packed=json.loads(subprocess.check_output([sys.executable,ROOT/'tests/profile_concurrency.py','--http2',
    '--import-orders','--compact','--translated','--metadata','--shuffled','--orders','5000','--runs','1'],timeout=70))['samples'][0]
assert packed['sequence']=='shuffled' and sample['sequence']=='ascending'
assert packed['localization']==dict(stored=5000,titles=5000,variants=5000)
assert sample['localization']==dict(stored=0,titles=0,variants=0)
assert packed['writer']['details']['insert_group']['pages']['hits']>0
assert packed['writer']['details']['insert_details']['pages']['hits']>0
assert packed['protocol']=='h2' and packed['rowFormat']=='pdd-v1' and sample['rowFormat']=='objects'
assert packed['translations']==packed['writer']['details']['mark_translation']['calls']==5000
assert packed['detailsSaved']==5000 and packed['writer']['details']['insert_details']['calls']==625
assert packed['writer']['inputBytes']<writer['inputBytes'] and packed['versions']==1 and packed['added']==5000
assert 5000<packed['writer']['details']['parse_input']['jsonAllocations']['calls']<writer['details']['parse_input']['jsonAllocations']['calls']
for sample in (packed['writer'],writer):
    usage=sample['details']['parse_input']['jsonAllocations']
    assert usage['pool']['calls']>0 and usage['pool']['usedBytes']<=usage['pool']['capacityBytes']
assert all('jsonAllocations' not in r['details']['session_account'] for r in packed['reads'])
assert packed['overlap'] and all(r['status']==200 and r['orders'] in (0,5000) for r in packed['reads'])
partial=json.loads(subprocess.check_output([sys.executable,ROOT/'tests/profile_concurrency.py','--http2',
    '--import-orders','--compact','--metadata','--shuffled','--orders','5000','--existing','1250',
    '--runs','1'],timeout=70))['samples'][0]
assert partial['protocol']=='h2' and partial['versions']==1
assert partial['preserved']==partial['skipped']==1250 and partial['added']==partial['detailsSaved']==3750
assert partial['writer']['details']['inserted_ids']['calls']==625
assert all(r['orders'] in (1250,5000) and r['status']==200 for r in partial['reads'])
assert all('260311-' not in s for s in profile_strings(partial))
print('PASS HTTP/2 shuffled import with overlapping IDs and complete sync responses')
paid=json.loads(subprocess.check_output([sys.executable,ROOT/'tests/profile_concurrency.py','--http2',
    '--import-orders','--payments','--compact','--shuffled','--orders','1600','--runs','1'],timeout=70))
upload,=paid['samples']
assert paid['priced']==upload['priced']==upload['added']==1600 and upload['versions']==1
assert upload['overlap'] and upload['protocol']=='h2'
assert all(r['orders'] in (0,1600) and r['status']==200 for r in upload['reads'])
assert len({r['stream'] for r in [upload['writer'],*upload['reads']]})==len(upload['reads'])+1
assert upload['writer']['details']['match_payments']['pages']['hits']>0
assert all('260311-' not in s for s in profile_strings(paid))
print('PASS concurrent HTTP/2 sync on a shuffled upload with waiting debits')
sites={p['name']:p for p in paid['service']['scripts']}
for name in ('match_candidates','match_debits','match_ranks','match_exact','link_payments','price_orders'):
    s=sites[name]
    assert s['file']=='src/reconcile.sql' and s['caller']=='match_payments'
    assert s['inclusive']['sqlite']==upload['writer']['details'][name]['sqlite']
    assert s['example']['stream']==upload['writer']['stream']
    assert s['longestStatement']==upload['writer']['details'][name]['longestStatement']
    assert s['longestExample']['stream']==upload['writer']['stream']
markets=json.loads(subprocess.check_output([sys.executable,ROOT/'tests/profile_concurrency.py','--http2',
    '--import-orders','--market','--shared','--orders','1600','--runs','1'],timeout=70))
sample,=markets['samples']
assert markets['lines']==sample['lines']==1600 and markets['orders']==sample['orders']==2000
assert sample['shared'] and sample['tracks']==1202
assert sample['added']==sample['detailsSaved']==2000 and sample['versions']==1
assert sample['writer']['details']['expand']['calls']==1600
assert sample['protocol']=='h2' and sample['overlap']
assert all(r['stream']>sample['writer']['stream'] and r['status']==200 and r['orders'] in (0,2000)
           for r in sample['reads'])
assert all('TRACK000' not in s and 'tb-' not in s for s in profile_strings(sample))
print('PASS HTTP/2 multi-market import with split parcels and atomic sync snapshots')
compact_market=json.loads(subprocess.check_output([sys.executable,ROOT/'tests/profile_concurrency.py','--http2',
    '--import-orders','--market','--shared','--compact','--call-cpu','--orders','1600','--runs','1'],timeout=70))['samples'][0]
assert compact_market['rowFormat']=='market-v1' and compact_market['protocol']=='h2'
assert compact_market['writer']['inputBytes']<sample['writer']['inputBytes']
assert compact_market['added']==compact_market['detailsSaved']==2000 and compact_market['tracks']==1202
for upload in (sample,compact_market):
    phases=upload['writer']['details']
    assert phases['insert_group']['calls']==phases['insert_details']['calls']==62
    assert phases['insert_order']['calls']==16
    assert phases['insert_market_line']['calls']==phases['insert_allocation']['calls']==63
assert compact_market['overlap'] and all(r['orders'] in (0,2000) for r in compact_market['reads'])
if sys.platform=='linux':
    phases=compact_market['writer']['details']
    assert phases['insert_group']['cpuMs']>0 and phases['market_link']['selfCpuMs']>=0
    assert phases['insert_market_line']['selfCpuMs']>0 and phases['insert_allocation']['selfCpuMs']>0
    covered=service_summary([compact_market])
    assert any(p['name']=='insert_group' for p in covered['cpuHotspots'])
    assert all(not gap['unmeasured'] for gap in covered['cpuGaps'] if gap['worker']=='writer')
print('PASS HTTP/2 compact multi-market split purchases with overlapping reads')
for flags,protocol in [([], 'http/1.1'),(['--http2'],'h2')]:
    updated=json.loads(subprocess.check_output([sys.executable,ROOT/'tests/profile_concurrency.py',*flags,
        '--import-orders','--market','--shared','--compact','--update','--orders','1600','--runs','1'],timeout=70))
    sample,=updated['samples']
    assert sample['protocol']==protocol and sample['versions']==1 and sample['overlap']
    assert sample['added']==sample['skipped']==0 and sample['updated']==sample['detailsSaved']==2000
    assert sample['tracks']==1202 and sample['rowFormat']=='market-v1'
    assert sample['writer']['details']['expand']['calls']==1600
    for key in ('check_order','save_pdd'):
        part=sample['writer']['details'][key]
        assert part['calls']==2000 and part['pages']['hits']>0
        assert part['pageCache']['beforeBytes']>0 and part['pageCache']['afterBytes']>0
    assert not {'check_market_locks','market_link'} & sample['writer']['phases'].keys()
    assert all(r['orders']==2000 and r['refresh'] in (1760,0) for r in sample['reads'])
    assert all('TRACK000' not in s and 'tb-' not in s for s in profile_strings(sample))
print('PASS marketplace status updates with atomic sync plans on both protocols')
for flags,protocol in [([], 'http/1.1'),(['--http2'],'h2')]:
    release=json.loads(subprocess.check_output([sys.executable,ROOT/'tests/profile_concurrency.py',*flags,
        '--import-orders','--market','--shared','--release','--orders','1600','--runs','1'],timeout=70))
    sample,=release['samples']
    assert sample['protocol']==protocol and sample['executable']=='cargo' and sample['versions']==1
    assert release['medianMaxSessionMs'] is None and sample['maxSessionMs'] is None
    assert release['medianWriterMs']==sample['writer']['ms']
    assert release['medianMaxReadMs']==max(r['ms'] for r in sample['reads'])
    assert sample['overlap'] and sample['added']==2000 and sample['tracks']==1202
    assert all(not r['phases'] and not r['details'] and r['worker'] is None and r['status']==200
               for r in [sample['writer'],*sample['reads']])
    assert all(r['orders'] in (0,2000) for r in sample['reads'])
    if sys.platform=='linux':
        assert sample['serverCpuMs']>0 and sample['threadUsage']['writer']['cpuMs']>0
        assert release['medianServerCpuMs']==sample['serverCpuMs']
        assert release['medianSampledPeakBytes']==sample['writer']['serverMemory']['sampledPeakBytes']
        if flags:assert release['medianProxyCpuMs']==sample['proxyCpuMs']
        assert {'network','reader1','reader2'}<=sample['threadUsage'].keys()
print('PASS release imports over both protocols without diagnostic headers')

brief=json.loads(subprocess.check_output([sys.executable,ROOT/'tests/profile_concurrency.py','--summary',
    '--import-orders','--market','--compact','--release','--orders','1600','--runs','2'],timeout=70))
assert not {'service','samples'} & brief.keys()
assert brief['runs']==2 and 0<=brief['overlap']<=2
assert brief['medianWriterMs']>0 and brief['medianMaxReadMs']>0
print('PASS release import summary preserves timings without raw samples')

report=json.loads(subprocess.check_output([sys.executable,ROOT/'tests/profile_concurrency.py','--http2',
    '--slow-readers','6','--orders','12000','--runs','1','--encoding','identity'],timeout=70))
sample,=report['samples']
assert sample['protocol']=='h2' and sample['cancelled']==sample['versions']==1
assert sample['orders']==12000 and sample['bytes']>4*1024**2
assert sample['headersMs']<=sample['writer']['startMs']<sample['writer']['endMs']<sample['totalMs']
assert sample['writer']['worker']=='writer' and sample['writer']['status']==200
reads=sample['requests']
assert len(reads)==6 and len(sample['updated'])==2
assert 'transfer' not in reads[0]
check_transfers([*reads[1:],*sample['updated'],sample['writer']])
assert all(r['startMs']+r['transfer']['readStartMs']>=max(p['endMs'] for p in sample['updated']) for r in reads[1:])
assert report['transfer']['streams']==8 and report['transfer']['maxDeferred']['stream'] in {r['stream'] for r in reads[1:]}
assert report['transfer']['maxGap']['ms']==max(r['transfer']['largestGap']['ms'] for r in [*reads[1:],*sample['updated']])
assert all(r['firstByteMs']>0 and r['status']==200 for r in reads)
assert sum('reuse_state' in r['phases'] for r in reads)>=4
assert all(r['ms']>r['firstByteMs'] and r['heldBytes']<sample['bytes'] for r in reads[1:])
assert all(r['status']==200 and r['endMs']<min(old['endMs'] for old in reads[1:]) for r in sample['updated'])
assert len({r['stream'] for r in [*reads,sample['writer'],*sample['updated']]})==9
if sys.platform=='linux':
    for stats in (sample,sample['proxy']):
        assert stats['heldBytes']-stats['beforeBytes']==stats['heldDeltaBytes']
    assert sample['proxy']['heldCpuMs']>=0
    for name in ('network','writer','reader1','reader2','writer2'):
        assert 0<=sample['heldThreadUsage'][name]['cpuMs']<=sample['threadUsage'][name]['cpuMs']
    assert sample['threadUsage']['writer']['cpuMs']>0
assert all('000000000' not in text for text in profile_strings(sample))
print('PASS HTTP/2 cancellation, mutation and independent old and new snapshots on one connection')

from profile_concurrency import slow_readers
large=slow_readers(ROOT,26000,6,True,'identity')
assert large['bytes']>8*1024**2 and large['cancelled']==large['versions']==1
assert sum('share_state' in r['phases'] for r in large['requests'])>=4
assert all('reuse_state' not in r['phases'] and 'cache_state' not in r['phases'] for r in large['requests'])
assert all(r['details']['session_account']['worker']==r['worker'] for r in large['requests'])
assert any('read_state' in r['phases'] for r in large['updated'])
print('PASS HTTP/2 sharing beyond the snapshot budget, cancellation and new revision')

# Even a compressed fixture that fits into one DATA frame must pause.
small=slow_readers(ROOT,12,2,True,'gzip')
assert small['cancelled']==small['versions']==1
assert 0<small['windowBytes']<small['requests'][1]['encodedBytes']<small['bytes']
print('PASS HTTP/2 backpressure on a small compressed snapshot')

from profile_concurrency import page_profile
html=(ROOT/'public/index.html').read_bytes()
for encoding in ('identity','gzip','auto'):
    page=page_profile(ROOT,3,encoding)
    assert page['protocol']=='h2' and page['initial']['status']==200
    assert page['initial']['bytes']==len(html)
    if encoding=='auto':assert page['initial']['encoding'] in ('zstd','gzip')
    else:assert page['initial']['encoding']==encoding
    assert page['initial']['encodedBytes']>0
    assert len(page['samples'])==3 and page['medianMs']>0
    assert all(r['status']==304 and r['encodedBytes']==0 and r['ms']>0 for r in page['samples'])
    check_transfers([page['initial'],*page['samples'],page['changed']])
    check_transfers(page['burst']['requests'])
    assert all(r['worker']=='network' and set(r['phases'])=={'validate_page'} for r in page['samples'])
    assert page['startup']['details']['compress_page']['worker']=='startup'
    assert page['startup']['ms']>=page['startup']['phases']['compress_page']>0
    assert page['changed']['status']==200 and page['changed']['bytes']==page['initial']['bytes']
    burst=page['burst']
    assert burst['sha256']==hashlib.sha256(html).hexdigest()
    streams=burst['requests']
    assert len({r['stream'] for r in streams})==len(streams)==4
    assert burst['totalMs']==max(r['endMs'] for r in streams)
    assert max(r['startMs'] for r in streams)<min(r['endMs'] for r in streams)
    for r in streams:
        assert r['status']==200 and r['worker']=='network' and 'queue' not in r['phases']
        assert r['details']['evbuffer_add_reference']['caller']=='send_response'
        assert ('reuse_page_zstd' in r['phases'])==(r['encoding']=='zstd')
        assert r['details']['validate_page']['worker']=='network'
        assert r['encoding']==page['initial']['encoding'] and 0<r['encodedBytes']<=r['bytes']==len(html)
        assert 0<r['firstByteMs']<=r['ms'] and r['decodeMs']>=0
    if sys.platform=='linux':
        assert burst['threadUsage']['network']['cpuMs']>=0 and burst['proxyCpuMs']>=0
print('PASS HTTP/2 validation of compressed and uncompressed application HTML')
