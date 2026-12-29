"""A blocked SQLite write should not block other connections or lose an edit."""
import json,platform,sqlite3,sys
from contextlib import ExitStack,closing
from http.client import HTTPConnection
from pathlib import Path
from select import select
from time import perf_counter
from profile_concurrency import ROOT,attribution,result,trial,worker_activity
from profile_statement import server
from profile_store import populate,statements

def page(conn,tag=None):
    conn.request('GET','/',headers={'If-None-Match':tag} if tag else {})
    response=conn.getresponse()
    body=response.read()
    assert response.getheader('Cache-Control')=='private, no-cache'
    return response.status,response.getheader('ETag'),body

with server(ROOT) as (_,http,headers,_):
    status,tag,body=page(http)
    assert status==200 and tag and body==(ROOT/'public/index.html').read_bytes()
    assert page(http,tag)==(304,tag,b'')
    assert page(http,tag.removeprefix('W/'))==(304,tag,b'')
    assert page(http,'"stale,too", '+tag)==(304,tag,b'')
    assert page(http,tag+'garbage')==(200,tag,body)
    assert page(http,'"stale", '+tag)==(304,tag,b'')
    assert page(http,'*')==(304,tag,b'')
    assert page(http,'"stale"')==(200,tag,body)
    http.request('GET','/',headers={'Accept-Encoding':'zstd'})
    local=http.getresponse()
    assert not local.getheader('Content-Encoding') and local.read()==body
    for path in ('/api/state','/api/pdd','/api/health'):
        http.request('GET',path,headers={**headers,'If-None-Match':tag})
        response=http.getresponse()
        assert response.status==200 and response.read()
        assert response.getheader('Cache-Control')=='no-store' and not response.getheader('ETag')
print('PASS HTML revalidation without caching API responses')
with server(ROOT) as (_,http,_,_):
    status,new_tag,new_body=page(http,tag)
    assert status==200 and new_tag!=tag and new_body==body
print('PASS fresh HTML validator on server restart')

# Inspect the backend's choice before Caddy adds its own fallback encoding.
def get_encoded(http,headers,route,accept,packed=False):
    http.request('GET','/api/'+route,headers={**headers,'Accept-Encoding':accept})
    res=http.getresponse()
    body=res.read()
    assert res.status==200 and res.getheader('Cache-Control')=='no-store'
    assert res.getheader('Content-Encoding')==('zstd' if packed else None)
    assert 'Accept-Encoding' in res.getheader('Vary','')
    return body,attribution(res.headers.get_all('Server-Timing',[]))['details']

with server(ROOT,origin='https://cargo.test') as (db,http,headers,_):
    from ctypes import CDLL,c_size_t,c_void_p,create_string_buffer
    from ctypes.util import find_library
    decompress=CDLL(find_library('zstd')).ZSTD_decompress
    decompress.argtypes=[c_void_p,c_size_t,c_void_p,c_size_t]
    decompress.restype=c_size_t
    expected=(ROOT/'public/index.html').read_bytes()
    for accept in ('zstd','gzip, ZsTd','gzip','zstd;q=0','*','identity'):
        http.request('GET','/',headers={**headers,'Accept-Encoding':accept})
        res=http.getresponse()
        data=res.read()
        assert res.status==200 and res.getheader('Cache-Control')=='private, no-cache'
        assert res.getheader('Vary')=='Accept-Encoding'
        info=attribution(res.headers.get_all('Server-Timing',[]))
        assert info['details']['validate_page']['worker']=='network'
        if accept in ('zstd','gzip, ZsTd'):
            assert res.getheader('Content-Encoding')=='zstd' and len(data)<len(expected)
            assert info['details']['reuse_page_zstd']['worker']=='network'
            raw=create_string_buffer(len(expected))
            assert decompress(raw,len(raw),data,len(data))==len(expected)
            assert raw.raw==expected
        else:
            assert not res.getheader('Content-Encoding') and data==expected
            assert 'reuse_page_zstd' not in info['phases']
        tag=res.getheader('ETag')
        http.request('GET','/',headers={**headers,'Accept-Encoding':'zstd','If-None-Match':tag})
        res=http.getresponse()
        assert res.status==304 and res.getheader('ETag')==tag and res.read()==b''
        assert res.getheader('Vary')=='Accept-Encoding' and not res.getheader('Content-Encoding')
        assert 'reuse_page_zstd' not in attribution(res.headers.get_all('Server-Timing',[]))['phases']
    print('PASS HTTPS HTML encoding and revalidation across encodings')
    populate(db,1200,'empty')
    headers['X-Cargo-State']='rows-v1'
    for route in ('state','pdd'):
        expected,_=get_encoded(http,headers,route,'identity')
        seen=set()
        for accept in ('gzip, deflate, br, zstd','ZsTd','zstd','zstd'):
            packed,phases=get_encoded(http,headers,route,accept,True)
            assert len(packed)<len(expected)
            raw=create_string_buffer(len(expected))
            assert decompress(raw,len(raw),packed,len(packed))==len(expected)
            assert raw.raw==expected
            reader=phases['session_account']['worker']
            if reader in seen:
                assert 'reuse_zstd' in phases and 'compress_zstd' not in phases and 'read_'+route not in phases
            else:
                assert 'compress_zstd' in phases
                slot=phases['cache_zstd']['snapshot']
                assert slot['bytes']==len(packed) and slot['heldBytes']+len(packed)<=slot['limitBytes']
                seen.add(reader)
        for accept in ('identity','gzip','*','x-zstd','zstd2','zstd;q=0','gzip, zstd;q=0.1'):
            assert get_encoded(http,headers,route,accept)[0]==expected
    db.execute("UPDATE orders SET title='Moved' WHERE position=1")
    for _ in range(3):
        expected,_=get_encoded(http,headers,'state','identity')
        packed,_=get_encoded(http,headers,'state','zstd',True)
        raw=create_string_buffer(len(expected))
        assert decompress(raw,len(raw),packed,len(packed))==len(expected)
        assert raw.raw==expected and json.loads(expected)['orders'][0][2]=='Moved'
    db.execute('DELETE FROM sessions')
    http.request('GET','/api/state',headers={**headers,'Accept-Encoding':'zstd'})
    res=http.getresponse()
    assert res.status==401 and not res.getheader('Content-Encoding') and res.read()
print('PASS Zstandard negotiation, per-reader reuse, revision changes and logout')

with server(ROOT) as (db,http,headers,_):
    populate(db,8,'empty')
    db.executescript("""
        BEGIN;
        UPDATE orders SET who=CASE WHEN position%2=1 THEN 'A' ELSE 'B' END,
                          grams=CASE WHEN position<8 THEN 100 END;
        INSERT INTO loads(id,name,gross,tare,charge) VALUES(1,'Test',800,0,501);
        INSERT INTO load_items SELECT id,1 FROM orders ORDER BY position DESC;
        COMMIT;
    """)
    title='Коробка "Тест"\\\n商品'
    product='товар\",\"load\":37,\"x\":\"'
    db.execute('UPDATE orders SET title=? WHERE position=2',(title,))
    db.execute("INSERT INTO manual_items SELECT id,'sample','shop','ref',? FROM orders WHERE position=2",(product,))
    db.commit()
    headers['Content-Type']='application/json'
    http.request('POST','/api/link',json.dumps({'name':'B'}),headers)
    stats,link=result(http,perf_counter())
    assert stats['status']==200
    # 438 for the seven measured items until all weights are known.
    # Then round B's four items as a separate group (251).
    for complete,expected in [(False,[63,63,62,None]),(True,[63,63,63,62])]:
        if complete:
            db.executescript("""
                UPDATE orders SET grams=100 WHERE position=8;
                UPDATE orders SET tracking=' a 4-2 ' WHERE position=4;
                INSERT INTO parcel_arrivals(tracking,stamp) VALUES('A42','2026-04-04 10:00:00');
                INSERT INTO parcel_statuses SELECT tracking,'lost' FROM orders WHERE position IN (6,8);
                INSERT INTO pdd_refunds SELECT id FROM orders WHERE position IN (2,8);
            """)
        http.request('POST','/api/report',json.dumps(link),{k:v for k,v in headers.items() if k not in ('Cookie','X-Cargo-Space')})
        stats,body=result(http,perf_counter())
        assert stats['status']==200 and stats['worker'] in ('reader1','reader2'),stats
        assert [item['delivery'] for item in body['items']]==expected,body
        first=body['items'][0]
        statuses=['transit','arrived','lost','returned'] if complete else ['transit']*4
        assert [row['status'] for row in body['items']]==statuses,body
        assert first['title']==title and first['product']==product and first['goodsId'] is None
        assert first['load']==1 and 'x' not in first and 'product' not in body['items'][1]
        details=stats['details']
        assert details['queue']['backlog']['lane']=='read'
        for parent,children in [('personal_report',['read_recipient_report']),
                                ('read_recipient_report',['snapshot','report_rows']),
                                ('snapshot',['read_loads','read_delivery']),
                                ('report_rows',['select_report','build_report','copy_report_items'])]:
            assert all(details.get(key,{}).get('caller')==parent for key in children),list(details)
            assert sum(details[key]['ms'] for key in children)<=details[parent]['ms']+.002
        assert details['select_report']['pages']['hits']>0
        assert details['select_report']['sqlite']['vmSteps']>0 and 'sqlite' not in details['build_report']
        assert details['select_report']['rows']==details['build_report']['rows']==len(body['items'])
        assert abs(sum(p['selfMs'] for p in details.values())-
                   sum(p['ms'] for p in details.values() if p['file']=='src/server.c'))<.01
print('PASS recipient report rounding and server phase attribution')

from profile_concurrency import report_profile
for owned in (1,120):
    profile=report_profile(ROOT,120,owned,2)
    assert profile['items']==owned and profile['medianMs']>0
    assert len(profile['samples'])==2 and 'token' not in json.dumps(profile)
    for sample in profile['samples']:
        assert sample['worker'] in ('reader1','reader2') and sample['bytes']>100*owned
        assert all(sample['phases'][phase]>=0 for phase in ('select_weights','select_report','build_report','encode_report'))
print('PASS recipient report timing for part and all of a shared load')

with server(ROOT) as (db,http,headers,_):
    populate(db,12,'empty')
    db.executescript("""
        BEGIN;
        UPDATE orders SET tracking=CASE
            WHEN position=1 THEN ' a-bc ' WHEN position<=4 THEN 'ABC'
            WHEN position<=8 THEN '' WHEN position=9 THEN '@PACK'
            WHEN position=10 THEN 'abc' ELSE tracking END;
        UPDATE orders SET cny=NULL WHERE position IN (7,8,10);
        INSERT INTO manual_items SELECT id,'PACK','shop','ref','' FROM orders WHERE position IN (7,8);
        INSERT INTO pdd_refunds SELECT id FROM orders WHERE position IN (3,4);
        INSERT INTO loads(id,name) VALUES(1,'Source');
        INSERT INTO load_items SELECT id,1 FROM orders WHERE position=4;
        COMMIT;
    """)
    headers['Content-Type']='application/json'
    keys=['']+[row[0] for row in db.execute('SELECT id FROM orders ORDER BY position')]
    def move(version,positions,**action):
        body=json.dumps(dict(version=version,orders=[keys[i] for i in positions],**action))
        http.request('POST','/api/loads',body,headers)
        return result(http,perf_counter())
    stats,members=move(1,[1,2,1,5,8],action='create',name='Destination')
    assert stats['status']==200 and members['loadId']==2 and members['version']==2
    expected={keys[i]:2 for i in (1,2,4,5,7,8,9)}
    assert members['membership']==expected,members
    for parent,children in [('update_loads',['change_load','snapshot']),('change_load',['move_parcels']),
                            ('move_parcels',['collect_parcels','write_members'])]:
        for key in children:
            phase=stats['details'][key]
            assert phase['caller']==parent and phase['pages']['hits']>0
    for bad in (3,10):
        stats,_=move(2,[11,bad],action='assign',id=1)
        assert stats['status']==422 and 'write_members' not in stats['details']
    stats,members=move(2,[9],action='assign',id=0)
    assert stats['status']==200 and members['membership']=={keys[i]:2 for i in (1,2,4,5)}
    db.executescript("""
        INSERT INTO parcel_statuses VALUES('@PACK','transit');
        INSERT INTO parcel_arrivals(tracking) VALUES('@PACK');
    """)
    receipt=db.execute("SELECT id FROM parcel_arrivals WHERE tracking='@PACK'").fetchone()[0]
    for version,kind,pos,count,status in [(3,'item',7,1,200),(4,'parcel',8,1,409),(4,'parcel',9,2,200)]:
        body=json.dumps(dict(version=version,kind=kind,id=keys[pos],count=count,receiptId=receipt,confirm=True))
        http.request('POST','/api/remove',body,headers)
        stats,_=result(http,perf_counter())
        assert stats['status']==status and stats['details']['select_removal']['caller']=='remove_orders'
        assert ('delete_orders' in stats['details'])==(status==200)
        for table in ('parcel_arrivals','parcel_statuses'):
            assert db.execute(f"SELECT count(*) FROM {table} WHERE tracking='@PACK'").fetchone()[0]==(pos!=9)
    assert db.execute('SELECT count(*) FROM orders WHERE position IN (7,8,9)').fetchone()==(0,)
print('PASS load assignment by label, individual order and shared manual batch')

with server(ROOT) as (db,http,headers,_):
    headers['Content-Type']='application/json'
    item=dict(id='',title='First',variant='',who='Test',qty=3,unit=500,cost=125,grams=30,photo='',product='')
    other=dict(item,title='Second',unit=None,cost=None,grams=None,who='')
    manual=dict(batch='',attach='',load=0,receiptId=0,tracking='TEST0001',carrier='',date='2026-03-10 12:00:00',
                shop='Shop',reference='ref',status='waiting',items=[item,other],version=1)
    for edit in (False,True):
        http.request('POST','/api/manual',json.dumps(manual),headers)
        stats,body=result(http,perf_counter())
        assert stats['status']==200,stats
        phases=stats['details']
        assert phases['write_manual']['caller']==phases['snapshot']['caller']=='save_manual'
        assert ('previous' in phases)==edit
        for key in ('check_parcel','plan_payment','save_items'):
            assert phases[key]['caller']=='write_manual' and 'pages' in phases[key]
        rows=list(db.execute('SELECT id,cny,cost,grams,currency FROM orders ORDER BY position'))
        expected=[(1500,125,30,'BYN'),(None,None,None,None)]
        assert [r[1:] for r in rows]==(expected[::-1] if edit else expected)
        manual.update(batch=body['batch'],version=body['version'],items=[dict(other,id=rows[0][0]),dict(item,id=rows[1][0])])
    # Appending a new row and changing existing recipients share a single
    # transaction. A bad final row must undo both kinds of writes.
    manual['items'].insert(1,dict(other,title='New'))
    manual['items'][-1].update(who='Other',qty=0)
    http.request('POST','/api/manual',json.dumps(manual),headers)
    assert result(http,perf_counter())[0]['status']==422
    assert list(db.execute('SELECT id,cny,cost,grams,currency FROM orders ORDER BY position'))==rows
    manual['items'][-1]['qty']=3
    http.request('POST','/api/manual',json.dumps(manual),headers)
    stats,body=result(http,perf_counter())
    assert stats['status']==200 and body['batch']==manual['batch'] and body['version']==manual['version']+1
    assert list(db.execute('SELECT title,who FROM orders ORDER BY position'))==[('Second',''),('First','Other'),('New','')]
print('PASS manual entry and edit preserve empty fields across rows')

# A third active worker does not double the duration of a concurrent interval.
def span(worker,start,end):
    return dict(worker=worker,details=dict(queue=dict(work=dict(startMs=start,endMs=end))))
assert worker_activity([span('reader1',2,5),span('writer',1,4),span('reader2',3,6),span('reader1',5,6),
                        span('writer',8,9),span('reader2',6,6),dict(details={})])==dict(
    maxWorkers=3,busyMs=6,concurrentMs=4,readWriteMs=2,writeWriteMs=0)
assert worker_activity([span('writer',1,5),span('writer2',2,6),span('reader1',4,7)])==dict(
    maxWorkers=3,busyMs=6,concurrentMs=4,readWriteMs=2,writeWriteMs=3)
assert worker_activity([dict(details={})]) is None

from profile_concurrency import service_summary
def diagnostic_request(ident,duration,worker='writer'):
    # 7 ms of instrumented work. The nested query belongs to the enclosing
    # 6 ms update. Queue delay and reply dispatch are outside service time.
    metrics=[
        f'queue;dur=19;desc="src/server.c:1 run_request backlog=write/1/1/3/8/5 jobs={ident}/0/0/0/0 work=0/{duration}/2 worker={worker}"',
        f'update;dur=6;desc="src/server.c:2 route worker={worker}"',
        f'query;dur=5;desc="src/store.c:3 update calls=3 pages=7/2/1/0 cache=1024/2048 cpu=2.1 json=5/26 rows={ident} worker={worker}"',
        f'encode;dur=1;desc="src/server.c:4 respond worker={worker}"',
        'reply_queue;dur=2;desc="src/server.c:5 finish_request worker=network"',
        'write_body;dur=3;desc="src/server.c:6 finish_request worker=network"']
    return dict(stream=ident*2+1,**attribution(metrics))

synthetic=[dict(requests=[diagnostic_request(1,8),diagnostic_request(3,10)],
                warmup=[diagnostic_request(5,1000)],probes=dict(sync=diagnostic_request(7,6,'reader1')))]
summary=service_summary(synthetic)
assert summary['workers']['writer']==dict(requests=2,serviceMs=18,profiledMs=14,unattributedMs=4,
                                         excessMs=0,queueMs=38,replyQueueMs=4,cpuMs=4,
                                         profiledCpuMs=4.2,excessCpuMs=.2,unattributedCpuMs=0)
assert summary['workers']['reader1']['excessMs']==1
hot=summary['hotspots'][0]
assert hot['selfCpuMs']==4.2 and hot['selfOffCpuMs']==5.8
assert summary['cpuHotspots'][0]==hot
assert hot['name']=='query' and hot['worker']=='writer' and hot['caller']=='update'
assert hot['line']==3 and hot['file']=='src/store.c' and hot['calls']==6 and hot['selfMs']==10
assert hot['inclusive']==dict(ms=10,cpuMs=4.2,rows=4,pages=dict(hits=14,misses=4,writes=2,spills=0),
                              jsonAllocations=dict(calls=10,bytes=52))
parent=next(s for s in summary['hotspots'] if s['name']=='update' and s['worker']=='writer')
assert parent['selfMs']==2 and parent['inclusive']==dict(ms=12)
assert 'selfCpuMs' not in parent and 'selfOffCpuMs' not in parent
assert not {'queue','reply_queue','write_body'}&{s['name'] for s in summary['hotspots']}
assert summary['gaps'][0]==dict(sample=0,request='requests[1]',requestId=3,worker='writer',stream=7,unattributedMs=3)
assert service_summary([dict(details={})]) is None
print('PASS service attribution by worker and source, without warmups, network or duplicate child times')

# Wall time can be dominated by a low-CPU child. Subtract only direct
# children, never grandchildren or work attributed to a nested process.
def nested_cpu(cpu=' cpu=0',duration=7):
    return attribution([
        'queue;dur=1;desc="src/server.c:1 run_request backlog=read/0/0/0/0/0 jobs=6/0/0/0/0 work=0/12/4 worker=reader1"',
        'outer;dur=12;desc="src/server.c:2 route cpu=4 worker=reader1"',
        'inner;dur=10;desc="src/store.c:3 outer cpu=3 worker=reader1"',
        f'query;dur={duration};desc="src/store.c:4 inner{cpu} worker=reader1"'])
times=nested_cpu()
assert [(p['selfMs'],p['selfCpuMs'],p['selfOffCpuMs']) for k,p in times['details'].items()
        if k!='queue']==[(2,1,1),(3,3,0),(7,0,7)]
ranked=service_summary([times])
assert ranked['hotspots'][0]['name']=='query' and ranked['cpuHotspots'][0]['name']=='inner'
compute=nested_cpu(' cpu=2',6)
cpu_query=next(p for p in service_summary([times,compute])['cpuHotspots'] if p['name']=='query')
assert cpu_query['example']['sample']==0 and cpu_query['cpuExample']['sample']==1
assert cpu_query['maxSelfCpuMs']==2 and cpu_query['maxSelfMs']==7
incomplete=service_summary([times,nested_cpu('')])
assert [p['name'] for p in incomplete['cpuHotspots']]==['outer']
assert all('selfCpuMs' not in p for p in incomplete['hotspots'] if p['name']!='outer')
assert all('cpuExample' not in p for p in incomplete['hotspots'] if p['name']!='outer')
print('PASS CPU hotspots distinguish nested computation from off-CPU wall time')

# The loop alternates between SQLite and packing, with one thread clock
# measurement for both. Never charge the whole loop to just its SQL steps.
cursor_metrics=[
    'queue;dur=1;desc="src/server.c:1 run_request backlog=read/0/0/0/0/0 jobs=6/0/0/0/0 work=0/12/8 worker=reader1"',
    'outer;dur=12;desc="src/server.c:2 route cpu=8 worker=reader1"',
    'select_pdd;dur=7;desc="src/store.c:3 outer pages=19/2/0/0 rows=100 vm=432/99/0/0 worker=reader1"',
    'build_pdd;dur=3;desc="src/store.c:3 outer json=5/66 rows=100 cursor=select_pdd/1/6 worker=reader1"']
loop=attribution(cursor_metrics)
parts=loop['details']
assert parts['outer']['selfMs']==parts['outer']['selfCpuMs']==2
assert parts['build_pdd']['cursor']==dict(selection='select_pdd',startMs=1,ms=10,cpuMs=6)
assert all('cpuMs' not in parts[name] and 'startMs' not in parts[name] for name in ('select_pdd','build_pdd'))
rank=service_summary([loop,loop])
assert rank['workers']['reader1']['profiledMs']==24
assert [p['name'] for p in rank['hotspots']]==['select_pdd','build_pdd','outer']
top,rest=rank['cpuHotspots']
assert top['name']=='cursor_pdd' and top['parts']==['select_pdd','build_pdd']
assert (top['selfMs'],top['selfCpuMs'],top['selfOffCpuMs'],top['inclusive']['rows'])==(20,12,8,200)
assert top['inclusive']['sqlite']['vmSteps']==864 and top['inclusive']['pages']['hits']==38
assert top['inclusive']['jsonAllocations']['bytes']==132
assert rest['name']=='outer' and rest['selfCpuMs']==4
from profile_concurrency import job_owner
owner=job_owner((dict(worker='reader1'),None,None,parts),3,9)
assert owner['duringWait']==dict(name='cursor_pdd',file='src/store.c',line=3,caller='outer',overlapMs=6)
assert 'selfCpuMs' not in attribution(cursor_metrics[:-1])['details']['outer']
no_clock=attribution([m.replace('select_pdd/1/6','select_pdd/1') for m in cursor_metrics])
assert 'selfCpuMs' not in no_clock['details']['outer']
assert not service_summary([loop,no_clock])['cpuHotspots']
assert rank['workers']['reader1']['profiledCpuMs']==16 and not rank['cpuGaps']
gap=service_summary([no_clock])['cpuGaps'][0]
assert gap['worker']=='reader1' and gap['unattributedCpuMs']==8
assert gap['unmeasured'][0]==dict(name='select_pdd',file='src/store.c',line=3,caller='outer',selfMs=7)
assert {part['name'] for part in gap['unmeasured']}=={'outer','select_pdd','build_pdd'}
# A 3 ms missing measurement and a 1 ms excess in another request must
# both remain visible. Missing thread clocks aren't zero-length samples.
outside=nested_cpu('')
over=nested_cpu(' cpu=4')
accounted=service_summary([outside,over])
covered=accounted['workers']['reader1']
assert (covered['cpuMs'],covered['profiledCpuMs'],covered['unattributedCpuMs'],covered['excessCpuMs'])==(8,6,3,1)
assert accounted['cpuGaps'][0]['sample']==0 and accounted['cpuGaps'][0]['requestId']==6
del over['details']['queue']['work']['cpuMs']
missing_clock=service_summary([outside,over])
assert not any(k in missing_clock['workers']['reader1'] for k in ('cpuMs','profiledCpuMs','unattributedCpuMs','excessCpuMs'))
assert len(missing_clock['cpuGaps'])==1
print('PASS streaming cursor CPU and queue ownership without duplicate wall time')
script=attribution([
    'match_payments;dur=20;desc="src/store.c:12 import_orders cpu=17 at=5 worker=writer"',
    'match_ranks;dur=10;desc="src/reconcile.sql:20 match_payments calls=3 cpu=9 vm=40/0/1/0 longest=26/11/7/6.5 worker=writer"'])
part=script['details']['match_ranks']
assert part['longestStatement']==dict(line=26,startMs=11,ms=7,cpuMs=6.5)
assert 'startMs' not in part and script['details']['match_payments']['selfMs']==10
assert part['selfMs']==10 and part['selfCpuMs']==9
blocker=(dict(worker='writer'),None,None,script['details'])
assert job_owner(blocker,9,16)['duringWait']==dict(name='match_ranks',file='src/reconcile.sql',line=26,
                                                caller='match_payments',overlapMs=5)
assert job_owner(blocker,5,10)['duringWait']['name']=='match_payments'
print('PASS only the measured SQL interval explains a queue delay')

# Reverse reporting order, overlap only the last two ms of the blocker.
# Request IDs in the next server process must never resolve to this one.
slow=diagnostic_request(1,8)
waiting=diagnostic_request(3,10)
queue=waiting['details']['queue']
queue['work'].update(startMs=25,endMs=35)
queue['backlog'].update(waitedFor=1,reason='workspace')
one,missing=service_summary([dict(requests=[waiting,slow]),dict(requests=[waiting])])['waits']
assert one['reason']=='workspace' and one['queueMs']==19 and one['overlapMs']==2
assert one['stream']==7 and one['waitedFor']==1
assert one['blocker']['request']=='requests[1]' and one['blocker']['stream']==3
assert one['blocker']['hotspot']==dict(name='query',file='src/store.c',line=3,caller='update',selfMs=5)
assert missing['sample']==1 and missing['waitedFor']==1 and not {'blocker','overlapMs'}&missing.keys()
assert 'hotspot' not in hot['example']
print('PASS queue dependencies use the same sample and the actual overlap of server intervals')

# The long query ended before the waiter arrived. The last two ms overlap
# the last ms of encoding and an uninstrumented gap, not the query.
def timed_request():
    return dict(stream=3,**attribution([
        'queue;dur=0;desc="src/server.c:1 run_request backlog=write/0/0/0/0/0 jobs=1/0/0/0/0 work=0/8/2 worker=writer"',
        'update;dur=7;desc="src/server.c:2 route at=0 worker=writer"',
        'query;dur=5;desc="src/store.c:3 update pages=7/2/1/0 cache=1024/2048 cpu=2.1 json=5/26 at=0 worker=writer"',
        'encode;dur=2;desc="src/server.c:4 update at=5 worker=writer"',
        'reply_queue;dur=4;desc="src/server.c:5 finish_request at=6 worker=network"']))
assert 'duringWait' not in one['blocker'] # older server with no phase starts
slow=timed_request()
assert slow['details']['update']['startMs']==0
def while_waiting():
    return service_summary([dict(requests=[waiting,slow])])['waits'][0]['blocker']
assert while_waiting()['hotspot']['name']=='query'
assert while_waiting()['duringWait']==dict(name='encode',file='src/server.c',line=4,caller='update',overlapMs=1)
queue['ms']=21.5
assert while_waiting()['duringWait']['name']=='encode' and while_waiting()['duringWait']['overlapMs']==2
queue['ms']=25
assert while_waiting()['duringWait']['name']=='query' and while_waiting()['duringWait']['overlapMs']==5
queue['ms']=18
assert 'duringWait' not in while_waiting()
print('PASS queue delay attributed to the innermost measured phase during the wait')

# Both readers were busy for 4 ms and then 2 ms of a 9 ms queue interval.
# The writer ran throughout. It cannot explain any of that read delay.
def interval(ident,worker,start,end,delay=0):
    r=diagnostic_request(ident,end-start,worker)
    q=r['details']['queue']
    q['backlog']['lane']='read' if worker.startswith('reader') else 'write'
    q['ms']=delay
    q['work'].update(startMs=start,endMs=end)
    return r

for a,b in [('reader1','reader2'),('writer','writer2')]:
    peer='reader1' if a=='writer' else 'writer'
    late=interval(4,a,12,16,9)
    busy=[interval(1,a,1,7),interval(2,b,2,10),interval(3,a,8,12)]
    busy[0]['details']['update'].update(startMs=1)
    busy[1]['details']['encode'].update(startMs=8)
    traffic=[late,interval(5,peer,0,20),*reversed(busy)]
    report=service_summary([dict(requests=traffic),dict(requests=[late])])
    assert not report['waits']
    pair,=report['saturation']
    assert pair['requestId']==4 and pair['stream']==9 and pair['sample']==0
    assert pair['queueMs']==9 and pair['saturatedMs']==6 and pair['longestMs']==4
    assert [(r['worker'],r['requestId'],r['stream']) for r in pair['occupants']]==[(a,1,3),(b,2,5)]
    assert all(r['hotspot']['name']=='query' for r in pair['occupants'])
    assert pair['occupants'][0]['duringWait']['name']=='update'
    assert pair['occupants'][0]['duringWait']['overlapMs']==4
    assert 'duringWait' not in pair['occupants'][1] # outside the longest overlap
    assert not service_summary([dict(requests=[late,busy[0]]),dict(requests=[busy[1]])])['saturation']
print('PASS queue saturation across handoffs, with separate read and write workers')

sample=trial(ROOT,120)
requests=sample['requests']
assert sample['overlap'],('network or reads waited for the writer',sample)
assert requests['write']['status']==200 and requests['rival']['status']==409,sample
assert sample['versions']==1 and sample['cost']==1042
assert 'apply_orders' in requests['write']['phases']
assert 'join_input' not in requests['write']['details'],'small edits need no detached buffer'
writer_id=requests['write']['details']['queue']['backlog']['requestId']
work={k:v['details']['queue']['work'] for k,v in requests.items() if k!='health'}
assert work['rival']['startMs']>=work['write']['endMs']
for action in ('state','pdd','settings'):
    assert work['write']['startMs']<=work[action]['startMs']<work[action]['endMs']<=work['write']['endMs']
activity=sample['workerActivity']
assert activity['maxWorkers']==2 and activity['busyMs']>activity['concurrentMs']>0
assert activity['readWriteMs']==activity['concurrentMs']
assert abs(activity['readWriteMs']-sum(work[a]['endMs']-work[a]['startMs'] for a in ('state','pdd','settings')))<.001
seen=set()
for action in ('write','rival','state','pdd','settings'):
    queue=requests[action]['details']['queue']['backlog']
    assert queue['requestId']>0 and queue['requestId'] not in seen
    seen.add(queue['requestId'])
    if action in ('state','pdd','settings'):assert queue['active']['writer']==writer_id
    assert queue['lane']==('read' if action in ('state','pdd','settings') else 'write')
    assert queue['waiting']+queue['running']<=queue['inFlight']<32
    assert queue['inputBytes']>=0 and queue['active']['writer2'] is None
    if action=='rival':
        assert queue['reason']=='workspace' and queue['waitedFor']==writer_id
    else:assert 'reason' not in queue
if sys.platform=='linux':
    for action,operation in [('write','update_state'),('state','read_state'),('pdd','read_pdd')]:
        details=requests[action]['details']
        assert 0<details[operation]['cpuMs']<=details[operation]['ms']+1
        assert details[operation]['selfCpuMs']>=0 and details[operation]['selfOffCpuMs']>=0
        assert details[operation]['cpuMs']<=work[action]['cpuMs']+.001
        assert work[action]['cpuMs']<=work[action]['endMs']-work[action]['startMs']+1
        assert 'cpuMs' not in details['queue'] and 'cpuMs' not in details['reply_queue']
    edit=requests['write']['details']['update_state']
    assert edit['ms']-edit['cpuMs']>10,edit
assert 'read_rows' in requests['state']['phases']
assert 'read_pdd' in requests['pdd']['phases']
sync=requests['pdd']
for phase in ('select_sync_json','copy_sync_json'):
    assert sync['details'][phase]['caller']=='read_pdd',sync['details']
    assert sync['phases'][phase]>0
assert sync['details']['select_sync_json']['pages']['hits']>0
assert sum(sync['phases'][key] for key in ('select_sync_json','copy_sync_json'))<=sync['phases']['read_pdd']+.001
assert requests['pdd']['details']['encode_pdd']['caller']=='respond'
assert 'json_dumps' not in requests['pdd']['phases']
for action in ('state','pdd'):
    db_phases=requests[action]['details']
    lookup=db_phases['select_session']
    assert lookup['caller']=='session_account' and lookup['file'].endswith('src/accounts.c')
    assert lookup['ms']<=db_phases['session_account']['ms']+.001
    assert lookup['pages']['hits']+lookup['pages']['misses']>0
    for phase in ('session_account','read_'+action):
        assert db_phases[phase]['connectionMutex'] is False
        pages=db_phases[phase]['pages']
        assert pages['hits']+pages['misses']>0 and pages['writes']==pages['spills']==0
    if action=='state':
        assert db_phases['read_state']['pages']['hits']>=db_phases['snapshot']['pages']['hits']
assert not requests['health']['phases'].keys() & {'read_rows','read_pdd','apply_orders'}
assert 'ai_request' in requests['settings']['phases']
settings=requests['settings']['details']['read_ai_settings']
assert settings['caller']=='ai_request' and settings['file']=='src/ai.c'
assert settings['pages']['hits']>0 and settings['pages']['writes']==0
for action in ('write','rival','state','pdd','settings'):
    assert 0<=requests[action]['phases']['queue']<=requests[action]['ms']+1
    assert 0<=requests[action]['phases']['reply_queue']<=requests[action]['ms']+1
    expected={'writer'} if action in ('write','rival') else {'reader1','reader2'}
    assert requests[action]['worker'] in expected
    assert requests[action]['bytes']>0 and 0<requests[action]['firstByteMs']<=requests[action]['ms']
    assert 'evbuffer_add_reference' in requests[action]['phases']
    assert ('prepare_input' in requests[action]['details'])==(action in ('write','rival','settings'))
    assert all(phase['worker']=='network' if name in ('prepare_input','evbuffer_add_reference','reply_queue')
               else phase['worker']==requests[action]['worker']
               for name,phase in requests[action]['details'].items())
print('PASS concurrent reads, health, queued write and conflicting revision')

for journal in ('delete','wal'):
    with server(ROOT,journal='delete' if journal=='delete' else None) as (db,http,headers,_):
        # This connection predates server startup. Read the updated file
        # header before checking its cached journal mode.
        version=db.execute('SELECT version FROM shipment').fetchone()[0]
        assert db.execute('PRAGMA journal_mode').fetchone()==(journal,)
        # A rollback journal can block all readers once dirty pages spill.
        # With WAL they must still see the previous committed state.
        db.execute('BEGIN EXCLUSIVE')
        try:
            db.execute('UPDATE shipment SET version=version+1')
            http.request('GET','/api/state',headers=headers)
            response=http.getresponse()
            body=json.load(response)
            assert response.status==(200 if journal=='wal' else 503),(journal,response.status)
            assert 'setup' not in body and not response.getheader('Set-Cookie')
            if journal=='wal':assert body['version']==version
        finally:
            db.execute('ROLLBACK')
        http.request('GET','/api/state',headers=headers)
        assert json.load(http.getresponse())['version']==version
print('PASS snapshots during a write and session preservation on a locked database')

# Force several requests to queue before the first state can be assembled.
# The extension should get the other reader, even if it arrived last.
from profile_concurrency import hold_both_readers
with server(ROOT,journal='delete') as (db,http,headers,child),ExitStack() as stack:
    populate(db,4000,'empty')
    headers['X-Cargo-State']='rows-v1'
    tabs=[stack.enter_context(closing(HTTPConnection(http.host,http.port,timeout=10))) for _ in range(4)]
    with hold_both_readers(db,child.pid):
        for tab in tabs:tab.request('GET','/api/state',headers=headers)
        http.request('GET','/api/pdd',headers=headers)
    sync,plan=result(http,perf_counter())
    reads=[result(tab,perf_counter()) for tab in tabs]
    assert sync['status']==200 and len(plan)==4000
    assert all(r['status']==200 and data==reads[0][1] for r,data in reads)
    assert len({r['worker'] for r,_ in reads})==1
    assert sync['worker']!=reads[0][0]['worker']
    assert sum('read_state' in r['phases'] for r,_ in reads)==1
    assert sum('reuse_state' in r['phases'] for r,_ in reads)==3
    assert all('session_account' in r['phases'] for r,_ in reads)
    built,=[r['details'] for r,_ in reads if 'read_state' in r['phases']]
    work=built['queue']['work']
    for name in ('session_account','read_state','read_rows','select_unlinked_rows','encode_state'):
        phase=built[name]
        assert work['startMs']<=phase['startMs'] and phase['startMs']+phase['ms']<=work['endMs']+.001
    assert built['read_rows']['startMs']<=built['select_unlinked_rows']['startMs']
    queues=[r['details']['queue']['backlog'] for r,_ in reads]
    ids={q['requestId'] for q in queues}
    waits=[q for q in queues if q.get('reason')=='snapshot']
    assert len(ids)==4 and waits
    assert all(q['waitedFor'] in ids and q['waitedFor']<q['requestId'] for q in waits)
    assert sync['details']['queue']['backlog']['requestId'] not in ids
print('PASS identical queued reads use one snapshot while extension sync uses the other reader')

with server(ROOT) as (db,http,headers,_):
    populate(db,400,'empty')
    headers['X-Cargo-State']='rows-v1'
    owners={}
    for action in ('state','state','pdd','pdd','state','pdd'):
        http.request('GET','/api/'+action,headers=headers)
        stats,data=result(http,perf_counter())
        assert stats['status']==200 and len(data['orders'] if action=='state' else data)==400
        if action in owners:
            assert stats['worker']==owners[action] and 'reuse_'+action in stats['phases']
            assert 'read_'+action not in stats['phases']
        else:
            assert 'read_'+action in stats['phases']
            owners[action]=stats['worker']
        assert 'session_account' in stats['phases']
print('PASS sequential requests keep using the warm reader for each route')

# An unrelated read arriving first must not displace a warm state reader
# when both workers are free. Hold both queries so the overlap is certain.
with server(ROOT,journal='delete') as (db,http,headers,child),closing(HTTPConnection('127.0.0.1',http.port,timeout=5)) as tab:
    populate(db,1200,'empty')
    headers.update({'X-Cargo-State':'rows-v1','Content-Type':'application/json'})
    http.request('GET','/api/state',headers=headers)
    cold,initial=result(http,perf_counter())
    assert 'cache_state' in cold['details']
    tab.connect()
    with hold_both_readers(db,child.pid):
        http.request('POST','/api/ai/settings','{}',headers)
        tab.request('GET','/api/state',headers=headers)
    settings,_=result(http,perf_counter())
    warm,current=result(tab,perf_counter())
    assert warm['status']==settings['status']==200 and current==initial
    assert settings['worker']!=warm['worker']
    assert warm['worker']==cold['worker'] and 'reuse_state' in warm['details']
    assert 'select_session' in warm['details'] and 'read_state' not in warm['details']
print('PASS independent settings read leaves the warm state reader available')

for journal in ('delete','wal'):
    with server(ROOT,journal=journal) as (db,http,headers,_):
        populate(db,4,'empty')
        headers['X-Cargo-State']='rows-v1'
        def fetch(action,extra=None):
            http.request('GET','/api/'+action,headers={**headers,**(extra or {})})
            return result(http,perf_counter())
        def unchanged(title,refresh):
            # At most one cold read per reader, irrespective of scheduling.
            for action in ('state','pdd'):
                seen=set()
                for _ in range(4):
                    stats,body=fetch(action)
                    assert stats['status']==200
                    phases=stats['phases']
                    assert 'session_account' in phases and 'select_session' in phases and 'workspace' in phases
                    if stats['worker'] in seen:
                        assert 'prepare_session' not in phases,'the worker already prepared its session query'
                        assert 'reuse_'+action in phases and 'read_'+action not in phases,phases
                        auth=stats['details']['session_account']['pages']
                        assert auth['hits']+auth['misses']>0
                        assert 'pages' not in stats['details']['reuse_'+action]
                    else:
                        assert 'read_'+action in phases and 'cache_'+action in phases,phases
                        seen.add(stats['worker'])
                    if action=='state':
                        assert body['rowFormat']==1 and body['orders'][0][2]==title
                        assert body['version']==version and body['account']['space']==headers['X-Cargo-Space']
                    else:
                        assert body['000000000']['refresh'] is refresh
        version=db.execute('SELECT version FROM shipment').fetchone()[0]
        unchanged('Test',True)
        # A separate connection changes the data without bumping the app revision.
        db.executescript("""
            BEGIN;
            UPDATE orders SET title='Изменено' WHERE id='000000000';
            INSERT INTO pdd_details(order_id,stage) VALUES('000000000','signed');
            COMMIT;
        """)
        unchanged('Изменено',False)
        stats,verbose=fetch('state',{'X-Cargo-State':'other'})
        assert 'reuse_state' not in stats['phases'] and 'rowFormat' not in verbose
        assert verbose['orders'][0][2]=='Изменено'
        # A failed UTF-8 check must invalidate both readers' snapshots.
        # Never publish partially encoded JSON or cache an error response.
        db.execute("UPDATE orders SET title=CAST(x'F4908080' AS TEXT) WHERE id='000000000'")
        for fmt in ('rows-v1','other','rows-v1'):
            stats,_=fetch('state',{'X-Cargo-State':fmt})
            assert stats['status']==500 and not {'cache_state','reuse_state'}.intersection(stats['phases'])
            if fmt=='rows-v1':
                assert 'validate_order_rows' in stats['phases'] and 'copy_order_rows' not in stats['phases']
        db.execute("UPDATE orders SET title='Исправлено 商品 📦' WHERE id='000000000'")
        unchanged('Исправлено 商品 📦',False)
        original=db.execute("SELECT ordered_at FROM orders WHERE id='000000000'").fetchone()[0]
        db.execute("UPDATE orders SET ordered_at=CAST(x'F4908080' AS TEXT) WHERE id='000000000'")
        for _ in range(3):
            stats,_=fetch('pdd')
            assert stats['status']==500 and 'copy_sync_json' in stats['phases']
            assert not {'cache_pdd','reuse_pdd'}.intersection(stats['phases'])
        db.execute("UPDATE orders SET ordered_at=? WHERE id='000000000'",(original,))
        unchanged('Исправлено 商品 📦',False)
        for action in ('state','pdd'):
            stats,_=fetch(action,{'X-Cargo-Space':'other'})
            assert stats['status']==403 and 'reuse_'+action not in stats['phases']
        db.execute('DELETE FROM sessions')
        db.commit()
        for action in ('state','pdd'):
            stats,_=fetch(action)
            assert stats['status']==401 and 'reuse_'+action not in stats['phases']
            assert 'select_session' in stats['phases'],'check the session even when the response was cached'
print('PASS repeated snapshots, external writes, response formats and session checks in both journal modes')

from profile_concurrency import secondary_workspace,writer_trial
for release in (False,True):
    pair=writer_trial(ROOT,120,release=release)
    assert pair['overlap'] and pair['protocol']=='http/1.1'
    if 'writer' in pair['threadUsage']:assert 0<pair['writerWaitObservedMs']<pair['holdMs']
    assert pair['committed']==2
    assert [pair['requests'][k]['status'] for k in ('write','rival','other')]==[200,409,200]
    if release:
        assert all(not r['details'] for r in pair['requests'].values())
        continue
    writer=pair['requests']['write']
    assert writer['worker']==pair['requests']['rival']['worker']=='writer'
    assert pair['requests']['other']['worker']=='writer2'
    assert pair['workerActivity']['writeWriteMs']>0 and pair['workerActivity']['readWriteMs']==0
    assert pair['requests']['rival']['details']['queue']['backlog']['waitedFor']==writer['details']['queue']['backlog']['requestId']
    edit=writer['details']
    for name in ('begin_update','claim_revision','apply_orders','finish'):
        assert edit[name]['caller']=='update_state' and 'pages' in edit[name]
    assert edit['begin_update']['ms']>100 and edit['finish']['pages']['writes']>0
    conflict,=service_summary([pair])['waits']
    held=conflict['blocker']['duringWait']
    assert held['name']=='begin_update' and 0<held['overlapMs']<=conflict['overlapMs']
    assert edit['update_state']['pages']['writes']>=edit['finish']['pages']['writes']
    rival=pair['requests']['rival']['details']
    assert 'apply_orders' not in rival and not rival['finish']['pages']['writes']
    second=pair['requests']['other']['details']
    for run in (edit,rival,second):
        assert run['session_account']['connectionMutex'] is False
        assert run['update_state']['connectionMutex'] is False
    assert second['configure_workspace']['connectionMutex'] is False
    for name in ('open_workspace','configure_workspace'):
        assert second[name]['caller']=='workspace' and second[name]['worker']=='writer2'
        site=second[name]
        assert name+',' in (ROOT/site['file']).read_text().splitlines()[site['line']-1]
        assert second[name]['ms']<=second['workspace']['ms']+.001
        assert name not in edit
    assert second['configure_workspace']['pages']['hits']+second['configure_workspace']['pages']['misses']>0
print('PASS independent workspace edits bypass a blocked write, conflicting edits retain FIFO order')

bulk=writer_trial(ROOT,5000,bulk=True)
assert bulk['workerActivity']['writeWriteMs']>0 and bulk['imported']==5000
upload=bulk['requests']['other']
assert upload['worker']=='writer2' and upload['details']['queue']['backlog']['requestBytes']>1024**2
assert upload['details']['insert_group']['calls']==625
print('PASS independent upload overlaps a small locked edit on HTTP/1.1')

# Make the primary writer finish first, with an older job for the busy
# secondary ahead of its next job. Use a reader to confirm admission.
with server(ROOT) as (db,http,owner,_),ExitStack() as stack:
    path,tenant=secondary_workspace(db,http,owner)
    owner['Content-Type']='application/json'
    other=stack.enter_context(closing(sqlite3.connect(path,isolation_level=None)))
    for workspace in (db,other):populate(workspace,4,'empty')
    def enqueue(who,version,cost,route='state',body=None):
        conn=stack.enter_context(closing(HTTPConnection(http.host,http.port,timeout=5)))
        data=body or json.dumps(dict(version=version,pricesOnly=True,changes={'000000000':dict(who='',cost=cost,currency='BYN')}))
        conn.request('PUT' if route=='state' else 'POST','/api/'+route,data,who)
        return conn
    def admitted(count):
        deadline=perf_counter()+.8
        while perf_counter()<deadline:
            http.request('GET','/api/pdd',headers=owner)
            sample,_=result(http,perf_counter())
            backlog=sample['details']['queue']['backlog']
            if backlog['inFlight']==count:return backlog['active']
        raise AssertionError((count,backlog))
    def completed(conn,status):
        stats,_=result(conn,perf_counter())
        assert stats['status']==status,stats
        return stats['details']['queue']
    db.execute('BEGIN IMMEDIATE')
    other.execute('BEGIN IMMEDIATE')
    try:
        a=enqueue(owner,1,100)
        primary=admitted(1)['writer']
        b=enqueue(tenant,1,200)
        second=admitted(2)['writer2']
        assert primary and second and primary!=second
        stale=enqueue(tenant,1,201)
        admitted(3)
        follow=enqueue(owner,2,101)
        admitted(4)
        logout=enqueue(tenant,0,0,'logout','{}')
        admitted(5)
        behind=enqueue(owner,3,102)
        admitted(6)
        db.execute('ROLLBACK')
        assert completed(a,200)['backlog']['requestId']==primary
        assert completed(follow,200)['worker']=='writer'
        assert admitted(4)['writer2']==second
        assert not select([c.sock for c in (b,stale,logout,behind)],[],[],0)[0]
    finally:
        db.rollback()
        other.rollback()
    assert completed(b,200)['backlog']['requestId']==second
    blocked=completed(stale,409)
    assert blocked['backlog']['reason']=='workspace' and blocked['backlog']['waitedFor']==second
    barrier=completed(logout,200)
    assert barrier['worker']=='writer' and barrier['backlog']['reason']=='exclusive'
    assert completed(behind,200)['work']['startMs']>=barrier['work']['endMs']
    assert db.execute('SELECT version,cost FROM shipment CROSS JOIN orders WHERE position=1').fetchone()==(4,102)
    assert other.execute('SELECT version,cost FROM shipment CROSS JOIN orders WHERE position=1').fetchone()==(2,200)

    # Two uploads must not allocate large parse pools at the same time.
    from profile_concurrency import import_payload
    # Use a fresh second session after the logout barrier.
    http.request('POST','/api/login',json.dumps(dict(login='second',password='only-for-tests-456')),tenant)
    login=http.getresponse()
    login.read()
    assert login.status==200
    tenant['Cookie']=login.getheader('Set-Cookie').split(';')[0]
    path,third=secondary_workspace(db,http,owner,'third')
    independent=stack.enter_context(closing(sqlite3.connect(path,isolation_level=None)))
    populate(independent,4,'empty')
    payload=import_payload(2,8)+b' '*1024**2
    upload=import_payload(4,8)+b' '*1024**2
    db.execute('BEGIN IMMEDIATE')
    try:
        locked=enqueue(owner,0,0,'orders',upload)
        active=admitted(1)['writer']
        bulk=enqueue(tenant,0,0,'orders',payload)
        assert admitted(2)['writer2'] is None
        # A small edit may pass a waiting upload in a different workspace,
        # but cannot pass an upload in its own workspace or a logout.
        conflict=enqueue(tenant,2,202)
        assert admitted(3)['writer2'] is None
        fast=enqueue(third,1,300)
        assert select([fast.sock],[],[],.45)[0],'idle writer blocked by an unrelated upload'
        earlier=completed(fast,200)
        assert earlier['worker']=='writer2'
        logout=enqueue(third,0,0,'logout','{}')
        admitted(4)
        later=enqueue(third,2,301)
        assert admitted(5)['writer2'] is None
        assert not select([c.sock for c in (bulk,conflict,logout,later)],[],[],0)[0]
    finally:
        db.rollback()
    assert earlier['work']['endMs']<completed(locked,200)['work']['endMs']
    queued=completed(bulk,200)
    assert queued['worker']=='writer' and queued['backlog']['reason']=='bulk'
    assert queued['backlog']['waitedFor']==active
    delayed=completed(conflict,409)
    assert delayed['backlog']['reason']=='workspace' and delayed['backlog']['waitedFor']==queued['backlog']['requestId']
    assert delayed['work']['startMs']>=queued['work']['endMs']
    barrier=completed(logout,200)
    assert completed(later,401)['work']['startMs']>=barrier['work']['endMs']
    assert independent.execute('SELECT version,cost FROM shipment CROSS JOIN orders WHERE position=1').fetchone()==(2,300)
    assert all(w.execute('SELECT count(*) FROM orders').fetchone()==(12,) for w in (db,other))
    # Reverse the roles. Once the primary finishes its small edit it must
    # still wait for the other worker's large parse pool to be released.
    db.execute('BEGIN IMMEDIATE')
    other.execute('BEGIN IMMEDIATE')
    try:
        edit=enqueue(owner,5,104)
        admitted(1)
        tenant_upload=enqueue(tenant,0,0,'orders',import_payload(3,10)+b' '*1024**2)
        bulk_id=admitted(2)['writer2']
        assert bulk_id
        owner_upload=enqueue(owner,0,0,'orders',import_payload(6,10)+b' '*1024**2)
        admitted(3)
        db.rollback()
        completed(edit,200)
        active=admitted(2)
        assert active['writer'] is None and active['writer2']==bulk_id
    finally:
        db.rollback()
        other.rollback()
    large=completed(tenant_upload,200)
    delayed=completed(owner_upload,200)
    assert delayed['backlog']['reason']=='bulk' and delayed['backlog']['waitedFor']==bulk_id
    assert delayed['work']['startMs']>=large['work']['endMs']
    assert all(w.execute('SELECT count(*) FROM orders').fetchone()==(14,) for w in (db,other))
print('PASS writer handoff, workspace order, logout barrier and serialized bulk upload')

from profile_concurrency import edit_profile
for secondary in (True,False):
    edits=edit_profile(ROOT,4,8,secondary=secondary)
    assert edits['versions']==9 and len(edits['samples'])==8
    cold=edits['warmup']['details']
    assert ('open_workspace' in cold)==secondary
    for edit in edits['samples']:
        phases=edit['details']
        assert edit['status']==200 and edit['worker']=='writer'
        assert phases['finish']['pages']['writes']>=1
        assert 'open_workspace' not in phases and 'configure_workspace' not in phases
        assert ('check_workspace' in phases)==secondary
        assert phases['session_account']['pages']['hits']>0
print('PASS repeated price edits retain the authenticated database and check each session')

with server(ROOT,journal='delete') as (master,http,owner,_):
    path,tenant=secondary_workspace(master,http,owner)
    owner['Content-Type']='application/json'
    # SQLite accepts zero as a valid integer primary key. Use that value
    # on the test account throughout the file and revision checks below.
    master.executescript("""
        BEGIN;
        PRAGMA defer_foreign_keys=ON;
        UPDATE sessions SET account=0 WHERE account IN (SELECT id FROM accounts WHERE super=0);
        UPDATE ai_settings SET account=0 WHERE account IN (SELECT id FROM accounts WHERE super=0);
        UPDATE accounts SET id=0 WHERE super=0;
        COMMIT;
    """)
    assert not master.execute('PRAGMA foreign_key_check').fetchall()
    populate(master,4,'empty')
    with closing(sqlite3.connect(path,isolation_level=None)) as other:
        populate(other,4,'empty')
        def change(who,version,cost,status):
            payload=json.dumps(dict(version=version,pricesOnly=True,changes={'000000000':dict(who='',cost=cost,currency='BYN')}))
            http.request('PUT','/api/state',payload,who)
            stats,_=result(http,perf_counter())
            assert stats['status']==status,stats
            return stats['details']
        assert 'open_workspace' in change(tenant,1,100,200)
        other.execute('UPDATE shipment SET version=version+1')
        conflict=change(tenant,2,101,409)
        assert 'check_workspace' in conflict and 'apply_orders' not in conflict
        assert 'workspace' not in change({**owner,'X-Cargo-Space':tenant['X-Cargo-Space']},3,103,403)
        assert 'close_workspace' in change(owner,1,200,200)
        assert 'open_workspace' in change(tenant,3,102,200)
        assert master.execute('SELECT cost FROM orders WHERE position=1').fetchone()==(200,)
        assert other.execute('SELECT cost FROM orders WHERE position=1').fetchone()==(102,)
    if sys.platform!='win32':
        moved=path.rename(path.with_suffix('.moved'))
        try:
            missing=change(tenant,4,103,503)
            assert 'check_workspace' in missing and 'close_workspace' in missing and 'update_state' not in missing
        finally:moved.rename(path)
        assert 'open_workspace' in change(tenant,4,104,200)
    master.execute('DELETE FROM sessions')
    assert 'workspace' not in change(tenant,5,105,401)
print('PASS repeated edits check workspace ownership, file identity, external revisions and revocation')
for journal in ('delete','wal'):
    with server(ROOT,journal=journal) as (master,http,owner,_):
        path,headers=secondary_workspace(master,http,owner)
        headers['X-Cargo-State']='rows-v1'
        def tenant_read(action='state',extra=None):
            http.request('GET','/api/'+action,headers={**headers,**(extra or {})})
            return result(http,perf_counter())
        def tenant_snapshot(title,refresh,granted):
            for action in ('state','pdd'):
                seen=set()
                for _ in range(4):
                    stats,body=tenant_read(action)
                    assert stats['status']==200,stats['status']
                    assert 'workspace_version' in stats['details'],stats['phases']
                    if stats['worker'] in seen:
                        assert 'reuse_'+action in stats['phases'] and 'read_'+action not in stats['phases']
                    seen.add(stats['worker'])
                    if action=='state':
                        assert body['orders'][0][2]==title and body['account']['granted']==granted
                        assert body['account']['space']==headers['X-Cargo-Space']
                    else:assert body['000000000']['refresh'] is refresh
        with closing(sqlite3.connect(path,isolation_level=None)) as other:
            populate(other,4,'empty')
            tenant_snapshot('Test',True,False)
            # The extension reads only this workspace. The page additionally
            # includes the latest public fields from the account database.
            master.execute("UPDATE shipment SET version=version+1")
            page_stats,_=tenant_read()
            assert {'check_account','reuse_state'}<=page_stats['phases'].keys()
            assert 'reuse_pdd' in tenant_read('pdd')[0]['phases']
            master.execute("UPDATE accounts SET granted=1 WHERE super=0")
            assert 'reuse_pdd' in tenant_read('pdd')[0]['phases']
            page_stats,page_data=tenant_read()
            assert {'check_account','invalidate_account','read_state'}<=page_stats['phases'].keys()
            invalidated=page_stats['details']['invalidate_account']
            assert 'invalidate_account,' in (ROOT/invalidated['file']).read_text().splitlines()[invalidated['line']-1]
            assert page_data['account']['granted'] and not page_data['account']['aiReady']
            tenant_snapshot('Test',True,True)
            master.execute("UPDATE accounts SET login='renamed' WHERE super=0")
            assert tenant_read()[1]['account']['login']=='renamed'
            master.execute("""INSERT OR REPLACE INTO ai_settings(account,endpoint,model,prompt,secret,shared)
                SELECT id,'https://example.org/model','@cf/qwen/qwen3.8-27b','Test',zeroblob(4),0
                FROM accounts WHERE super=1""")
            profile=tenant_read()[1]['account']
            assert profile['aiReady'] and profile['aiBatchSize']==50
            master.execute("UPDATE ai_settings SET model='test' WHERE shared=0")
            assert tenant_read()[1]['account']['aiBatchSize']==128
            master.execute("UPDATE accounts SET granted=0 WHERE super=0")
            profile=tenant_read()[1]['account']
            assert not profile['granted'] and not profile['aiReady'] and 'aiBatchSize' not in profile
            master.execute("UPDATE accounts SET granted=1 WHERE super=0")
            other.executescript("""
                BEGIN;
                UPDATE orders SET title='Вторая база' WHERE id='000000000';
                INSERT INTO pdd_details(order_id,stage) VALUES('000000000','signed');
                COMMIT;
            """)
            tenant_snapshot('Вторая база',False,True)
            other.execute('BEGIN EXCLUSIVE')
            try:
                other.execute("UPDATE orders SET title='Pending'")
                stats,body=tenant_read()
                if journal=='wal':
                    assert stats['status']==200 and body['orders'][0][2]=='Вторая база'
                else:assert stats['status']==503 and 'reuse_state' not in stats['phases']
            finally:other.rollback()
        if journal=='delete' and sys.platform!='win32':
            # A disappeared workspace must never return the previous file's data.
            moved=path.rename(path.with_suffix('.moved'))
            try:
                stats,_=tenant_read()
                assert stats['status']==503 and 'reuse_state' not in stats['phases']
            finally:moved.rename(path)
        for action in ('state','pdd'):
            stats,_=tenant_read(action,{'X-Cargo-Space':owner['X-Cargo-Space']})
            assert stats['status']==403 and 'reuse_'+action not in stats['phases']
        master.execute('DELETE FROM sessions')
        stats,_=tenant_read()
        assert stats['status']==401 and 'reuse_state' not in stats['phases']
print('PASS secondary snapshots, independent data and account changes, locks and missing files')

# Warm both encodings and both endpoints on the same tenant reader. A
# sync request between a grant and a page read must not consume the change.
with server(ROOT,origin='https://cargo.test') as (master,http,owner,_):
    path,tenant=secondary_workspace(master,http,owner)
    tenant['X-Cargo-State']=owner['X-Cargo-State']='rows-v1'
    with closing(sqlite3.connect(path,isolation_level=None)) as other:
        populate(master,600,'empty')
        populate(other,500,'empty')
        get_encoded(http,owner,'state','identity')
        initial,st=get_encoded(http,tenant,'state','identity')
        reader=st['session_account']['worker']
        packed,_=get_encoded(http,tenant,'state','zstd',True)
        plan,st=get_encoded(http,tenant,'pdd','zstd',True)
        assert st['session_account']['worker']==reader
        master.execute("UPDATE accounts SET granted=1 WHERE super=0")
        same,sync=get_encoded(http,tenant,'pdd','zstd',True)
        assert plan==same and 'reuse_zstd' in sync
        updated,st=get_encoded(http,tenant,'state','zstd',True)
        assert packed!=updated and {'check_account','invalidate_account','read_state'}<=st.keys()
        plain,st=get_encoded(http,tenant,'state','identity')
        assert 'reuse_state' in st
        raw=create_string_buffer(len(plain))
        assert decompress(raw,len(raw),updated,len(updated))==len(plain) and raw.raw==plain
        expected=json.loads(initial)
        expected['account']['granted']=True
        assert json.loads(plain)==expected
        # A failed account lookup must not publish the previous snapshot
        # or cache a guess that the provider is unavailable.
        master.execute('ALTER TABLE ai_settings RENAME TO unavailable_settings')
        http.request('GET','/api/state',headers={**tenant,'Accept-Encoding':'zstd'})
        failed,_=result(http,perf_counter())
        assert failed['status']==500 and 'check_account' in failed['phases'] and 'reuse_zstd' not in failed['phases']
        master.execute('ALTER TABLE unavailable_settings RENAME TO ai_settings')
        restored,st=get_encoded(http,tenant,'state','zstd',True)
        assert restored==updated and {'check_account','reuse_zstd'}<=st.keys()
        other.execute("UPDATE orders SET title='Other' WHERE position=1")
        assert 'read_pdd' in get_encoded(http,tenant,'pdd','zstd',True)[1]
        assert 'read_state' in get_encoded(http,tenant,'state','identity')[1]
print('PASS account and data invalidation across two encodings on the same worker')

with server(ROOT) as (db,http,headers,child),ExitStack() as stack:
    headers['Content-Type']='application/json'
    populate(db,120,'empty')
    version=db.execute('SELECT version FROM shipment').fetchone()[0]
    key='000000000'
    change=json.dumps(dict(version=version,pricesOnly=True,changes={key:dict(who='',cost=1042,currency='BYN')}))
    connections=[stack.enter_context(closing(HTTPConnection(http.host,http.port,timeout=10))) for _ in range(33)]
    db.execute('BEGIN IMMEDIATE')
    try:
        for conn in connections:conn.request('PUT','/api/state',change,headers)
        ready,_,_=select([c.sock for c in connections],[],[],3)
        assert len(ready)==1,'Expected one overflow response while the writer was busy'
        overflow=next(c for c in connections if c.sock==ready[0])
        response=overflow.getresponse()
        assert response.status==503
        denied=attribution(response.headers.get_all('Server-Timing',[]))['details']['queue_rejected']
        assert denied['worker']=='network'
        assert 'work' not in denied
        backlog=denied['backlog']
        assert backlog['requestId']>backlog['active']['writer']>0
        assert backlog['active']['reader1'] is backlog['active']['reader2'] is None
        assert backlog['reason']=='requests' and backlog['lane']=='write'
        assert backlog['waiting']+backlog['running']==backlog['inFlight']==32
        assert backlog['inputBytes']==32*len(change)
        assert backlog['requestBytes']==len(change)
        response.read()
        connections.remove(overflow)
        http.request('GET','/api/health',headers=headers)
        assert json.load(http.getresponse())['service']=='cargo-xxl'
        # All 32 accepted jobs must still return a response on shutdown.
        child.terminate()
    finally:
        db.execute('ROLLBACK')
    statuses=[]
    ahead=[]
    for conn in connections:
        response=conn.getresponse()
        queued=attribution(response.headers.get_all('Server-Timing',[]))['details']['queue']['backlog']
        assert queued['lane']=='write' and queued['running'] in (0,1)
        assert queued['inputBytes']==len(change)*queued['inFlight']
        ahead.append(queued['waiting']+queued['running'])
        response.read()
        statuses.append(response.status)
    assert sorted(ahead)==list(range(32)),ahead
    assert statuses.count(200)==1 and statuses.count(409)==31,statuses
    assert child.wait(timeout=5)==0
    assert db.execute('SELECT version FROM shipment').fetchone()==(version+1,)
    print('PASS bounded queue, health during saturation and shutdown with one committed revision')

with server(ROOT) as (db,http,headers,_),ExitStack() as stack:
    headers['Content-Type']='application/json'
    # Keep one small request in the writer, then fill the remaining
    # capacity exactly. A bodyless read must still get through.
    block=32*1024*1024
    first=b'{"version":1,"rows":[{}]}'
    writers=[stack.enter_context(closing(HTTPConnection(http.host,http.port,timeout=10))) for _ in range(3)]
    db.execute('BEGIN IMMEDIATE')
    try:
        used=0
        for i,(conn,size) in enumerate(zip(writers,(len(first),block,block-len(first)))):
            conn.request('POST','/api/orders',b'!'*size if i else first,headers)
            used+=size
            deadline=perf_counter()+1
            while True:
                http.request('GET','/api/pdd',headers=headers)
                stats,_=result(http,perf_counter())
                backlog=stats['details']['queue']['backlog']
                assert stats['status']==200 and backlog['lane']=='read'
                if backlog['inputBytes']==used:break
                assert perf_counter()<deadline,backlog
                assert not select([c.sock for c in writers[:i+1]],[],[],0)[0],'writer released too early'
            assert backlog['inFlight']==i+1
        http.request('POST','/api/ai/settings',b'{}',headers)
        stats,_=result(http,perf_counter())
        assert stats['status']==503
        rejected=stats['details']['queue_rejected']['backlog']
        assert rejected['reason']=='bytes' and rejected['lane']=='read'
        assert rejected['inputBytes']==2*block and rejected['requestBytes']==2
    finally:
        db.execute('ROLLBACK')
    for conn,code in zip(writers,(422,400,400)):
        stats,_=result(conn,perf_counter())
        assert stats['status']==code
    http.request('POST','/api/ai/settings',b'{}',headers)
    stats,_=result(http,perf_counter())
    assert stats['status']==200 and stats['details']['queue']['backlog']['inputBytes']==0
    print('PASS shared byte limit, concurrent reads at capacity and release after failed uploads')

with server(ROOT) as (db,http,headers,_):
    headers['Content-Type']='application/json'
    populate(db,120,'empty')
    version=db.execute('SELECT version FROM shipment').fetchone()[0]
    # Tab closes before headers, then partway through a reply. Run this with
    # LeakSanitizer to verify disposal of in-flight libevent requests.
    for _ in range(8):
        conn=HTTPConnection(http.host,http.port,timeout=10)
        conn.request('GET','/api/state',headers=headers)
        conn.close()
    for _ in range(4):
        conn=HTTPConnection(http.host,http.port,timeout=10)
        conn.request('GET','/api/state',headers=headers)
        with conn.getresponse() as response:
            assert response.status==200
            response.read(64)
        conn.close()
    http.request('GET','/api/state',headers=headers)
    assert json.load(http.getresponse())['version']==version
    print('PASS cancelled reads and connection reuse')

    order=dict(id='260311-000000000000123',date='2026-03-11 12:45:00',title='Clips',qty=1,
               original='Food clips',sku='Blue',tracking='',carrier='',path='images/example.jpg',
               who='',cny=608,paid=True)
    start=perf_counter()
    http.request('POST','/api/orders',json.dumps(dict(version=version,rows=[order])),headers)
    stats,body=result(http,start)
    assert stats['status']==200 and body['added']==1,stats
    assert stats['phases']['import_orders']>=stats['phases']['market_batch']
    for key in ('parse_input','release_input','import_orders'):
        assert stats['details'][key]['caller']=='private_api'
    for key in ('market_batch','check_parcels','match_payments','finish'):
        phase=stats['details'][key]
        assert phase['caller']=='import_orders' and phase['worker']=='writer'
        assert phase['pages']['writes']<=stats['details']['import_orders']['pages']['writes']
    assert stats['details']['finish']['pages']['writes']>0
    assert stats['details']['insert_order']['pages']['hits']>0
    assert 'pageCache' not in stats['details']['valid_import']
    for name in ('valid_import','insert_order','save_pdd'):
        part=stats['details'][name]
        assert part['calls']==1 and part['caller']=='import_orders' and part['worker']=='writer'
        assert part['file']=='src/store.c' and name in (ROOT/part['file']).read_text().splitlines()[part['line']-1]
    assert 'update_order' not in stats['details'] and 'market_link' not in stats['details']
    print('PASS time attributed to the order import and its batch')
    # New records can use their validated price. Updates still have to
    # verify the target and must never manufacture missing purchases.
    fresh=dict(order,id='260311-000000000000124',stage='refunded',goodsId='444')
    changed=dict(order,action='update',stage='refunded',skuId='333')
    absent=dict(changed,id='260311-000000000000125')
    other=dict(fresh,id='260311-000000000000126',goodsId='666')
    for i,expected in enumerate([dict(added=2,updated=1,skipped=1),dict(added=0,updated=0,skipped=4)]):
        body=json.dumps(dict(version=version+1+i,rows=[fresh,changed,absent,other]))
        start=perf_counter()
        http.request('POST','/api/orders',body,headers)
        stats,response=result(http,start)
        assert response==expected
        counts={key:part['calls'] for key,part in stats['details'].items() if 'calls' in part}
        assert counts==dict(valid_import=4,insert_order=2,check_order=2,save_pdd=4 if i==0 else 2)
        for key in ('insert_order','check_order','save_pdd'):
            part=stats['details'][key]
            assert part['pageCache']['beforeBytes']>0 and part['pageCache']['afterBytes']>0
            assert part['pages']['hits']>0
        for key in ('hits','misses','writes','spills'):
            consumed=sum(stats['details'][phase]['pages'][key] for phase in ('check_order','insert_order','save_pdd'))
            assert consumed<=stats['details']['import_orders']['pages'][key]
        assert sum(stats['phases'][name] for name in counts)<=stats['phases']['import_orders']+.001
    assert db.execute('SELECT order_id,goods_id,sku_id FROM pdd_details ORDER BY order_id').fetchall()==[
        (order['id'],'','333'),(fresh['id'],'444',''),(other['id'],'666','')]
    assert db.execute('SELECT count(*) FROM pdd_refunds').fetchone()==(3,)
    print('PASS mixed inserts, updates, missing purchases and replay with refund metadata')
    db.execute('UPDATE orders SET cny=NULL WHERE id=?',(other['id'],))
    partial=dict(changed,stage='signed',goodsId='123',skuId='')
    cancelled=dict(other,action='update',stage='signed',skuId='555')
    invalid=dict(fresh,action='update',stage='invalid')
    for rows,code,expected in [([partial,invalid],422,None),
                               ([partial,cancelled],200,dict(added=0,updated=1,skipped=1)),
                               ([partial,cancelled],200,dict(added=0,updated=0,skipped=2))]:
        current=db.execute('SELECT version FROM shipment').fetchone()[0]
        http.request('POST','/api/orders',json.dumps(dict(version=current,rows=rows)),headers)
        reply=http.getresponse()
        assert reply.status==code
        if expected is None:
            reply.read()
            rolled_back=attribution(reply.headers.get_all('Server-Timing',[]))['details']
            assert rolled_back['check_order']['calls']==rolled_back['save_pdd']['calls']==2
            assert 'update_order' not in rolled_back
            assert 'match_payments' not in rolled_back
            assert db.execute('SELECT version FROM shipment').fetchone()==(current,)
            assert db.execute('SELECT stage,goods_id FROM pdd_details WHERE order_id=?',(order['id'],)).fetchone()==('','')
        else:
            assert json.load(reply)==expected
    assert db.execute('SELECT stage,goods_id,sku_id FROM pdd_details ORDER BY order_id').fetchall()==[
        ('signed','123','333'),('','444',''),('','666','')]
    print('PASS preservation of omitted fields, cancelled purchases and rollback on invalid status')
    # Forced repeats, a carrier correction and actual price and product edits.
    # Missing and cancelled IDs must never count as a forced update.
    def changes(rows):
        current=db.execute('SELECT version FROM shipment').fetchone()[0]
        http.request('POST','/api/orders',json.dumps(dict(version=current,rows=rows)),headers)
        stats,body=result(http,perf_counter())
        assert stats['status']==200 and db.execute('SELECT version FROM shipment').fetchone()==(current+1,)
        return stats['details'],body
    change_phases,outcome=changes([dict(order,action='force'),dict(fresh,action='update',carrier='ZTO'),
                                  dict(other,action='force'),dict(absent,action='force')])
    assert outcome==dict(added=0,updated=2,skipped=2)
    assert change_phases['check_order']['calls']==4 and change_phases['update_shipping']['calls']==1
    assert change_phases['update_shipping']['pages']['hits']>0
    assert 'update_order' not in change_phases and 'match_payments' in change_phases
    price=dict(order,action='force',cny=780,qty=3)
    change_phases,outcome=changes([price])
    assert outcome==dict(added=0,updated=1,skipped=0)
    assert change_phases['update_price']['calls']==1 and 'update_order' not in change_phases
    assert change_phases['update_price']['pages']['hits']>0
    assert db.execute('SELECT cny,qty,title FROM orders WHERE id=?',(order['id'],)).fetchone()==(780,3,'Clips')
    full=dict(price,carrier='ZTO',tracking='TRACK888888',qty=4,cny=801)
    change_phases,outcome=changes([full])
    assert change_phases['update_order']['calls']==1 and 'update_shipping' not in change_phases
    assert change_phases['update_order']['pages']['hits']>0
    assert db.execute('SELECT cny,qty,carrier,tracking FROM orders WHERE id=?',(order['id'],)).fetchone()==(801,4,'ZTO','TRACK888888')
    unchanged,again=changes([full])
    assert again==outcome and 'update_order' not in unchanged and 'update_shipping' not in unchanged
    assert {'check_order','check_parcels','check_loads','match_payments'}<=unchanged.keys()
    assert db.execute('SELECT cny FROM orders WHERE id=?',(order['id'],)).fetchone()==(801,)
    print('PASS separate shipping and order edits, forced refresh, revision and reconciliation')
    for kind in ('new','repeat'):
        start=perf_counter()
        http.request('POST','/api/arrivals',json.dumps(dict(action='arrive',tracking='TRACK0')),headers)
        stats,body=result(http,start)
        assert stats['status']==200 and body['kind']==kind,body
        lookup=stats['details']['find_parcel']
        assert lookup['caller']=='scan_arrival' and lookup['worker']=='writer'
        assert stats['phases']['scan_arrival']>=lookup['ms'] and lookup['pages']['hits']>0
    print('PASS parcel lookup timing on first and repeated scans')

from profile_concurrency import during_import
sample=during_import(ROOT,120)
details=sample['writer']['details']
assert details['insert_group']['calls']==15 and 'insert_order' not in details
assert details['valid_import']['calls']==details['save_pdd']['calls']==120
buffer=sample['writer']['details']['prepare_input']
assert buffer['caller']=='receive_request' and buffer['worker']=='network' and buffer['ms']>=0
assert 'join_input' not in sample['writer']['details'],'consume large JSON directly from its chunks'
assert 0<sample['writer']['sendMs']<=sample['writer']['ms']+.001
memory=sample['writer']['serverMemory']
if memory:assert memory['sampledPeakBytes']>=max(memory['beforeBytes'],memory['afterBytes'])>0
assert sample['orders']==sample['added']==120 and sample['versions']==1
assert sample['protocol']=='http/1.1' and isinstance(sample['overlap'],bool)
if sys.platform=='linux':assert sample['threadUsage']['writer']['cpuMs']>0
assert sample['writer']['status']==200 and sample['writer']['worker']=='writer'
assert sample['writer']['inputBytes']>120
assert details['queue']['backlog']['requestBytes']==sample['writer']['inputBytes']
assert sample['reads'] and all(r['status']==200 and r['orders'] in (0,120) for r in sample['reads'])
assert all(r['worker'] in ('reader1','reader2') and r['startMs']<=r['endMs'] for r in sample['reads'])
assert sample['maxSessionMs']==max(r['phases']['session_account'] for r in sample['reads'])
print('PASS read latencies and complete snapshots during a real order import')
markets=during_import(ROOT,121,market=True)
assert markets['lines']==121 and markets['orders']==markets['added']==markets['detailsSaved']==151
assert markets['versions']==1 and markets['localization']==dict(stored=151,titles=151,variants=0)
assert all(r['orders'] in (0,151) and r['status']==200 for r in markets['reads'])
market_steps=markets['writer']['details']
for name,calls,owner in [('expand',121,'market_batch'),('insert_market_line',19,'market_link'),
                         ('insert_allocation',19,'market_link')]:
    step=market_steps[name]
    assert step['worker']=='writer' and step['caller']==owner and step['calls']==calls
    assert step['file']=='src/market.c' and name in (ROOT/step['file']).read_text().splitlines()[step['line']-1]
    assert step['pages']['hits']>0 and step['ms']<=market_steps[owner]['ms']+.001
assert market_steps['expand']['jsonAllocations']['calls']>0
assert market_steps['market_link']['calls']==19
assert market_steps['market_link']['selfMs']<market_steps['market_link']['ms']
assert 'expand' not in details and 'insert_allocation' not in details
print('PASS marketplace line expansion, parcel allocations and SQLite attribution')
assert 'cpuMs' not in market_steps['expand']
if sys.platform=='linux':
    detail=during_import(ROOT,121,market=True,call_cpu=True)
    batch=detail['writer']['details']
    for k in ('valid_import','expand','insert_group','market_link','insert_allocation','insert_market_line','save_pdd'):
        assert batch[k]['calls']==market_steps[k]['calls'] and 0<=batch[k]['cpuMs']<=batch[k]['ms']+.001,k
        assert batch[k]['selfCpuMs']>=0,k
    assert batch['market_link']['selfCpuMs']<batch['market_link']['cpuMs']
    assert batch['import_orders']['selfCpuMs']>=0 and batch['market_batch']['selfCpuMs']>=0
    joined=service_summary([detail])
    assert joined['workers']['writer']['profiledCpuMs']>0
    assert all(not gap['unmeasured'] for gap in joined['cpuGaps'] if gap['worker']=='writer')
    print('PASS optional thread CPU accounting for repeated and nested order import phases')
from profile_concurrency import market_row,import_payload
def shop_import(http,headers):
    headers['Content-Type']='application/json'
    def submit(version,rows,expected=200):
        http.request('POST','/api/orders',json.dumps(dict(version=version,rows=rows)),headers)
        stats,ack=result(http,perf_counter())
        assert stats['status']==expected
        return stats['details'],ack
    submit(1,[market_row(1)])
    return submit

with server(ROOT) as (db,http,headers,_):
    submit=shop_import(http,headers)
    one,four,eight=[market_row(i)['id'] for i in (1,4,8)]
    submit(2,[market_row(4),market_row(8)])
    headers['X-Cargo-State']='rows-v1'
    def catalog():
        http.request('GET','/api/state',headers=headers)
        stats,data=result(http,perf_counter())
        assert stats['status']==200
        phases=stats['details']
        parts=[phases[name] for name in ('select_market_details','pack_market_details','copy_market_details')]
        assert all(p['caller']=='read_market_details' and p['worker']==stats['worker'] for p in parts)
        assert sum(p['ms'] for p in parts)<=phases['read_market_details']['ms']+.002
        # All three commercial lines reach C, even if a line has no
        # surviving boxes and is skipped when assembling the response.
        assert parts[0]['rows']==parts[1]['rows']==3
        assert parts[0]['sqlite']['vmSteps']>3 and all('sqlite' not in p for p in parts[1:])
        assert 'rows' not in parts[2]
        return data['marketDetails']
    label='商品 "А"\n\\ 橙'
    db.execute('UPDATE market_lines SET account=? WHERE id=?',(label,four))
    db.execute('UPDATE orders SET cny=NULL WHERE id IN (?,?)',(one,eight))
    assert catalog()==[[four,'taobao',label,'4','4',[None,four+'-2']],
                       [eight,'dewu','second','8','8',[eight+'-2']]]
    db.execute('UPDATE orders SET cny=NULL')
    assert catalog()==[]
    db.execute("INSERT INTO manual_items VALUES(?,'demo','store','ref','product')",(one,))
    assert catalog()==[[one,'taobao','first','1','1',[None]]]
    db.execute("UPDATE market_lines SET account=CAST(X'FF' AS TEXT) WHERE id=?",(one,))
    http.request('GET','/api/state',headers=headers)
    broken=http.getresponse()
    broken.read()
    assert broken.status==500
    print('PASS market metadata escaping, missing first box, manual exception and empty catalog')

# A large catalog with scattered line IDs. Unrelated delivery and payment
# reads must not keep the extra pages after the catalog has been built.
with server(ROOT) as (db,http,headers,_):
    n=40000
    db.executescript(f"""
        BEGIN;
        WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<{n})
        INSERT INTO orders(id,ordered_at,cny,tracking,title,variant,original,sku,qty,carrier,image_path)
        SELECT 'tb-'||printf('%08x%024x',(i*62773)%900001,i),'2025-01-03',1,'','Test','','a','',1,'','a.jpg' FROM seq;
        INSERT INTO market_lines SELECT id,'taobao','test',position,position FROM orders ORDER BY position;
        INSERT INTO market_allocations SELECT id,id,1 FROM orders ORDER BY position;
        COMMIT;
    """)
    http.request('GET','/api/state',headers={**headers,'X-Cargo-State':'rows-v1'})
    stats,body=result(http,perf_counter())
    assert stats['status']==200 and len(body['marketDetails'])==n
    step=stats['details']['select_market_details']
    assert step['pages']['misses']<n//8,step
    assert stats['details']['snapshot']['pageCache']['afterBytes']<step['pageCache']['afterBytes']
    print('PASS large catalog uses a temporary page cache and restores the previous size')
    del body

with server(ROOT) as (db,http,headers,_):
    bulk_shop=shop_import(http,headers)
    rows=[market_row(i) for i in range(1,822)]
    # Existing first order, translated boxes 64/65 and a two-order tail.
    rows[0].update(stage='invalid',title='Ignored')
    rows[51].update(translation=dict(variant='Апельсин'),who='Анна')
    bulk_shop(2,[*rows[:-1],dict(rows[-1],stage='invalid')],422)
    assert db.execute('SELECT version FROM shipment').fetchone()==(2,)
    for table in ('market_lines','market_allocations','orders','order_localization','pdd_details'):
        assert db.execute(f'SELECT count(*) FROM {table}').fetchone()==(1,)
    steps,ack=bulk_shop(2,rows)
    assert ack==dict(added=1025,skipped=1,updated=0)
    assert steps['insert_group']['calls']==steps['insert_details']['calls']==32
    assert steps['inserted_ids']['calls']==1 and steps['insert_order']['calls']==2
    assert db.execute("""SELECT o.position,o.who,o.variant,o.qty,o.cny,l.variant_ru,d.sku_id
        FROM orders o JOIN order_localization l ON l.order_id=o.id JOIN pdd_details d ON d.order_id=o.id
        WHERE position IN (64,65) ORDER BY position""").fetchall()==[
        (64,'Анна','Апельсин',1,1330,1,'52'),(65,'Анна','Апельсин',2,2661,1,'52')]
    assert db.execute('SELECT count(*) FROM pdd_details').fetchone()==(1026,)
    assert db.execute('SELECT count(*) FROM market_allocations').fetchone()==(1026,)
    print('PASS large marketplace groups, inherited translation, duplicate, tail and atomic rollback')
with server(ROOT) as (db,http,headers,_):
    submit=shop_import(http,headers)
    boxes=[dict(tracking=f'BOX{i:05d}',qty=1,carrier='顺丰') for i in range(101)]
    row=dict(market_row(4),qty=100,cny=10001,parcels=boxes[:100])
    submit(2,[dict(row,qty=101,parcels=boxes)],422)
    assert submit(2,[row])[1]==dict(added=100,updated=0,skipped=0)
    change=dict(row,tracking='',stage='signed',action='update')
    del change['parcels']
    assert submit(3,[change])[1]==dict(added=0,updated=100,skipped=0)
    assert db.execute("""SELECT count(*),sum(cny),sum(qty) FROM orders o
        JOIN pdd_details d ON d.order_id=o.id WHERE d.stage='signed' AND carrier='顺丰'""").fetchone()==(100,10001,100)
    print('PASS 100 stored boxes, omitted composition, Unicode carrier and cumulative rounding')
with server(ROOT) as (db,http,headers,_):
    multi_shop=shop_import(http,headers)
    # One pre-existing line and one PDD order. The translated purchase
    # straddles the group boundary and the next split is in one group.
    pdd=json.loads(import_payload(1,1,metadata=True))['rows'][0]
    rows=[market_row(i) if i else pdd for i in (1,2,3,0,5,6,7,4,9,10,11,8,13,14)]
    rows[0].update(stage='invalid',title='Ignored')
    rows[7].update(translation=dict(variant='Апельсин'),who='Анна')
    for bad in ([*rows[:-1],dict(rows[-1],stage='invalid')],[*rows,rows[7]],
                [*rows,dict(market_row(15),tracking=rows[1]['tracking'])]):
        multi_shop(2,bad,422)
        assert db.execute('SELECT version FROM shipment').fetchone()==(2,)
        for table in ('market_lines','market_allocations','orders','order_localization','pdd_details'):
            assert db.execute(f'SELECT count(*) FROM {table}').fetchone()==(1,)
        assert not db.execute('SELECT 1 FROM pdd_refunds').fetchone()
    steps,ack=multi_shop(2,rows)
    assert ack==dict(added=15,updated=0,skipped=1)
    assert steps['insert_group']['calls']==steps['insert_details']['calls']==2
    assert steps['inserted_ids']['calls']==1 and steps['apply_translation']['calls']==2
    assert db.execute("""SELECT who,title,variant,title_ru,variant_ru,cny FROM orders o
        JOIN order_localization l ON l.order_id=o.id WHERE o.position IN (8,9) ORDER BY o.position""").fetchall()==[
        ('Анна','Товар','Апельсин',1,1,price) for price in (1330,2661)]
    assert db.execute('SELECT title FROM orders WHERE position=1').fetchone()==('Товар',)
    assert db.execute('SELECT order_id FROM pdd_refunds').fetchall()==[(market_row(10)['id'],)]
    steps,ack=multi_shop(3,rows)
    assert 'market_link' not in steps and ack==dict(added=0,updated=0,skipped=14)
    assert db.execute('SELECT version FROM shipment').fetchone()==(3,)
    # A group with only later boxes must not reuse a previous line binding.
    many=dict(market_row(16),qty=21,cny=2100,
              parcels=[dict(tracking=f'BOX{i:05d}',qty=1,carrier='ZTO') for i in range(21)])
    steps,ack=multi_shop(3,[many])
    assert ack==dict(added=21,updated=0,skipped=0)
    assert steps['insert_market_line']['calls']==1 and steps['insert_allocation']['calls']==3
    assert db.execute("""SELECT a.part,o.tracking,o.qty,o.cny FROM orders o
        JOIN market_allocations a ON a.order_id=o.id WHERE a.line=? ORDER BY o.position""",
        (many['id'],)).fetchall()==[(i+1,f'BOX{i:05d}',1,100) for i in range(21)]
    # A later split can have the same visible text but different protection.
    # Copy both explicit flags even for Latin text and original variants.
    original=dict(market_row(17),title='Brand',sku='Blue',qty=2)
    multi_shop(4,[dict(original,translation=dict(variant='Blue'))])
    pieces=[dict(tracking=original['tracking']+suffix,carrier='ZTO',qty=1) for suffix in ('','B')]
    steps,ack=multi_shop(5,[dict(original,action='update',parcels=pieces)])
    assert ack['added']==1
    assert db.execute("""SELECT o.title,o.variant,l.title_ru,l.variant_ru FROM orders o
        LEFT JOIN order_localization l ON o.id=l.order_id
        WHERE o.id IN (?,?)""",(original['id'],original['id']+'-2')).fetchall()==[('Brand','Blue',1,1)]*2
print('PASS grouped multi-market purchases, translated split, replay and rollback')
def market_snapshot(compact):
    with server(ROOT) as (db,http,headers,_):
        headers['Content-Type']='application/json'
        columns=('date id title original sku carrier tracking path who qty cny paid action stage goodsId skuId '
                 'translation market account orderId lineId parcels').split()
        def pack(row):return [row.get(k) for k in columns] if compact else row
        def submit(version,rows,code=200,fmt='market-v1' if compact else None):
            payload=dict(version=version,rows=rows)
            if fmt:payload['rowFormat']=fmt
            http.request('POST','/api/orders',json.dumps(payload),headers)
            stats,ack=result(http,perf_counter())
            assert stats['status']==code,(code,stats['status'])
            return ack
        rows=[market_row(i) for i in range(1,17)]
        rows[3].update(translation=dict(variant='Апельсин'),who='Анна')
        batch=[pack(r) for r in rows]
        if compact:
            for fmt in (None,'pdd-v1','market-v2'):
                submit(1,batch,422,fmt)
            for bad in (rows[-1],None,batch[-1][:-1],batch[-1]+[2],
                        *(pack(dict(rows[-1],**field)) for field in [
                            dict(id='tb-'+'1'*32),dict(account='other'),dict(market=None),dict(lineId=5),
                            dict(orderId=''),dict(qty=1.5),dict(paid=1),dict(parcels=[batch[0]]),
                            dict(translation=False),dict(action='delete'),dict(path='https://invalid.test/a.jpg')])):
                submit(1,[*batch[:-1],bad],422)
                assert db.execute('SELECT version,(SELECT count(*) FROM orders) FROM shipment').fetchone()==(1,0)
        assert submit(1,batch)==dict(added=20,updated=0,skipped=0)
        assert submit(2,batch)==dict(added=0,updated=0,skipped=16)
        # A subsequent page can omit logistics. Reuse the two stored boxes.
        update=dict(rows[3],action='update',tracking='',cny=4012,stage='signed')
        del update['parcels'],update['translation']
        assert submit(2,[pack(update)])['updated']==2
        extra=dict(rows[0],action='update',qty=2,parcels=[
            dict(tracking=rows[0]['tracking']+suffix,carrier='ZTO',qty=1) for suffix in ('','B')])
        assert submit(3,[pack(extra)])['added']==1
        snapshots=[]
        for path in ('/api/state','/api/pdd'):
            http.request('GET',path,headers=headers)
            stats,data=result(http,perf_counter())
            assert stats['status']==200
            data.pop('account',None)
            snapshots.append(data)
        return snapshots
assert market_snapshot(False)==market_snapshot(True)
print('PASS compact market import, strict shape, updates, translations, replay and rollback')
with server(ROOT) as (db,http,headers,_):
    headers['Content-Type']='application/json'
    def revise(rows,code=200):
        version=db.execute('SELECT version FROM shipment').fetchone()[0]
        http.request('POST','/api/orders',json.dumps(dict(version=version,rows=rows)),headers)
        stats,ack=result(http,perf_counter())
        assert stats['status']==code,(stats['status'],code)
        if code!=200:assert db.execute('SELECT version FROM shipment').fetchone()==(version,)
        return stats['details'],ack
    one,two=market_row(1),market_row(4)
    _,ack=revise([one,two])
    assert ack['added']==3
    # A lock on the second box protects the entire purchase.
    db.execute('UPDATE orders SET grams=1 WHERE position=3')
    db.execute("INSERT INTO parcel_statuses VALUES(?,'transit')",(one['tracking'],))
    for row in (one,two):row.update(action='update',stage='signed')
    phases,ack=revise([one,two])
    assert 'check_market_locks' not in phases and ack['updated']==3
    # Equal quantity on the first box alone never permits collapsing a split.
    missing=dict(two,qty=1)
    del missing['parcels']
    revise([missing],422)
    revise([dict(missing,tracking='')],422)
    revise([dict(one,cny=0)],422)
    revise([dict(one,carrier=None)],422)
    changed=[dict(part,qty=3-part['qty']) for part in two['parcels']]
    for row in [dict(one,qty=2),dict(one,tracking='OTHER01'),dict(two,parcels=changed)]:
        phases,_=revise([row],422)
        lock=phases['check_market_locks']
        assert lock['caller']=='expand' and lock['calls']==1 and lock['pages']['hits']>0
    assert db.execute('SELECT qty FROM orders ORDER BY position').fetchall()==[(1,),(1,),(2,)]
    db.execute('UPDATE orders SET grams=NULL')
    db.execute('DELETE FROM parcel_statuses')
    phases,ack=revise([dict(one,tracking='OTHER01'),dict(two,parcels=changed)])
    assert phases['check_market_locks']['calls']==2 and ack['updated']==3
    assert db.execute('SELECT qty FROM orders ORDER BY position').fetchall()==[(1,),(2,),(1,)]
print('PASS marketplace locks checked for altered tracks and quantities across all surviving boxes')
shared=during_import(ROOT,241,market=True,shared=True)
assert shared['lines']==241 and shared['orders']==301 and shared['tracks']==181
assert shared['writer']['details']['check_parcels']['pages']['hits']>0
assert all(r['orders'] in (0,301) for r in shared['reads'])
print('PASS purchases sharing tracking numbers within marketplace accounts')
market_packed=during_import(ROOT,241,market=True,shared=True,compact=True)
assert market_packed['rowFormat']=='market-v1' and market_packed['tracks']==shared['tracks']
assert market_packed['writer']['inputBytes']<shared['writer']['inputBytes']
for phase in ('parse_input','expand'):
    assert (market_packed['writer']['details'][phase]['jsonAllocations']['calls']
            <shared['writer']['details'][phase]['jsonAllocations']['calls'])
print('PASS smaller marketplace payloads and fewer JSON allocations for split lines')
packed=during_import(ROOT,120,compact=True)
assert packed['rowFormat']=='pdd-v1' and sample['rowFormat']=='objects'
for run in (packed,sample):
    phases=run['writer']['details']
    assert phases['parse_input']['worker']=='writer'
    assert phases['parse_input']['jsonAllocations']['calls']>120
    assert phases['parse_input']['jsonAllocations']['bytes']>run['writer']['inputBytes']
    assert phases['import_orders']['jsonAllocations']['calls']>0
    assert not any('jsonAllocations' in phases[name] for name in ('queue','insert_group','prepare_input','release_input'))
    assert all('jsonAllocations' not in r['details']['session_account'] for r in run['reads'])
for k in ('calls','bytes'):
    assert packed['writer']['details']['parse_input']['jsonAllocations'][k]<details['parse_input']['jsonAllocations'][k]
assert packed['writer']['inputBytes']<sample['writer']['inputBytes']
assert packed['writer']['details']['queue']['backlog']['requestBytes']==packed['writer']['inputBytes']
assert packed['writer']['details']['insert_group']['calls']==15
localized=during_import(ROOT,120,compact=True,translated=True,metadata=True)
assert localized['localization']==dict(stored=120,titles=120,variants=120)
for plain in (sample,packed):
    assert plain['localization']==dict(stored=0,titles=0,variants=0)
assert localized['translations']==120 and sample['translations']==packed['translations']==0
assert localized['detailsSaved']==120 and sample['detailsSaved']==0
assert localized['writer']['details']['insert_details']['calls']==15
assert 'insert_details' not in packed['writer']['details']
assert localized['writer']['details']['mark_translation']['calls']==120
assert 'apply_translation' not in localized['writer']['details']
shuffled=during_import(ROOT,120,compact=True,metadata=True,translated=True,shuffled=True)
assert shuffled['sequence']=='shuffled' and localized['sequence']=='ascending'
assert shuffled['detailsSaved']==shuffled['added']==120
assert shuffled['writer']['inputBytes']==localized['writer']['inputBytes']
counters=shuffled['writer']['details']
for name in ('insert_group','insert_details'):
    assert counters[name]['pages']['hits']>0 and counters[name]['calls']==15
for key,total in counters['import_orders']['pages'].items():
    assert sum(counters[name]['pages'][key] for name in ('insert_group','insert_details'))<=total
assert 'pages' not in counters['valid_import']
assert '260311-' not in json.dumps(shuffled)
for existing in (60,120):
    overlap=during_import(ROOT,120,compact=True,metadata=True,translated=True,shuffled=True,existing=existing)
    assert overlap['preserved']==overlap['skipped']==existing
    assert overlap['added']==overlap['detailsSaved']==overlap['translations']==120-existing
    assert overlap['versions']==int(existing<120)
    assert all(r['orders'] in (existing,120) and r['status']==200 for r in overlap['reads'])
    phases=overlap['writer']['details']
    if existing==60:
        assert phases['inserted_ids']['calls']==15 and phases['inserted_ids']['pages']['hits']>0
    else:assert 'inserted_ids' not in phases and 'save_pdd' not in phases
print('PASS overlapping uploads retain prior orders, metadata and shipment version on replay')
for existing in (0,59,119,120):
    paid=during_import(ROOT,120,compact=True,metadata=True,shuffled=True,existing=existing,payments=True)
    assert paid['priced']==paid['added']==120-existing and paid['versions']==int(existing<120)
    assert all(r['orders'] in (existing,120) and r['status']==200 for r in paid['reads'])
    if existing<120:assert paid['writer']['details']['match_payments']['pages']['hits']>0
    assert '260311-' not in json.dumps(paid)
print('PASS payment pairing on shuffled uploads, partial overlaps, single matches and full replays')
sql_groups=('match_candidates','match_debits','match_ranks','match_exact','match_previous',
            'match_batches','match_fee','match_usd','link_payments','price_orders')
def check_matching(profile):
    phases=profile['writer']['details']
    parent=phases['match_payments']
    children=[phases[name] for name in sql_groups]
    statements_by_line={line:sql for _,line,sql in statements(ROOT,'src/reconcile.sql')}
    assert sum(p['calls'] for p in children)==len(statements_by_line)
    assert abs(sum(p['ms'] for p in children)+parent['selfMs']-parent['ms'])<.002
    for name,p in zip(sql_groups,children):
        assert p['worker']=='writer' and p['caller']=='match_payments'
        assert p['file']=='src/reconcile.sql' and p['line'] in statements_by_line
        longest=p['longestStatement']
        assert longest['line'] in statements_by_line and longest['line']>=p['line']
        assert p['ms']/p['calls']-.001<=longest['ms']<=p['ms']+.001
        assert parent['startMs']<=longest['startMs']
        assert longest['startMs']+longest['ms']<=parent['startMs']+parent['ms']+.001
        if sys.platform=='linux':assert 0<=longest['cpuMs']<=p['cpuMs']+.001
        assert p['sqlite']['vmSteps']>0 and p['pages']['hits']>=0
        if sys.platform=='linux':assert 0<=p['cpuMs']<=p['ms']+.001
    for k,total in parent['pages'].items():assert sum(p['pages'][k] for p in children)<=total
    assert statements_by_line[phases['price_orders']['line']].startswith('UPDATE orders')
    assert phases['match_ranks']['sqlite']['sorts']>=2 and phases['match_exact']['sqlite']['autoIndexRows']==0
    # CREATE INDEX can sort even when there are no rows. The window
    # functions for the three later matching rules should never sort here.
    for name in ('match_batches','match_fee','match_usd'):
        p=phases[name]
        start=list(statements_by_line).index(p['line'])
        group=list(statements_by_line.values())[start:start+p['calls']]
        assert p['sqlite']['sorts']<=sum(sql.startswith('CREATE INDEX') for sql in group)
check_matching(during_import(ROOT,120,compact=True,metadata=True,shuffled=True,payments=True))
assert not set(sql_groups).intersection(during_import(ROOT,120)['writer']['details'])
print('PASS payment SQL timing, attribution and pages during import, absent without debits')
# The two ordered lists, source tables and assignment indexes together
# exceed the default temporary pager budget. No matching table persists.
paid_large=during_import(ROOT,10000,compact=True,metadata=True,shuffled=True,payments=True)
paid_pages=paid_large['writer']['details']['match_payments']['pages']
assert paid_large['priced']==10000 and paid_large['overlap']
assert paid_pages['spills']<paid_large['orders']//20,paid_pages
assert paid_pages['misses']<paid_large['orders']//10,paid_pages
print('PASS bounded temporary page spills during concurrent order and payment import')
# Probe random index updates on a working set larger than SQLite's default
# cache. A spill followed by a miss rewrites the same page during the batch.
large=during_import(ROOT,24000,compact=True,metadata=True,shuffled=True)
writer=large['writer']['details']
for name in ('insert_group','insert_details'):
    assert writer[name]['pages']['misses']<large['orders']//8,writer[name]['pages']
assert large['added']==large['detailsSaved']==large['orders']
assert all(r['orders'] in (0,large['orders']) for r in large['reads'])
print('PASS shuffled imports, grouped page counters and complete sync reads')
market_large=during_import(ROOT,19200,market=True)
market_pages=market_large['writer']['details']['import_orders']['pages']
assert market_large['orders']==market_large['detailsSaved']==24000
assert market_pages['spills']*3<market_pages['writes'],market_pages
assert market_large['overlap'] and all(r['orders'] in (0,24000) for r in market_large['reads'])
print('PASS bounded SQLite spills while linking marketplace boxes and serving extension reads')

# Looking up saved splits visits the hashed line index before the number
# of boxes is known. Count its misses separately from the subsequent edits.
market_update=during_import(ROOT,20000,market=True,compact=True,update=True)
writer=market_update['writer']['details']
assert market_update['updated']==market_update['orders']==25000
assert writer['expand']['pages']['misses']<market_update['lines']//4,writer['expand']['pages']
assert writer['import_orders']['pageCache']['afterBytes']<writer['expand']['pageCache']['afterBytes']
print('PASS bounded marketplace lookup misses and writer cache restored after refresh')

with server(ROOT) as (db,http,headers,_):
    headers['Content-Type']='application/json'
    # Force the parser to exhaust its scratch space with many small values.
    # All mixed, malformed and successful cases use the same writer.
    dense=b'['+b'"",'*70000+b'""]'
    for data,status in ((dense,400),(dense[:-1],400),(b'{"version":1,"rows":'+dense+b'}',422)):
        http.request('POST','/api/orders',data,headers)
        stats,_=result(http,perf_counter())
        assert stats['status']==status and 'release_input' in stats['details']
        usage=stats['details']['parse_input']['jsonAllocations']
        pool=usage['pool']
        assert 0<pool['calls']<usage['calls']
        assert 0<pool['usedBytes']<=pool['capacityBytes']<=64*1024**2
    small=b'{"version":1,"rows":[]}'
    http.request('POST','/api/orders',small,headers)
    stats,_=result(http,perf_counter())
    assert stats['status']==422 and 'pool' not in stats['details']['parse_input']['jsonAllocations']
    from profile_concurrency import import_payload
    for compact in (True,False):
        body=import_payload(1,1200,compact=compact,translated=True,metadata=True)
        http.request('POST','/api/orders',body,headers)
        stats,ack=result(http,perf_counter())
        assert stats['status']==(200 if compact else 409)
        if compact:assert ack['added']==1200
        usage=stats['details']['parse_input']['jsonAllocations']
        assert 0<usage['pool']['calls']<=usage['calls']
        assert 'pool' not in stats['details']['import_orders']['jsonAllocations']
    assert db.execute('SELECT count(*) FROM orders').fetchone()==(1200,)
print('PASS bounded JSON parser memory, fallback, malformed inputs and independent requests')

with server(ROOT) as (db,http,headers,_):
    headers['Content-Type']='application/json'
    row=dict(id='260311-00000000000001',date='2026-03-11 12:45:00',title='Товар 商品 📦',qty=1,
             original='Food clips',sku='Blue',tracking='TRACK1',carrier='ZTO',path='images/example.jpg',
             who='',cny=608,paid=True)
    data=json.dumps(dict(version=1,rows=[row]),ensure_ascii=False).encode()
    # Split the first multi-byte character across a read boundary.
    prefix=b' '*(65535-data.index('Т'.encode()))
    for padding in (b'',prefix):
        for invalid in (data[:-1],data+b' true',data[:-1]+b',"rows":[]}',data.replace('Т'.encode(),b'\xf4\x90\x80\x80')):
            http.request('POST','/api/orders',padding+invalid,headers)
            stats,_=result(http,perf_counter())
            assert stats['status']==400 and 'import_orders' not in stats['details']
            assert 'parse_input' in stats['details'] and 'join_input' not in stats['details']
    assert db.execute('SELECT count(*) FROM orders').fetchone()==(0,)
    http.request('POST','/api/orders',prefix+data,headers)
    stats,ack=result(http,perf_counter())
    assert stats['status']==200 and ack['added']==1
    assert db.execute('SELECT title FROM orders').fetchone()==(row['title'],)
    def submit(version,rows):
        body=json.dumps(dict(version=version,rows=rows))
        http.request('POST','/api/orders',body,headers)
        return result(http,perf_counter())
    items=[dict(row,id=f'260311-{i:014d}',tracking=f'TRACK{i}',goodsId=str(i),stage='signed',
                translation=dict(variant=f'Синий {i}')) for i in range(2,20)]
    # A late constraint error must undo the previous group, including triggers and metadata.
    for pos in (0,15,17):
        invalid=items.copy()
        invalid[pos]=dict(invalid[pos],stage='invalid')
        stats,_=submit(2,invalid)
        assert stats['status']==422 and 'match_payments' not in stats['details']
        assert db.execute('SELECT version FROM shipment').fetchone()==(2,)
        for table,total in [('orders',1),('order_localization',1),('pdd_details',0)]:
            assert db.execute(f'SELECT count(*) FROM {table}').fetchone()==(total,)
    items[7]['stage']='refunded'
    batch=items.copy()
    batch.insert(1,dict(row,stage='invalid')) # existing ID, leave its metadata untouched
    batch.insert(3,dict(items[0],goodsId='555'))
    batch.insert(13,dict(items[0],stage='refunded'))
    stats,ack=submit(2,batch)
    assert stats['status']==200 and ack==dict(added=18,updated=0,skipped=3)
    details=stats['details']
    assert details['insert_group']['calls']==2 and details['insert_order']['calls']==3
    assert details['inserted_ids']['calls']==1 and details['inserted_ids']['caller']=='import_orders'
    assert details['insert_details']['calls']==2
    assert details['mark_translation']['calls']==details['save_pdd']['calls']==18
    assert 'apply_translation' not in details
    assert db.execute('SELECT id,variant FROM orders ORDER BY position').fetchall()==[
        (row['id'],row['sku']),*((r['id'],r['translation']['variant']) for r in items)]
    assert db.execute('SELECT order_id,goods_id FROM pdd_details ORDER BY order_id').fetchall()==[
        (r['id'],r['goodsId']) for r in items]
    assert db.execute('SELECT order_id FROM pdd_refunds').fetchall()==[(items[7]['id'],)]
    stats,ack=submit(3,batch)
    assert stats['status']==200 and ack==dict(added=0,updated=0,skipped=len(batch))
    assert 'inserted_ids' not in stats['details']
    assert 'save_pdd' not in stats['details'] and db.execute('SELECT version FROM shipment').fetchone()==(3,)
    # Never turn the duplicate of a missing update into an insertion.
    missing=dict(row,id='260311-00000000000150')
    update=dict(row,action='update',stage='transit',goodsId='444')
    more=[dict(row,id=f'260311-{i:014d}') for i in range(20,40)]
    changes=[dict(missing,action='update'),*more[:9],update,*more[9:],missing]
    stats,ack=submit(3,changes)
    assert stats['status']==200 and ack==dict(added=20,updated=1,skipped=2)
    assert stats['details']['check_order']['calls']==2 and 'update_order' not in stats['details']
    assert db.execute('SELECT stage FROM pdd_details WHERE order_id=?',(row['id'],)).fetchone()==('transit',)
    assert db.execute('SELECT id FROM orders WHERE position>19 ORDER BY position').fetchall()==[(r['id'],) for r in more]
    # SQLite chooses random free rowids if the largest signed rowid exists.
    # An existing item with that position must never receive new details.
    db.execute('UPDATE orders SET position=? WHERE id=?',(2**63-1,more[0]['id']))
    extreme=[dict(row,id=f'260311-{i:014d}',skuId=str(i),stage='signed') for i in range(40,55)]
    stats,ack=submit(4,[*extreme[:2],dict(more[0],stage='invalid'),*extreme[2:]])
    assert stats['status']==200 and ack==dict(added=15,updated=0,skipped=1)
    assert 'inserted_ids' not in stats['details']
    assert db.execute("SELECT count(*) FROM pdd_details WHERE sku_id<>'' AND stage='signed'").fetchone()==(15,)
    assert not db.execute('SELECT 1 FROM pdd_details WHERE order_id=?',(more[0]['id'],)).fetchone()
print('PASS grouped inserts, conflicts, translations, refunds, replay and rollback')
print('PASS streamed JSON, split Unicode, duplicate keys, trailing input, truncation and recovery')

with server(ROOT) as (db,http,headers,_):
    headers['Content-Type']='application/json'
    def translated(version,rows,expected=200):
        http.request('POST','/api/orders',json.dumps(dict(version=version,rows=rows)),headers)
        stats,ack=result(http,perf_counter())
        assert stats['status']==expected
        return stats['details'],ack
    # Original SKU, accepted variant, expected variant protection. Even a
    # cleared translation must keep the original Cyrillic flag if there was one.
    cases=[('蓝','Blue',1),('M','M',1),('橙','Рыжий',1),('XXL','',0),('Синий','',1),
           ('','',0),('','Green',1),('Белый','White',1),('','S',1),('黑','Black',1)]
    base=dict(date='2026-03-11 12:45:00',title='Lamp',original='灯',qty=1,cny=880,paid=True,
              who='',tracking='',carrier='',path='img/test.jpg')
    orders=[dict(base,id=f'260311-{i:014d}',sku=sku,translation=dict(variant=variant))
            for i,(sku,variant,_) in enumerate(cases)]
    for bad in (None,123,'\n','X'*513):
        translated(1,[*orders[:-1],dict(orders[-1],translation={'variant':bad})],422)
        assert db.execute('SELECT version,(SELECT count(*) FROM order_localization) FROM shipment').fetchone()==(1,0)
    phases,ack=translated(1,orders)
    assert ack==dict(added=10,updated=0,skipped=0)
    assert phases['mark_translation']['calls']>=7
    assert phases['insert_group']['calls']==1 and phases['insert_order']['calls']==2
    def saved_translations():
        return db.execute('SELECT title,sku,variant,title_ru,variant_ru FROM orders o '
                          'JOIN order_localization l ON o.id=l.order_id ORDER BY position').fetchall()
    before=[('Lamp',sku,variant,1,protected) for sku,variant,protected in cases]
    assert saved_translations()==before
    _,ack=translated(2,[dict(r,translation={'variant':None}) for r in orders])
    assert ack['skipped']==10 and saved_translations()==before
    corrections=[dict(base,id=r['id'],action='force',sku='New',original='New source') for r in orders]
    _,ack=translated(2,corrections)
    assert ack['updated']==10 and saved_translations()==[
        ('Lamp','New','New' if not protected and not sku else variant,1,protected)
        for sku,variant,protected in cases]
    mixed=[('Ё','S'),('Модель','蓝'),('鞋','Размер'),('Brand','XS'),('ё','Ё'),
           ('XL я','XS ё'),('Shoes',''),('ж',''),('灯','L')]
    more=[dict(base,id=f'260311-{i:014d}',sku='',title=t,translation=dict(variant=v))
          for i,(t,v) in enumerate(mixed,100)]
    _,ack=translated(3,more)
    assert ack['added']==len(mixed)
    assert saved_translations()[10:]==[(t,'',v,1,int(bool(v))) for t,v in mixed]
print('PASS translated inserts, source changes, empty variants, invalid tails and duplicate handling')

with server(ROOT) as (db,http,headers,_):
    headers['Content-Type']='application/json'
    # One full group, one partial group, one empty group, then a short tail.
    # Reusing a bound statement must not leak IDs from an earlier group.
    rows=[dict(base,id=f'260311-{i:014d}',sku='Blue') for i in range(26)]
    for i in (*range(8),9,15,25):rows[i].update(goodsId=str(i),stage='transit')
    rows[13].update(stage='refunded')
    def save(rows):
        http.request('POST','/api/orders',json.dumps(dict(version=1,rows=rows)),headers)
        return result(http,perf_counter())
    stats,_=save([*rows[:15],dict(rows[15],stage='invalid'),*rows[16:]])
    assert stats['status']==422 and stats['details']['insert_details']['calls']==2
    for table in ('orders','pdd_details','pdd_refunds','order_localization'):
        assert db.execute(f'SELECT count(*) FROM {table}').fetchone()==(0,)
    stats,ack=save(rows)
    assert stats['status']==200 and ack==dict(added=26,updated=0,skipped=0)
    assert stats['details']['insert_group']['calls']==3 and stats['details']['insert_details']['calls']==2
    assert db.execute('SELECT order_id,goods_id,stage FROM pdd_details ORDER BY order_id').fetchall()==[
        (r['id'],r['goodsId'],'transit') for r in rows if 'goodsId' in r]
    assert db.execute('SELECT * FROM pdd_refunds').fetchall()==[(rows[13]['id'],)]
print('PASS partial detail groups, stale bindings, refunds and rollback before single inserts')

def import_snapshot(compact):
    with server(ROOT) as (db,http,headers,_):
        headers['Content-Type']='application/json'
        columns='date id title original sku carrier tracking path who qty cny paid action stage goodsId skuId translation'.split()
        def pack(row):return [row.get(k) for k in columns] if compact else row
        def submit(version,rows,code=200,**format):
            http.request('POST','/api/orders',json.dumps(dict(version=version,rows=rows,**format)),headers)
            stats,ack=result(http,perf_counter())
            assert stats['status']==code,(code,stats['status'])
            return ack
        fmt=dict(rowFormat='pdd-v1') if compact else {}
        rows=[dict(id=f'260311-{i:014d}',date='2026-03-11 12:45:00',title='Товар 商品 📦',original='蓝色',
                   sku='Blue',carrier='ZTO',tracking=f'TRACK{i}',path='img/test.jpg',who='Юлия',qty=i+1,cny=i+100,
                   paid=True,action='add',stage='signed',goodsId=str(301+i),skuId='2026',translation={'variant':'Синий'})
              for i in range(10)]
        rows[1]['stage']='refunded'
        for field in columns[12:]:del rows[0][field]
        batch=[pack(r) for r in rows]
        if compact:
            submit(1,batch,422)
            submit(1,batch,422,rowFormat='pdd-v2')
            submit(1,batch,422,rowFormat=1)
            for bad in (rows[-1],None,batch[-1][:-1],batch[-1]+[None],
                        *(pack(dict(rows[-1],**field)) for field in [
                            dict(id='tb-'+'1'*32),dict(qty=1.5),dict(cny=True),dict(paid=1),dict(original=None),
                            dict(action='delete'),dict(stage='unknown'),dict(goodsId=1),dict(skuId='a'),
                            dict(translation=False),dict(action='update')])):
                submit(1,[*batch[:-1],bad],422,**fmt)
                assert db.execute('SELECT version,(SELECT count(*) FROM orders) FROM shipment').fetchone()==(1,0)
        else:
            submit(1,[dict(rows[0],stage=None)],422)
            submit(1,[dict(rows[0],action=None)],422)
        assert submit(1,[*batch,batch[2]],**fmt)==dict(added=10,updated=0,skipped=1)
        submit(1,batch,409,**fmt)
        changes=[]
        for i,action in enumerate(('update','force')):
            updated=dict(rows[i],action=action,carrier='YT',stage='transit')
            updated.pop('translation',None)
            changes.append(pack(updated))
        ack=submit(2,changes,**fmt)
        assert ack['updated']==2
        snapshots=[]
        for path in ('/api/state','/api/pdd'):
            http.request('GET',path,headers=headers)
            stats,data=result(http,perf_counter())
            assert stats['status']==200
            data.pop('account',None)
            snapshots.append(data)
        return snapshots
assert import_snapshot(False)==import_snapshot(True)
print('PASS equivalent PDD rows, updates, refunds, translations, strict format and atomic rollback')

from profile_concurrency import read_burst
simple_sync=read_burst(ROOT,120,3,sync=True)
assert simple_sync['sync']['items']==simple_sync['sync']['refresh']==120
assert simple_sync['sync']['aliases']==simple_sync['sync']['refunded']==0
assert sum('select_sync_json' in r['phases'] for r in simple_sync['requests'])==1
sync_sql,=[r['details']['select_sync_json']['sqlite'] for r in simple_sync['requests'] if 'select_sync_json' in r['details']]
assert sync_sql['vmSteps']>120 and sync_sql['fullScanSteps']==119
assert sync_sql['sorts']==sync_sql['autoIndexRows']==0
assert all('sqlite' not in r['details']['copy_sync_json'] for r in simple_sync['requests'] if 'copy_sync_json' in r['details'])
assert sum('reuse_pdd' in r['phases'] for r in simple_sync['requests'])==2
production=read_burst(ROOT,120,3,sync=True,release=True)
assert production['executable']=='cargo' and 'workerActivity' not in production
assert production['sync']==simple_sync['sync'] and all(not r['phases'] for r in production['requests'])
print('PASS concurrent sync profile with one immutable snapshot')

# A single refund or markup must restore the complete ledger query in
# the same snapshot. Manual allocations have a separate response field.
with server(ROOT) as (db,http,headers,_):
    headers['X-Cargo-State']='rows-v1'
    full=(ROOT/'src/read-ledger.sql').read_text()
    simple=(ROOT/'src/read-plain-ledger.sql').read_text()
    def check_ledger(plain):
        complete=db.execute(full).fetchone()
        assert (complete==db.execute(simple).fetchone())==plain
        http.request('GET','/api/state',headers=headers)
        stats,data=result(http,perf_counter())
        assert stats['status']==200
        assert data['ledger']==json.loads('['+complete[0]+']')
        assert data['bankChannels']==json.loads(complete[1])
        return data
    check_ledger(True)
    db.executescript("""
        INSERT INTO orders(id,ordered_at,cny,tracking,title,variant,original,sku,qty,carrier,image_path)
            VALUES('p','2026-03-01 11:00:00',100,'T','Test','','','',1,'','');
        INSERT INTO bank_operations VALUES(4,'2026-03-01','2026-03-02',-100,-42,0,1,1,1),
            (2,'2026-03-02','2026-03-02',100,39,0,1,1,1),(3,'2026-03-01','2026-03-02',-4,-2,0,1,6,1),
            (1,'2026-03-01','2026-03-02',-2,-1,0,1,99,1);
        INSERT INTO bank_links VALUES('p',4,'exact',42);
    """)
    assert [r[0] for r in check_ledger(True)['ledger']]==[3,4,2]
    db.execute("INSERT INTO bank_markups VALUES(4,99)")
    assert check_ledger(False)['ledger'][1][9]==99
    db.executescript("DELETE FROM bank_markups; INSERT INTO pdd_refunds VALUES('p');")
    assert check_ledger(False)['ledger'][2][8]==4
    db.executescript("DELETE FROM pdd_refunds; INSERT INTO bank_credit_links VALUES(2,'p',39,1);")
    assert check_ledger(True)['creditLinks']['p'][0]['credit']==2
print('PASS compact ledger matches refund, markup and manual credit transitions')

from profile_concurrency import populate_readers
# A priced catalog can skip lookups for exceptional cases. Compare all
# columns to the full plan before and after each individual exception.
with server(ROOT) as (db,http,headers,_):
    populate_readers(db,1200,True,shuffled=True)
    headers['X-Cargo-State']='rows-v1'
    full=(ROOT/'src/read-rows.sql').read_text()
    db.executescript("""
        UPDATE orders SET title='Крепёж "商品" 📦',grams=15,cny=0 WHERE position=2;
        UPDATE pdd_details SET stage='completed' WHERE order_id=(SELECT id FROM orders WHERE position=1);
        DELETE FROM pdd_details WHERE order_id=(SELECT id FROM orders WHERE position=4);
        DELETE FROM order_localization WHERE order_id=(SELECT id FROM orders WHERE position=5);
        UPDATE loads SET status='closed',closed='2026-03-01' WHERE id=1;
    """)
    def check_priced_rows(priced):
        http.request('GET','/api/state',headers=headers)
        stats,data=result(http,perf_counter())
        assert stats['status']==200
        name='select_priced_rows' if priced else 'select_rows'
        assert stats['details'][name]['caller']=='read_rows'
        assert stats['details'][name]['sqlite']['sorts']==0
        rows,manual=db.execute(full).fetchone()
        assert data['orders']==json.loads('['+rows+']') and data['manual']==json.loads(manual)
        if priced:
            fast=(ROOT/'src/read-priced-rows.sql').read_text()
            assert db.execute(fast).fetchone()==(rows,manual)
    check_priced_rows(True)
    for change,undo in (
        ("UPDATE orders SET cny=NULL WHERE position=2","UPDATE orders SET cny=0 WHERE position=2"),
        ("INSERT INTO pdd_refunds SELECT id FROM orders WHERE position=2","DELETE FROM pdd_refunds"),
        ("INSERT INTO manual_items SELECT id,'m','店','','' FROM orders WHERE position=2","DELETE FROM manual_items"),
        ("INSERT INTO parcel_statuses SELECT tracking,'lost' FROM orders WHERE position=2","DELETE FROM parcel_statuses"),
        ("INSERT INTO parcel_arrivals(tracking) SELECT tracking FROM orders WHERE position=2","DELETE FROM parcel_arrivals"),
        ("UPDATE loads SET status='delivered',delivered='2026-03-02'","UPDATE loads SET status='closed',delivered=NULL")):
        db.execute(change)
        check_priced_rows(False)
        db.execute(undo)
        check_priced_rows(True)
print('PASS priced rows match full state across status, price, manual entry, parcel and refund changes')

# Exercise every condition of the shorter rows-v1 query independently.
# The two SQL programs must serialize the same 25 columns in position order.
with server(ROOT) as (db,http,headers,_):
    populate(db,1200,'empty')
    headers['X-Cargo-State']='rows-v1'
    full=(ROOT/'src/read-rows.sql').read_text()
    db.executescript("""
        UPDATE orders SET tracking='TRACK'||position, title='Товар "商品" 📦', grams=101,
            cost=250,currency='BYN',cny=CASE WHEN position%11<>0 THEN cny END;
        INSERT INTO pdd_details(order_id,stage,goods_id,sku_id)
            SELECT id,CASE position%5 WHEN 0 THEN 'signed' WHEN 1 THEN 'completed' ELSE 'transit' END,
                   position,position+1 FROM orders WHERE position%5<>4;
        INSERT INTO pdd_refunds SELECT id FROM orders WHERE position%7=0;
        INSERT INTO loads(id,name) VALUES(1,'First');
        INSERT INTO bank_operations VALUES(1,'2026-03-01','2026-03-02',-40,-120,0,1,1,1);
    """)
    def check_orders(simple):
        http.request('GET','/api/state',headers=headers)
        stats,data=result(http,perf_counter())
        assert stats['status']==200
        assert stats['details']['check_row_tables']['caller']=='snapshot'
        name='select_unlinked_rows' if simple else 'select_rows'
        assert stats['details'][name]['caller']=='read_rows'
        rows,manual=db.execute(full).fetchone()
        assert data['orders']==json.loads('['+rows+']') and data['manual']==json.loads(manual)
        if simple:assert db.execute((ROOT/'src/read-unlinked-rows.sql').read_text()).fetchone()==(rows,manual)
    check_orders(True)
    for sql in ("INSERT INTO load_items SELECT id,1 FROM orders WHERE position=2;",
                "INSERT INTO bank_links SELECT id,1,'exact',120 FROM orders WHERE position=2;",
                "INSERT INTO manual_items SELECT id,'manual','','','' FROM orders WHERE position=11;",
                "INSERT INTO parcel_statuses VALUES('TRACK3','lost');",
                "INSERT INTO parcel_arrivals(tracking) VALUES('TRACK3'); DELETE FROM parcel_statuses;"):
        db.executescript(sql)
        check_orders(False)
        db.executescript("DELETE FROM load_items; DELETE FROM bank_links; DELETE FROM manual_items;"
                         "DELETE FROM parcel_arrivals; DELETE FROM parcel_statuses;")
        check_orders(True)
    db.executescript("""
        UPDATE orders SET who='Owner' WHERE position IN (10,11,22);
        INSERT INTO manual_items SELECT id,'manual','','','' FROM orders WHERE position=11;
        INSERT INTO load_items SELECT id,1 FROM orders WHERE position IN (10,11,22);
    """)
    check_orders(False)
    http.request('GET','/api/state',headers=headers)
    _,data=result(http,perf_counter())
    for position in (10,11,22):
        order=data['orders'][position-1]
        assert order[11:15]+[order[24]]==([None]*5 if position==22 else ['Owner',101,250,'BYN',1])
    print('PASS unlinked rows match the complete query across refunds, prices and parcel transitions')

with server(ROOT) as (db,http,headers,_):
    a,b='tb-'+'1'*32,'dw-'+'2'*32
    legacy='"\\\nТовар'
    rows=[(a+'-2','2025-01-03'),(a,'2025-01-01'),(b+'-2','2025-02-02'),(b+'-3','2025-02-03'),
          (legacy,'20"2\n'),('é'*300,'2025-03-04'),('','')]
    db.executemany("""INSERT INTO orders(id,ordered_at,cny,tracking,title,variant,original,sku,qty,carrier,image_path)
                      VALUES(?,?,1,'','Test','','a','',1,'','a.jpg')""",rows)
    db.execute("INSERT INTO pdd_details(order_id,stage) VALUES(?,'signed')",(a,))
    db.execute('INSERT INTO pdd_refunds VALUES(?)',(b+'-2',))
    expected={key:dict(day=day,refresh=True) for key,day in rows}
    expected[b+'-2'].update(refresh=False,refunded=True)
    expected[b]=dict(day='2025-02-02',refresh=True,refunded=True)
    http.request('GET','/api/pdd',headers=headers)
    response=http.getresponse()
    assert response.status==200
    assert response.read()==json.dumps(expected,ensure_ascii=False,separators=(',',':')).encode()
    # An external edit must invalidate the snapshot even if encoding now fails.
    db.execute("UPDATE orders SET ordered_at=CAST(x'F4908080' AS TEXT) WHERE id=?",(legacy,))
    http.request('GET','/api/pdd',headers=headers)
    response=http.getresponse()
    assert response.status==500 and response.read()
print('PASS split sync order, missing first box, escaped IDs, refunds and invalid UTF-8')
sample=read_burst(ROOT,1200,4,hold_readers=True)
assert sample['holdMs']>0
assert {r['worker'] for r in sample['requests']}=={'reader1','reader2'}
assert sum('reuse_state' in r['phases'] for r in sample['requests'])==2
assert {r['worker'] for r in sample['requests'] if 'read_rows' in r['phases']}=={'reader1','reader2'}
for r in sample['requests']:
    if 'reuse_state' in r['phases']:
        assert 'read_state' not in r['phases'] and r['details']['reuse_state']['caller']=='route'
        continue
    assert r['details']['read_rows']['caller']=='snapshot'
    assert r['details']['select_unlinked_rows']['caller']==r['details']['copy_order_rows']['caller']=='read_rows'
    fetch_rows=r['details']['fetch_order_rows']
    assert fetch_rows['caller']=='read_rows' and 'jsonAllocations' not in fetch_rows
    validate=r['details']['validate_order_rows']
    assert fetch_rows['startMs']+fetch_rows['ms']<=validate['startMs']+.001
    assert validate['caller']=='read_rows' and 'jsonAllocations' not in validate
    copy=r['details']['copy_order_rows']
    assert copy['jsonAllocations']['bytes']>1200 and 'sqlite' not in validate
    assert validate['startMs']+validate['ms']<=copy['startMs']+.001
    if sys.platform=='linux':assert validate['selfCpuMs']>=0 and copy['selfCpuMs']>=0
    assert 'pageCache' not in r['details']['copy_order_rows']
    cache=r['details']['select_unlinked_rows']['pageCache']
    assert 0<cache['beforeBytes']<=cache['afterBytes']
    assert r['phases']['select_unlinked_rows']+fetch_rows['ms']+validate['ms']+copy['ms']<=r['phases']['read_rows']+.001
assert all(0<=r['startMs']<=r['endMs']<=sample['totalMs'] for r in sample['requests'])
assert len({r['bytes'] for r in sample['requests']})==1
if sys.platform=='linux':
    assert sample['serverMemory']['samples']>=2
    assert all(sample['threadUsage'][name]['cpuMs']>0 for name in ('reader1','reader2','network'))
    assert sample['threadUsage']['writer']['cpuMs']==0
print('PASS concurrent state reads, thread attribution and request intervals')
sessions=read_burst(ROOT,1200,4,two_sessions=True)
assert 'holdMs' not in sessions and sessions['protocol']=='http/1.1'
assert [r['clientSession'] for r in sessions['requests']]==[1,2,1,2]
assert all('session_account' in r['phases'] for r in sessions['requests'])
assert len({r['bytes'] for r in sessions['requests']})==1
print('PASS independent logins on one workspace without an artificial database lock')

# Separate logins need separate access checks. Identical state requests
# should leave the second worker free for the extension even on a cold read.
from profile_concurrency import second_session
with server(ROOT,journal='delete') as (db,http,headers,child),ExitStack() as stack:
    populate(db,4000,'empty')
    headers['X-Cargo-State']='rows-v1'
    other=second_session(http,headers)
    tabs=[stack.enter_context(closing(HTTPConnection(http.host,http.port,timeout=10))) for _ in range(4)]
    for tab in tabs:tab.connect()
    with hold_both_readers(db,child.pid):
        for i,tab in enumerate(tabs):tab.request('GET','/api/state',headers=other if i%2 else headers)
        http.request('GET','/api/pdd',headers=headers)
    sync,plan=result(http,perf_counter())
    reads=[result(tab,perf_counter()) for tab in tabs]
    assert sync['status']==200 and len(plan)==4000
    assert all(r['status']==200 and data==reads[0][1] for r,data in reads)
    assert sum('read_state' in r['phases'] for r,_ in reads)==1
    assert sum('reuse_state' in r['phases'] for r,_ in reads)==3
    assert all('select_session' in r['phases'] and r['worker']!=sync['worker'] for r,_ in reads)
    # A cached schedule must not confer access after logout.
    http.request('POST','/api/logout','{}',{**other,'Content-Type':'application/json'})
    assert result(http,perf_counter())[0]['status']==200
    for head,code in [(other,401),(headers,200)]:
        http.request('GET','/api/state',headers=head)
        r,data=result(http,perf_counter())
        assert r['status']==code and 'select_session' in r['phases']
        assert ('orders' in data)==(code==200)
print('PASS independent sessions share a state reader while retaining separate access checks')
varied=read_burst(ROOT,1200,4,varied=True)
shuffled=read_burst(ROOT,1200,4,varied=True,shuffled=True)
assert varied['sequence']=='ascending' and varied['idDescents']==0
assert shuffled['sequence']=='shuffled' and 400<shuffled['idDescents']<1000
assert all(r['bytes']==varied['requests'][0]['bytes'] for r in shuffled['requests'])
assert varied['varied'] and not sample['varied']
assert all(r['bytes']>2*sample['requests'][0]['bytes'] for r in varied['requests'])
assert all(r['details']['read_ledger']['ms']>0 for r in varied['requests'] if 'read_state' in r['details'])
for r in varied['requests']:
    if 'read_state' not in r['details']:continue
    details=r['details']
    assert details['copy_ledger']['caller']==details['select_ledger']['caller']=='read_ledger'
    assert sum(details[k]['ms'] for k in ('select_ledger','copy_ledger','read_credit_links'))<=details['read_ledger']['ms']+.002
assert 'Широкая' not in json.dumps(varied,ensure_ascii=False)
print('PASS varied purchases, payment history and metadata in a concurrent read profile')

weighed=read_burst(ROOT,1200,4,varied=True,shuffled=True,weighed_load=61)
assert weighed['delivery']==dict(assigned=960,weighedLoad=61,estimated=61,charge=793)
weights=[r['details'] for r in weighed['requests'] if 'read_state' in r['details']]
assert weights and all({'select_weights','build_weights','allocate_loads'}<=phases.keys() for phases in weights)
assert all(p['select_weights']['rows']==p['build_weights']['rows']==61 for p in weights)
assert all(p['select_weights']['sqlite']['vmSteps']>61 and 'sqlite' not in p['build_weights'] for p in weights)
print('PASS concurrent state profiles distinguish delivery estimates from total load membership')

with server(ROOT) as (db,http,headers,_):
    db.execute("INSERT INTO loads(id,name,gross,tare,charge) VALUES(1,'Empty',100,0,50)")
    http.request('GET','/api/state',headers={**headers,'X-Cargo-State':'rows-v1'})
    stats,empty=result(http,perf_counter())
    assert stats['status']==200 and not empty['delivery']
    assert stats['details']['select_weights']['rows']==stats['details']['build_weights']['rows']==0

# Extending the first parcel after seeing a different one must not move
# its extra kopeck to the second parcel. Test both representations.
with server(ROOT) as (db,http,headers,_):
    populate_readers(db,5,True,shuffled=True,weighed_load=4)
    db.executescript("""
        UPDATE loads SET charge=7,gross=600 WHERE id=2;
        UPDATE orders SET tracking=CASE position WHEN 2 THEN 'B' WHEN 3 THEN ' A-1 ' ELSE 'a1' END;
    """)
    keys=[key for key, in db.execute('SELECT id FROM orders WHERE position<=4 ORDER BY position')]
    for extra in ({},{'X-Cargo-State':'rows-v1'}):
        http.request('GET','/api/state',headers={**headers,**extra})
        stats,data=result(http,perf_counter())
        assert stats['status']==200
        assert data['delivery']==dict(zip(keys,[2,3,1,1],strict=True))
        assert data['estimatedGrams']==dict(zip(keys,[100,300,100,100],strict=True))
print('PASS first parcel retains rounding priority with interleaved purchases')

# Sequential IDs already have good locality. Do not retain extra pages.
ordered=read_burst(ROOT,20000,2,varied=True)
normal,=[r['details'] for r in ordered['requests'] if 'select_priced_rows' in r['details']]
assert normal['select_priced_rows']['pageCache']['afterBytes']<=normal['select_ledger']['pageCache']['beforeBytes']
assert 'restore_row_cache' not in normal
# Random order IDs repeatedly visit the same metadata index leaves.
# The working set should fit while selecting, then release the extra pages.
large=read_burst(ROOT,20000,2,varied=True,shuffled=True)
first,=[r['details'] for r in large['requests'] if 'select_priced_rows' in r['details']]
selection=first['select_priced_rows']
assert selection['pages']['misses']<20000//2,selection
assert first['select_ledger']['pageCache']['beforeBytes']<selection['pageCache']['afterBytes']
restore=first['restore_row_cache']
assert restore['caller']=='snapshot'
assert restore['pageCache']['beforeBytes']>=restore['pageCache']['afterBytes']
assert restore['pageCache']['afterBytes']<selection['pageCache']['afterBytes']
assert restore['pages']['writes']==restore['pages']['spills']==0
for details in (normal,first):
    assert details['check_row_cache']['caller']=='snapshot'
    assert details['check_row_cache']['pages']['hits']>0
assert sum('reuse_state' in r['phases'] for r in large['requests'])==1
print('PASS shuffled metadata reads release their SQLite cache before ledger encoding')

# A larger working set should not re-fetch every PDD detail from disk.
# Drain one response without retaining a second decoded catalog.
with server(ROOT) as (db,http,headers,_):
    populate_readers(db,80000,True,shuffled=True)
    http.close()
    http.request('GET','/api/state',headers={**headers,'X-Cargo-State':'rows-v1'})
    response=http.getresponse()
    assert response.status==200
    assert sum(map(len,iter(lambda:response.read(65536),b'')))>80000*300
    details=attribution(response.headers.get_all('Server-Timing'))['details']
    selection=details['select_priced_rows']
    assert selection['pages']['misses']<80000//2,selection
    assert selection['pageCache']['afterBytes']<=17*1024**2
    assert details['restore_row_cache']['pageCache']['afterBytes']<selection['pageCache']['afterBytes']
    assert details['select_ledger']['pageCache']['beforeBytes']<=3*1024**2
print('PASS bounded temporary page cache for a large shuffled catalog')

from profile_concurrency import slow_readers
slow=slow_readers(ROOT,12000,6)
assert slow['orders']==12000 and 4*1024**2<slow['bytes']<6*1024**2
assert len(slow['requests'])==6 and slow['cancelled']==1
assert all(r['firstByteMs']>0 and r['worker'] in ('reader1','reader2') for r in slow['requests'])
assert sum('reuse_state' in r['phases'] for r in slow['requests'])>=4
assert all('read_state' in r['phases'] for r in slow['updated'])
assert slow['headersMs']<=slow['totalMs']
if sys.platform=='linux':
    for name in ('network','reader1','reader2'):
        assert 0<=slow['heldThreadUsage'][name]['cpuMs']<=slow['threadUsage'][name]['cpuMs']
    assert slow['heldThreadUsage']['network']['cpuMs']>0
if slow['beforeBytes'] is not None:
    assert slow['heldBytes']>0 and slow['heldDeltaBytes']==slow['heldBytes']-slow['beforeBytes']
print('PASS slow readers, cancellation, snapshot invalidation and server memory attribution')

large=slow_readers(ROOT,26000,6)
assert large['bytes']>8*1024**2 and large['cancelled']==1
cold=set()
for r in large['requests']:
    assert 'cache_state' not in r['phases'] and 'reuse_state' not in r['phases']
    if 'share_state' in r['phases']:
        assert 'read_state' not in r['phases']
    else:
        assert r['worker'] not in cold and 'skip_state' in r['phases']
        cold.add(r['worker'])
assert 1<=len(cold)<=2
assert any('read_state' in r['phases'] for r in large['updated'])
print('PASS share oversized responses only while in flight, including cancellation and external commits')

# Local HTTP clients receive plain JSON. A response too large to retain
# can fit as a compressed copy after the previous transfer has finished.
with server(ROOT) as (db,http,headers,_):
    populate(db,1700,'empty')
    db.execute("UPDATE orders SET title=printf('%05500d',position)")
    headers.update({'X-Cargo-State':'rows-v1','Accept-Encoding':'zstd'})
    def large_local(extra=None,status=200):
        http.request('GET','/api/state',headers={**headers,**(extra or {})})
        res=http.getresponse()
        body=res.read()
        assert res.status==status and not res.getheader('Content-Encoding')
        return body,attribution(res.headers.get_all('Server-Timing',[]))['details']
    raw,cold=large_local()
    assert len(raw)>8*1024**2 and 'read_state' in cold and 'skip_state' in cold
    assert 'compress_local_state' in cold and cold['cache_zstd']['snapshot']['bytes']<8*1024**2
    again,warm=large_local()
    assert raw==again and 'decompress_zstd' in warm and 'read_state' not in warm
    assert 'compress_local_state' not in warm and 'select_session' in warm
    _,invalid=large_local({'X-Cargo-Space':'other'},403)
    assert 'decompress_zstd' not in invalid
    db.execute("UPDATE orders SET title='Обновлено' WHERE position=1")
    changed,fresh=large_local()
    assert json.loads(changed)['orders'][0][2]=='Обновлено' and 'read_state' in fresh
    assert 'compress_local_state' in fresh and 'decompress_zstd' not in fresh
    db.execute('DELETE FROM sessions')
    _,logged_out=large_local(status=401)
    assert 'decompress_zstd' not in logged_out and 'share_state' not in logged_out
    if sys.platform=='linux' and platform.libc_ver()[0]=='glibc':
        assert cold['trim_rows']['caller']==fresh['trim_rows']['caller']=='route'
        assert cold['trim_rows']['startMs']>=cold['compress_local_state']['startMs']
    assert all('trim_rows' not in phases for phases in (warm,invalid,logged_out))
print('PASS local HTTP keeps a compressed oversized snapshot within budget and checks every session')

with server(ROOT) as (db,http,headers,_),ExitStack() as stack:
    db.executescript("""
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<125000)
        INSERT INTO orders(id,ordered_at,cny,tracking,title,variant,original,sku,qty,carrier,image_path)
        SELECT printf('260311-%024d',i),'2026-03-11 12:45:00',100,'','Test','','Item','',1,'','demo.jpg' FROM n;
    """)
    pending=[]
    for i in range(5):
        client=stack.enter_context(closing(HTTPConnection(http.host,http.port,timeout=30)))
        client.request('GET','/api/pdd',headers=headers)
        reply=stack.enter_context(closing(client.getresponse()))
        assert reply.status==200 and int(reply.getheader('Content-Length'))>8*1024**2
        phases=attribution(reply.headers.get_all('Server-Timing',[]))['details']
        assert 'session_account' in phases and 'cache_pdd' not in phases
        pending.append((reply,phases))
    assert sum('share_pdd' in p for _,p in pending)>=3
    for invalid,code in [(dict(headers,**{'X-Cargo-Space':'other'}),403),(headers,401)]:
        if code==401:db.execute('DELETE FROM sessions')
        http.request('GET','/api/pdd',headers=invalid)
        stats,_=result(http,perf_counter())
        assert stats['status']==code and 'share_pdd' not in stats['details']
    pending[0][0].close()
    expected=pending[1][0].read()
    assert all(reply.read()==expected for reply,_ in pending[2:])
print('PASS in-flight extension replies are isolated across workspaces and revoked sessions')

from profile_concurrency import receive
with server(ROOT,origin='https://cargo.test') as (db,http,headers,_):
    headers['X-Cargo-State']='rows-v1'
    populate(db,45000,'empty')
    limit=8*1024**2
    sizes={}
    def snapshot(action):
        begin=perf_counter()
        http.request('GET','/api/'+action,headers=headers)
        stats,body,_=receive(http,begin)
        assert stats['status']==200
        sizes[action]=len(body)
        return stats
    # Both replies exceed their former fixed partitions. Keep the more
    # expensive full state when both responses cannot fit together.
    for action in ('pdd','state'):
        loaded=set()
        for _ in range(4):
            stats=snapshot(action)
            if stats['worker'] in loaded:
                assert 'reuse_'+action in stats['details']
                continue
            cached=stats['details']['cache_'+action]['snapshot']
            assert cached['bytes']==stats['bytes'] and cached['limitBytes']==limit
            assert cached['heldBytes'] in (0,sizes['pdd'])
            assert cached['releasedBytes']==cached['heldBytes']
            loaded.add(stats['worker'])
    assert 2*1024**2<sizes['pdd']<sizes['state']<limit<sum(sizes.values())
    stats=snapshot('pdd')
    if 'skip_pdd' in stats['details']:
        skip=stats['details']['skip_pdd']['snapshot']
        assert skip==dict(bytes=sizes['pdd'],heldBytes=sizes['state'],limitBytes=limit,releasedBytes=0)
    stats=snapshot('state')
    if stats['worker'] in loaded:assert 'reuse_state' in stats['details']
    # A new revision clears both snapshots. An oversized response is
    # served in full and leaves room for the smaller extension plan.
    db.execute("UPDATE orders SET title=printf('%060d',position)")
    for _ in range(3):
        stats=snapshot('state')
        skip=stats['details']['skip_state']['snapshot']
        assert skip==dict(bytes=sizes['state'],heldBytes=0,limitBytes=limit,releasedBytes=0)
        assert stats['bytes']>limit
    assert 'cache_pdd' in snapshot('pdd')['details']
    print('PASS shared snapshot budget, priority, invalidation and large uncached responses')
    # An oversized JSON response, then one that only just fits on its own.
    # In both cases the compressed copy can still serve other encodings.
    tight=60-(sizes['state']-limit+44999)//45000
    for width in (64,tight):
        db.execute("UPDATE orders SET title=printf('%0*d',?,position)",(width,))
        expected,details=get_encoded(http,headers,'state','identity')
        assert (len(expected)>limit)==(width!=tight)
        seen=set()
        for _ in range(4):
            packed,details=get_encoded(http,headers,'state','zstd',True)
            if sys.platform=='linux' and platform.libc_ver()[0]=='glibc':
                assert ('trim_rows' in details)==('read_state' in details and len(expected)>limit)
            worker=details['session_account']['worker']
            if worker in seen:
                assert 'reuse_zstd' in details
                continue
            seen.add(worker)
            cached=details['cache_zstd']['snapshot']
            assert cached['bytes']==len(packed) and cached['limitBytes']==limit
            assert cached['heldBytes']==cached['releasedBytes']==(len(expected) if width==tight else 0)
        restored=0
        for accept in ('identity','gzip','zstd;q=0','identity'):
            raw,details=get_encoded(http,headers,'state',accept)
            assert raw==expected
            if details['session_account']['worker'] in seen:
                assert 'decompress_zstd' in details and 'read_state' not in details
                assert 'trim_rows' not in details
                assert details['decompress_zstd']['caller']=='route'
                skipped=details['skip_state']['snapshot']
                assert skipped==dict(bytes=len(raw),heldBytes=len(packed),limitBytes=limit,releasedBytes=0)
                restored+=1
        assert restored
    print('PASS uncached and evicted JSON restored from the same authorized compressed revision')

from profile_concurrency import keepalive_profile
reused=keepalive_profile(ROOT,500,20)
assert reused['orders']==500 and len(reused['samples'])==20
if sys.platform=='linux' and Path('/proc/self/schedstat').exists():
    usage=reused['threadUsage']
    assert set(usage)=={'network','reader1','reader2','writer','writer2'}
    assert all(min(row.values())>=0 for row in usage.values())
    assert usage['network']['cpuMs']>0 and usage['network']['voluntary']>0
    assert usage['reader1']['cpuMs']+usage['reader2']['cpuMs']>0
    # Allow occasional unrelated or spurious wakeups. A read-only series
    # should never force the writer to go back to sleep on every request.
    assert usage['writer']['voluntary']<len(reused['samples']),usage
for sample in reused['samples']:
    for action in ('state','pdd'):
        read=sample[action]
        assert read['status']==200 and read['worker'] in ('reader1','reader2')
        assert read['bytes']>16384 and read['firstByteMs']>0
        assert abs(read['firstByteMs']+read['bodyMs']-read['ms'])<.002
        assert read['phases']['queue']>=0
print('PASS first response byte and remaining transfer on one persistent HTTP connection')

from profile_concurrency import workspace_profile
for release in (False,True):
    profile_pair=workspace_profile(ROOT,240,3,release=release)
    assert profile_pair['protocol']=='http/1.1' and profile_pair['orders']==[240,239]
    assert profile_pair['runs']==3
    assert set(profile_pair['medianMs'])=={'firstState','firstPdd','secondState','secondPdd'}
    if release:
        assert 'reused' not in profile_pair
        assert all(not r['details'] for s in profile_pair['samples'] for r in s.values())
        continue
    assert profile_pair['reused']==dict.fromkeys(profile_pair['medianMs'],3)
    for pair in profile_pair['samples']:
        assert pair['firstState']['worker']!=pair['secondState']['worker']
        for key in ('first','second'):assert pair[key+'State']['worker']==pair[key+'Pdd']['worker']
        for name,r in pair.items():
            assert r['status']==200
            assert 'select_session' in r['details']
            assert ('reuse_pdd' if name.endswith('Pdd') else 'reuse_state') in r['details']
            assert 'read_state' not in r['details'] and 'read_pdd' not in r['details']
            assert ('check_workspace' in r['details'])==name.startswith('second')
print('PASS alternating workspaces reuse snapshots on one HTTP/1.1 connection')

edited=workspace_profile(ROOT,240,3,edit_first=True)
assert edited['editFirst'] and edited['runs']==3
assert set(edited['medianMs'])=={'firstEdit','firstState','firstPdd','secondState','secondPdd'}
for sample in edited['samples']:
    assert sample['firstEdit']['status']==200 and 'update_state' in sample['firstEdit']['phases']
    assert all(r['status']==200 and 'select_session' in r['phases'] for r in sample.values())
    assert 'read_state' in sample['firstState']['phases']
assert edited['reused']['firstState']==0 and 'firstEdit' not in edited['reused']
assert edited['reused']['secondState']==edited['reused']['secondPdd']==3
for sample in edited['samples']:
    assert 'check_account' in sample['secondState']['phases']
    assert 'workspace_version' in sample['secondPdd']['phases']
    assert 'check_account' not in sample['secondPdd']['phases']
print('PASS changes in one workspace between pairs of page and extension reads')

with server(ROOT) as (db,http,owner,_):
    path,tenant=secondary_workspace(db,http,owner)
    def page_for(account,title=None,code=200,space=None):
        headers={'Cookie':account['Cookie'],'X-Cargo-State':'rows-v1','X-Cargo':'8777','Origin':account['Origin']}
        if space:headers['X-Cargo-Space']=space
        http.request('GET','/api/state',headers=headers)
        stats,data=result(http,perf_counter())
        assert stats['status']==code and 'select_session' in stats['details']
        if code==200:
            assert data['account']['space']==account['X-Cargo-Space']
            assert data['orders'][0][2]==title
        else:assert 'reuse_state' not in stats['details'] and 'workspace' not in stats['details']
        return stats
    with closing(sqlite3.connect(path,isolation_level=None)) as other:
        for workspace,title in ((db,'First'),(other,'Second')):
            populate(workspace,4,'empty')
            workspace.execute('UPDATE orders SET title=?',(title,))
        first=page_for(owner,'First')
        second=page_for(tenant,'Second')
        assert first['worker']!=second['worker']
        for account,title in ((owner,'First'),(tenant,'Second')):
            assert 'reuse_state' in page_for(account,title)['details']
        other.execute("UPDATE orders SET title='Changed'")
        assert 'reuse_state' in page_for(owner,'First')['details']
        assert 'read_state' in page_for(tenant,'Changed')['details']
        page_for(tenant,code=403,space=owner['X-Cargo-Space'])
        page_for(owner,code=403,space=tenant['X-Cargo-Space'])
        db.execute('DELETE FROM sessions WHERE account IN (SELECT id FROM accounts WHERE super=0)')
        page_for(tenant,code=401)
        page_for(owner,'First')
print('PASS reader selection preserves workspace isolation, external commits and session revocation')

from profile_concurrency import ocr_profile
ocr=ocr_profile(ROOT,2)
assert len(ocr['samples'])==2 and ocr['medianHealthMs']>0
for sample in ocr['samples']:
    assert sample['health']['status']==200 and len(sample['assets'])==5
    for path,asset in sample['assets'].items():
        phase=asset['details']['prepare_asset']
        assert phase['worker']=='network' and phase['caller']=='ocr_asset'
        segment=asset['details']['evbuffer_add_file_segment']
        assert segment['caller']=='prepare_asset' and segment['ms']<=phase['ms']
        assert 'queue' not in asset['phases'] and asset['bytes']==(ROOT/'public'/path).stat().st_size
        assert 0<asset['firstByteMs']<=asset['ms']<=sample['totalMs']
print('PASS concurrent OCR downloads, complete bodies and network loop attribution')

with server(ROOT) as (_,http,headers,child):
    for _ in range(10):
        with closing(HTTPConnection(http.host,http.port,timeout=10)) as conn:
            conn.request('GET','/ocr/tesseract-core-lstm.wasm')
            reply=conn.getresponse()
            assert reply.status==200 and reply.getheader('Content-Type')=='application/wasm'
            assert reply.getheader('Cache-Control')=='private, max-age=86400'
            assert reply.read(4)==b'\0asm'
            reply.close()
    http.request('GET','/ocr/unknown.js')
    response=http.getresponse()
    assert response.status==404
    response.read()
    http.request('GET','/api/health')
    assert json.load(http.getresponse())['service']=='cargo-xxl'
print('PASS cancelled OCR transfers, cache headers and public file allowlist')

from profile_concurrency import startup_profile
from time import get_clock_info
summary=startup_profile(ROOT,120,2)
assert summary['orders']==120 and len(summary['samples'])==2
assert summary['medianMs']>0
for sample in summary['samples']:
    assert 0<sample['ms']<=sample['healthMs']
    phases=sample['details']
    assert phases['main']['caller']=='process' and phases['main']['worker']=='startup'
    assert phases['main']['startMs']==0 and 0<phases['main']['ms']<=sample['ms']
    assert abs(sum(p['selfMs'] for p in phases.values())-phases['main']['ms'])<.01
    if sys.platform=='linux' and get_clock_info('perf_counter').implementation=='clock_gettime(CLOCK_MONOTONIC)':
        bounds=sample['boundary']
        assert bounds['beforeMainMs']>0 and bounds['untilBannerMs']>0
        assert abs(sample['ms']-sum(bounds.values())-phases['main']['ms'])<.001
    for key in ('load_page','open_master','configure_master','init_curl','accounts_init','ai_key_init',
                'init_store','read_state','event_base_new','evhttp_new','bind_socket','requests_start'):
        assert phases[key]['caller']=='main' and phases[key]['worker']=='startup',key
    assert phases['init_workspace']['caller']=='init_store'
    for name in ('configure_master','restore_routes'):
        site=phases[name]
        assert name+',' in (ROOT/site['file']).read_text().splitlines()[site['line']-1]
    for key in ('install_recipients','install_bank','install_loads','install_arrivals',
                'install_localization','backfill_localization','install_workspace','install_market_views'):
        part=phases[key]
        assert part['caller']=='init_workspace' and part['worker']=='startup',key
        assert part['file']=='src/store.c' and part['pages']['writes']==0
        assert 0<=part['selfMs']<=phases['init_workspace']['ms']
    assert phases['snapshot']['caller']=='read_state'
    assert phases['read_delivery']['caller']=='snapshot'
    # All items are assigned to a load with no configured gross weight.
    # The compact order rows already contain their membership.
    assert phases['read_delivery']['pages']==dict(hits=0,misses=0,writes=0,spills=0)
    assert 'allocate_loads' not in phases
    assert phases['read_rows']['caller']=='snapshot'
    assert phases['select_rows']['sqlite']['vmSteps']>120
    assert phases['prepare_rows']['caller']=='read_rows' and 'sqlite' not in phases['prepare_rows']
    assert phases['validate_order_rows']['caller']=='read_rows' and 'jsonAllocations' not in phases['validate_order_rows']
    assert phases['select_routes']['sqlite']['vmSteps']>0 and 'sqlite' not in phases['tag_routes']
    routes=phases['tag_routes']['cursor']
    assert routes['selection']=='select_routes' and routes['ms']<=phases['restore_routes']['ms']+.001
    if sys.platform=='linux':
        assert 0<=routes['cpuMs']<=phases['restore_routes']['cpuMs']+.001
        assert phases['restore_routes']['selfCpuMs']>=0
    assert phases['select_rows']['sqlite']['fullScanSteps']>=119
    assert 'sqlite' not in phases['read_rows'] and 'sqlite' not in phases['copy_order_rows']
    assert 'read_orders' not in phases and 'read_catalog' not in phases
    assert phases['read_state']['pages']['writes']==0
    assert phases['read_state']['pages']['hits']>0
    assert sum(r['selfMs'] for r in phases.values())<=sample['ms']+.01
print('PASS server startup, database validation and first health response')

def check_first_reads(summary):
    from profile_concurrency import service_summary
    for sample in summary['samples']:
        first,again=sample['firstState'],sample['repeatState']
        lookup=first['details']['select_session']['sqlite']
        assert lookup['vmSteps']>0 and lookup['fullScanSteps']==lookup['sorts']==lookup['autoIndexRows']==0
        assert again['details']['select_session']['sqlite']==lookup
        if sys.platform=='linux' and Path('/proc/self/status').exists():
            peaks=[]
            for stage in (sample,first,again):
                memory=stage['memory']
                assert 0<memory['rssBytes']<=memory['peakBytes']
                assert memory['anonymousBytes']+memory['fileBytes']+memory['sharedBytes']==memory['rssBytes']
                peaks.append(memory['peakBytes'])
            assert peaks==sorted(peaks)
        assert 0<sample['healthMs']<sample['firstStateMs']<=sample['repeatStateMs']
        assert first['status']==again['status']==200 and first['bytes']==again['bytes']>0
        assert all(r['details']['select_session']['worker'].startswith('reader') for r in (first,again))
        assert sample['details']['page_account']['caller']=='prime_reader'
        assert sample['details']['cache_snapshot']['caller']=='prime_reader'
        if sys.platform=='linux' and platform.libc_ver()[0]=='glibc':
            assert sample['details']['trim_startup']['caller']=='main'
        assert sample['details']['cache_state']['snapshot']['bytes']==first['bytes']
        assert 'reuse_state' in first['phases'] and 'read_state' not in first['phases']
        assert 'reuse_state' in again['phases'] and 'read_state' not in again['phases']
        assert 'cargo_session=' not in json.dumps(sample)
    stats=service_summary(summary['samples'])
    assert sum(w['requests'] for w in stats['workers'].values())==2*len(summary['samples'])
    assert summary['medianFirstStateMs']>=summary['medianMs']
    if summary['samples'][0]['memory']:
        from statistics import median
        for key in ('ready','firstState','repeatState'):
            points=[(s if key=='ready' else s[key])['memory'] for s in summary['samples']]
            assert summary['medianMemory'][key]=={k:median(p[k] for p in points) for k in points[0]}
check_first_reads(summary)
restart=startup_profile(ROOT,127,1,varied=True,shuffled=True,weighed_load=7)
check_first_reads(restart)
assert restart['sequence']=='shuffled' and 40<restart['samples'][0]['idDescents']<110
assert restart['samples'][0]['delivery']==dict(assigned=102,weighedLoad=7,estimated=7,charge=91)
production=startup_profile(ROOT,120,1,release=True)
assert production['executable']=='cargo' and not production['samples'][0]['phases']
assert all(not production['samples'][0][k]['details'] for k in ('firstState','repeatState'))
print('PASS first authenticated reads after restart and loaded shipment validation')

other=startup_profile(ROOT,127,1,varied=True,shuffled=True,weighed_load=7,secondary=True)
different,=other['samples']
assert other['secondary'] and different['delivery']==restart['samples'][0]['delivery']
separate,=different['secondary']
assert separate['ordinal']==1 and 'backfill_missing' in separate['phases']
assert 'backfill_localization' in different['phases']
assert {'open_workspace','select_session','read_state'}<=different['firstState']['details'].keys()
assert {'check_workspace','select_session','reuse_state'}<=different['repeatState']['details'].keys()
print('PASS first and repeat reads after restart with an independent workspace')

from profile_concurrency import startup_summary
assert startup_summary(production['samples']) is None
costs=startup_summary([different,dict(startup=different)])
assert costs['runs']==2 and costs['totalMs']==round(2*different['ms'],4)
assert abs(costs['unattributedMs']-2*(different['ms']-different['details']['main']['ms']))<.01
if 'boundary' in different:
    assert abs(sum(costs['boundary'].values())-costs['unattributedMs'])<.01
assert abs(costs['profiledMs']-2*sum(p['selfMs'] for group in (different,separate)
                                     for p in group['details'].values()))<.001
assert costs['excessMs']<.01 and costs['unattributedMs']>0
assert {row['sample'] for row in costs['workspaces']}=={0,1}
assert all(row['ordinal']==1 and row['ms']==separate['ms'] for row in costs['workspaces'])
assert all(h['worker']=='startup' and h['calls']==2 for h in costs['hotspots'])
assert all(h['example']['scope']==h['scope'] for h in costs['hotspots'])
# Two databases execute the same code. Keep their owners distinct and
# avoid charging the secondary time to accounts_init a second time.
example=attribution([
    'workspace1.install;dur=6;desc="src/store.c:5 init_secondary cpu=4 worker=startup"',
    'workspace1.init_secondary;dur=7;desc="src/accounts.c:1 accounts_init cpu=5 worker=startup"',
    'accounts_init;dur=9;desc="src/server.c:1 main cpu=6 worker=startup"',
    'install;dur=3;desc="src/store.c:5 init_secondary worker=startup"'])
rank=startup_summary([dict(example,ms=15,worker='startup')])
assert (rank['profiledMs'],rank['unattributedMs'])==(12,3)
assert [(h['scope'],h['selfMs']) for h in rank['hotspots'] if h['name']=='install']==[('secondary',6),('main',3)]
assert rank['cpuHotspots'][0]['cpuExample']==dict(scope='secondary',sample=0,ordinal=1)
assert all(h['name']!='install' or h['scope']=='secondary' for h in rank['cpuHotspots'])
print('PASS startup attribution by source and workspace with separate CPU, elapsed time and gaps')

from profile_statement import launch_server
for journal in ('wal','delete'):
    with server(ROOT,journal) as (db,http,owner,child):
        _,tenant=secondary_workspace(db,http,owner)
        _,extra_tenant=secondary_workspace(db,http,owner,'third')
        populate(db,20,'empty')
        owner.update({'X-Cargo-State':'rows-v1'})
        http.request('GET','/api/state',headers=owner)
        expected=http.getresponse().read()
        http.close()
        child.terminate()
        assert child.wait(timeout=5)==0
        path=Path(db.execute('PRAGMA database_list').fetchone()[2])
        def restarted(head,status=200,**extra):
            with closing(HTTPConnection('127.0.0.1',port,timeout=10)) as conn:
                conn.request('GET','/api/state',headers={**head,'Origin':origin,'X-Cargo-State':'rows-v1',**extra})
                stats,raw,_=receive(conn,perf_counter())
                assert stats['status']==status and 'select_session' in stats['details']
                assert stats['details']['select_session']['connectionMutex'] is False
                return stats['phases'],raw
        for action in ('owner','edit','tenant','logout'):
            launch={}
            with launch_server(ROOT,path,journal=journal,startup=launch) as (port,origin,_):
                timing_report=attribution(launch['metrics'])
                assert len(launch['metrics'])>48
                assert 'cache_state' in timing_report['phases'] and 'requests_start' in timing_report['phases']
                children=timing_report['secondary']
                assert [c['ordinal'] for c in children]==[1,2]
                for c in children:
                    details=c['details']
                    assert details['init_secondary']['caller']=='accounts_init'
                    assert details['init_store']['caller']=='init_secondary'
                    assert details['open_workspace']['caller']=='workspace'
                    assert details['backfill_localization']['worker']=='startup'
                    assert abs(c['ms']-sum(p['selfMs'] for p in details.values()))<.01
                assert timing_report['details']['init_store']['caller']=='main'
                parent=timing_report['details']['accounts_init']
                assert abs(parent['ms']-parent['selfMs']-sum(c['ms'] for c in children))<.01
                assert all(h['X-Cargo-Space'] not in str(launch['metrics']) for h in (owner,tenant,extra_tenant))
                if action=='owner':
                    assert 'reuse_state' not in restarted(owner,403,**{'X-Cargo-Space':'other'})[0]
                    phases,raw=restarted(owner)
                    assert raw==expected and 'reuse_state' in phases
                    phases,raw=restarted(owner,**{'X-Cargo-State':'other'})
                    assert 'reuse_state' not in phases and 'rowFormat' not in json.loads(raw)
                elif action=='edit':
                    # The app revision stays unchanged in an external write.
                    db.execute("UPDATE orders SET title='New' WHERE position=1")
                    phases,raw=restarted(owner)
                    assert 'read_state' in phases and json.loads(raw)['orders'][0][2]=='New'
                elif action=='tenant':
                    phases,raw=restarted(tenant)
                    doc=json.loads(raw)
                    assert 'reuse_state' not in phases and not doc['orders']
                    assert doc['account']['space']==tenant['X-Cargo-Space']
                    # The first tenant read should leave the primed owner on
                    # its original worker, including with another app's cookie.
                    phases,raw=restarted(owner,Cookie='ui=ru; '+owner['Cookie'])
                    assert 'reuse_state' in phases and json.loads(raw)['orders'][0][2]=='New'
                    assert 'reuse_state' in restarted(tenant)[0]
                else:
                    db.execute('DELETE FROM sessions')
                    assert 'reuse_state' not in restarted(owner,401)[0]
        launch={}
        with launch_server(ROOT,path,journal=journal,startup=launch):
            assert 'cache_state' not in attribution(launch['metrics'])['phases']
            assert attribution(launch['metrics'])['details']['select_routes']['rows']==0
        # accounts.sql removes expired sessions first. Only the newest 32
        # remaining rows are needed for routing.
        db.executemany("INSERT INTO sessions SELECT randomblob(32),id,unixepoch()+? FROM accounts WHERE super=1",
                       [(86400,)]*40+[(-1,)]*3)
        launch={}
        with launch_server(ROOT,path,journal=journal,startup=launch) as (port,origin,_):
            details=attribution(launch['metrics'])['details']
            assert db.execute('SELECT count(*) FROM sessions').fetchone()==(40,)
            assert details['select_routes']['rows']==details['tag_routes']['rows']==32
            assert 'reuse_state' not in restarted(owner,401)[0]
print('PASS restart snapshot checks workspace, session, response format and external commits')

from tempfile import TemporaryDirectory
with TemporaryDirectory() as tmp:
    path=Path(tmp)/'old.sqlite3'
    with closing(sqlite3.connect(path,isolation_level=None)) as db:
        db.executescript((ROOT/'schema.sql').read_text())
        db.execute("INSERT INTO shipment(id,gross,tare,charge,sample) VALUES(1,10000,0,500,'')")
        db.executemany("""INSERT INTO orders(id,ordered_at,title,variant,original,sku,qty,cny,carrier,tracking,image_path,who)
            VALUES(?,'2026-03-31','Лампа','Blue','灯','',1,100,'',?,'demo.png',?)""",
            [(str(i),'TRACK'+str(i),[' Ann ','Ann','  ','Bob'][i%4]) for i in range(100)])
        def boot():
            launch={}
            with launch_server(ROOT,path,startup=launch):
                return attribution(launch['metrics'])['details']
        initial=boot()
        assert initial['upgrade_first_load']['caller']=='init_workspace'
        assert db.execute('SELECT count(*) FROM load_items').fetchone()==(100,)
        assert db.execute('SELECT name FROM recipients ORDER BY name').fetchall()==[('Ann',),('Bob',)]
        assert db.execute('SELECT sum(title_ru),sum(variant_ru) FROM order_localization').fetchone()==(100,0)
        db.executescript("""
            DELETE FROM load_items WHERE order_id='99';
            UPDATE orders SET title='Lamp', variant='Синий' WHERE id='99';
            UPDATE order_localization SET title_ru=0 WHERE order_id='1';
            DELETE FROM order_localization WHERE order_id IN ('0','50','99');
        """)
        for i in range(2):
            current=boot()
            assert 'upgrade_first_load' not in current
            assert current['backfill_missing']['caller']=='init_workspace' and 'backfill_localization' not in current
            assert db.execute('SELECT count(*) FROM load_items').fetchone()==(99,)
            assert db.execute("SELECT * FROM order_localization WHERE order_id IN ('0','1','50','99') ORDER BY 1").fetchall()==[
                ('0',1,0),('1',0,0),('50',1,0),('99',0,1)]
        db.execute("DELETE FROM order_localization WHERE CAST(order_id AS INTEGER)>1")
        assert 'backfill_localization' in boot()
        assert db.execute('SELECT sum(title_ru),sum(variant_ru) FROM order_localization').fetchone()==(98,1)
print('PASS one-time load upgrade and recovery of sparse and dense localization flags')
