"""Verify the PDF importer across page boundaries using only synthetic rows."""
from pathlib import Path
from random import Random
import sys,json
from synthetic_pdf import statement_pdf
from profile_statement import profile,server,timing,line
from profile_store import fixture

root=Path(__file__).resolve().parents[1]
for flag,expected in [('',None),(' mutex=1',True),(' mutex=0',False)]:
    probe=timing('read_state;dur=0.1;desc="src/server.c:1 route pages=4/3/0/0 cache=8/8'+flag+' cpu=0.1 worker=reader1"')
    assert probe.get('connectionMutex') is expected
pdf=statement_pdf(*['01.01.2026 10:00:00 Retail City WEIXIN*Panduo -10.00 CNY 01.01.2026 0.00 -5.00']*123,inline=True)
assert pdf.count(b'/Type /Page ')==3,'expected multiple pages inside the page bounds'

for case,count,new,links in [('exact',123,123,123),('exact',260,260,260),('shops',51,51,51),('legacy',51,0,51),('midnight',75,75,0),
                             ('repeat',80,80,80),('usd',60,60,60)]:
    report=profile(root,count,case,1)
    assert report['orders']==count and report['case']==case
    assert report['pages']>=2 and report['pdfBytes']>count*70
    for action,expected in [('import',new),('replay',0)]:
        entry=report['actions'][action]
        assert entry['added']==expected and entry['linked']==links
        assert entry['operations']==count and len(entry['samplesMs'])==1
        assert 0<entry['medianMs']==entry['samplesMs'][0]
        phases={row['name']:row for row in entry['phases']}
        assert phases['prepare_input']['caller']=='receive_request'
        if report['pdfBytes']>16*1024:
            assert phases['join_input']['caller']=='private_api'
        write='bank_import' if action=='import' else 'verify_import'
        assert {'statement_digest','import_statement',write,'bank_match','finish'}<=phases.keys()
        if action=='import' and links:
            for key in ('match_candidates','match_debits','match_ranks','match_exact','link_payments','price_orders'):
                child=phases[key]
                assert child['caller']=='bank_match' and child['file']=='src/reconcile.sql'
                assert child['sqlite'][0]['vmSteps']>0 and len(child['pages'])==1
                assert child['longestStatements'][0]['ms']<=child['medianMs']+.001
        if action=='replay' and links==count:assert 'match_candidates' not in phases
        backlog,=phases['queue']['backlog']
        work,=phases['queue']['work']
        begin,=phases['import_statement']['startSamplesMs']
        assert work['startMs']<=begin<=work['endMs']-phases['import_statement']['medianMs']+.001
        assert work['endMs']-work['startMs']>=phases['import_statement']['medianMs']-.001
        assert backlog['lane']=='write' and backlog['waiting']==backlog['running']==0
        assert backlog['inputBytes']==0 and backlog['requestBytes']==report['pdfBytes']
        if sys.platform=='linux':
            sample,=entry['serverMemory']
            assert sample['samples']>=2 and sample['intervalMs']>0
            assert sample['sampledPeakBytes']>=max(sample['beforeBytes'],sample['afterBytes'])>0
            assert ('pdftotext' in phases)==(action=='import')
            for name in ('bank_match',write,'import_statement'):
                phase=phases[name]
                assert 0<=phase['cpuMs']<=phase['medianMs']+1 and phase['cpuSamplesMs']==[phase['cpuMs']],phase
                assert 0<=phase['selfCpuMs']<=phase['cpuMs']+.001 and phase['selfOffCpuMs']>=0
            if action=='import':
                process=phases['pdftotext']
                assert process['startSamplesMs'][0]>=phases['extract']['startSamplesMs'][0]
                assert process['caller']=='extract' and process['worker']=='writer'
                assert 0<process['medianMs']<=phases['extract']['medianMs']
                child,=process['process']
                assert child['pid']>0 and child['peakRssBytes']>0 and child['exitCode']==0
                assert child['userMs']+child['systemMs']>0
                assert 'cpuMs' not in process and 'cpuMs' in phases['extract']
                assert 'selfCpuMs' not in phases['extract']
                assert abs(process['medianMs']+phases['extract']['selfMs']-phases['extract']['medianMs'])<.001
        parse={'cny_preview','extract','cny_parse','release_preview','encode_rows'}
        if action=='import':
            assert parse<=phases.keys() and 'reuse_rows' not in phases
            assert phases['cny_preview']['caller']=='private_api'
            preview,=phases['cny_preview']['jsonAllocations']
            parsed,=phases['cny_parse']['jsonAllocations']
            assert preview['calls']>=parsed['calls']>0 and preview['bytes']>=parsed['bytes']>0
            assert phases['encode_rows']['caller']=='private_api'
            assert 'pages' not in phases['extract']
        else:
            assert not parse.intersection(phases) and phases['reuse_rows']['caller']=='private_api'
            assert 'bank_import' not in phases,'unchanged database was searched again'
        check_old=case in ('legacy','shops') and action=='import'
        assert ('check_legacy' in phases)==check_old
        if check_old:
            counters=phases['check_legacy']['pages'][0]
            assert counters['hits']+counters['misses']==1 and counters['writes']==counters['spills']==0
            assert 'legacy_rows' not in phases and 'resize_legacy' not in phases
        if action=='import':
            assert phases['rank_payments']['caller']=='encode_rows'
            assert phases['rank_payments']['medianMs']<=phases['encode_rows']['medianMs']
        else:
            assert 'rank_payments' not in phases
        for row in phases.values():
            assert row['worker']==('network' if row['name'] in ('prepare_input','evbuffer_add_reference','reply_queue') else 'writer')
            assert 0<=row['medianMs']<=entry['medianMs']+0.01
            lines=(root/row['file']).read_text().splitlines()
            if row['file']=='src/reconcile.sql':
                assert lines[row['line']-2]=='-- profile '+row['name']
                assert lines[row['line']-1].startswith(('CREATE ','WITH ','INSERT ','UPDATE '))
            else:assert row['name'] in lines[row['line']-1],row
        for key in (write,'bank_match','finish'):
            pages=phases[key]['pages'][0]
            assert set(pages)=={'hits','misses','writes','spills'}
            assert all(isinstance(n,int) and n>=0 for n in pages.values())
        if action=='import':
            assert phases['bank_import']['pages'][0]['hits']>0
            assert phases['bank_import']['pageCache'][0]['beforeBytes']>0
        for parent,children,file in [
            ('cny_preview',('extract','cny_parse'),'src/statement.c'),
            ('import_statement',(write,'bank_match','finish')+(('check_legacy',) if check_old else ()),'src/store.c')
        ]:
            if parent=='cny_preview' and action=='replay':continue
            for name in children:
                row=phases[name]
                assert row['file']==file and row['caller']==parent
                nested=[r for r in phases.values() if r['caller']==name]
                if nested:
                    assert abs(row['medianMs']-row['selfMs']-sum(r['medianMs'] for r in nested))<.001
                else:assert row['selfMs']==row['medianMs']
            total=sum(phases[name]['medianMs'] for name in children)
            assert abs(phases[parent]['medianMs']-phases[parent]['selfMs']-total)<0.001
print('PASS multi-page PDF import over HTTP, SQL links, legacy identities and replay')

if sys.platform=='linux':
    with server(root) as (_,http,headers,child):
        http.request('POST','/api/statement',b'%PDF-invalid',headers)
        response=http.getresponse()
        response.read()
        assert response.status==422
        metrics={row['name']:row for row in map(timing,response.headers.get_all('Server-Timing'))}
        failed=metrics['pdftotext']['process']
        assert failed['exitCode']!=0 and failed['pid']!=child.pid
        assert 'cny_parse' not in metrics
    print('PASS child process attribution on failed PDF extraction')

for case,count in [('sparse',1),('history',500)]:
    sparse=profile(root,500,case,1)
    assert sparse['pages']==1
    for action,entry in sparse['actions'].items():
        assert entry['added']==(1 if action=='import' else 0)
        assert entry['operations']==entry['linked']==count

for entry in profile(root,500,'legacy-tail',1)['actions'].values():
    assert entry['operations']==500 and entry['linked']==1 and entry['added']==0

def upload(http,headers,version,body=pdf,status=200,added=0,reused=False,confirmed=False):
    http.request('POST','/api/bank',body,{**headers,'X-Cargo-Version':str(version)})
    response=http.getresponse()
    data=json.load(response)
    phases={timing(metric)['name'] for metric in response.headers.get_all('Server-Timing')}
    assert response.status==status,(response.status,status)
    assert ('reuse_rows' in phases)==reused and ('extract' in phases)!=reused,phases
    if status==200:
        assert data=={'added':added} and 'bank_match' in phases
        assert ('bank_import' not in phases)==confirmed,phases
        if confirmed:assert 'verify_import' in phases
        assert response.getheader('X-Cargo-Unchanged')==(None if added else '1')
    else:assert not response.getheader('X-Cargo-Unchanged')

with server(root) as (db,http,admin,_):
    http.request('POST','/api/register',json.dumps(dict(login='second',password='other-test-password')),
                 {'Content-Type':'application/json','X-Cargo':'8777'})
    registration=http.getresponse()
    assert registration.status==200 and registration.read()
    other={'X-Cargo':'8777','Cookie':registration.getheader('Set-Cookie').split(';')[0],
           'Content-Type':'application/pdf'}
    http.request('GET','/api/state',headers=other)
    other['X-Cargo-Space']=json.load(http.getresponse())['account']['space']
    upload(http,admin,1,added=123)
    upload(http,other,1,added=123)
    upload(http,other,2,reused=True) # a different SQLite connection for each request
    upload(http,admin,2)
    upload(http,admin,2,reused=True,confirmed=True)
    # External edits invalidate the import even without a revision change.
    db.execute('DELETE FROM bank_operations WHERE id=(SELECT max(id) FROM bank_operations)')
    upload(http,admin,2,added=1,reused=True)
    upload(http,admin,2,status=409,reused=True)
    upload(http,admin,3)
    changed=pdf.replace(b'-10.00',b'-11.00')
    assert len(changed)==len(pdf) and changed!=pdf
    upload(http,admin,3,changed,added=123)
    upload(http,admin,4,changed,reused=True,confirmed=True)
    partial=statement_pdf('01.01.2026 10:00:00 Retail City WEIXIN*Panduo -10.00 CNY 01.01.2026 0.00 -5.00',
                          '01.01.2026 10:01:00 Retail City WEIXIN*Panduo -20.00 CNY',inline=True)
    upload(http,admin,'invalid',partial,status=400)
    for _ in range(2):upload(http,admin,4,partial,status=422)
    upload(http,admin,4,changed)
    assert db.execute('SELECT count(*) FROM bank_operations').fetchone()==(246,)
print('PASS replay checks account, complete input, exact content, current version and database changes')

for journal in ('wal','delete'):
    with server(root,journal=journal) as (db,http,admin,_):
        upload(http,admin,1,added=123)
        upload(http,admin,2,reused=True,confirmed=True)
        db.execute('DELETE FROM bank_operations WHERE id=1')
        upload(http,admin,2,added=1,reused=True)
        upload(http,admin,3,reused=True,confirmed=True)
        assert db.execute('SELECT count(*) FROM bank_operations').fetchone()==(123,)
print('PASS replay observes external changes in WAL and rollback journals')

# Interleave merchants, refunds and equal payments. The original statement
# order defines ids and occurrence numbers, even for overlapping PDFs.
with server(root) as (db,http,admin,_):
    a='01.01.2026 10:00:00 Retail City WEIXIN*Panduo -10.00 CNY 01.01.2026 0.00 -5.00'
    b=a.replace('WEIXIN*Panduo','1688.com').replace('CNY','USD')
    c=a.replace('-10.00','10.00').replace('-5.00','5.00')
    d=a.replace('0.00 -5.00','0.01 -5.00')
    e=a.replace('Retail','Refund')
    f=a.replace('CNY 01.01','CNY 02.01')
    g=a.replace('-5.00','-5.01')
    h=a.replace('-10.00','-11.00')
    i=a.replace('01.01.2026 10','02.01.2026 10')
    upload(http,admin,1,statement_pdf(a,b,c,a,d,e,f,g,h,i,b,a,inline=True),added=12)
    upload(http,admin,2,statement_pdf(b,a,b,c,a,b,a,a,inline=True),added=2)
    assert db.execute('SELECT source,copy FROM bank_operations ORDER BY id').fetchall()==[
        (1,1),(4,1),(1,1),(1,2),*([(1,1)]*6),(4,2),(1,3),(4,3),(1,4)]
    assert db.execute('SELECT count(*) FROM bank_operations WHERE amount>0').fetchone()==(1,)
    assert db.execute('SELECT version FROM shipment').fetchone()==(3,)
print('PASS duplicate numbers, overlapping statements and original CNY/USD operation order')

with server(root) as (db,http,admin,_):
    db.execute("""CREATE TRIGGER reject_second BEFORE INSERT ON bank_operations
                  WHEN new.copy=2 BEGIN SELECT RAISE(ABORT,'second payment'); END""")
    upload(http,admin,1,status=500)
    assert db.execute('SELECT count(*) FROM bank_operations').fetchone()==(0,)
    assert db.execute('SELECT version FROM shipment').fetchone()==(1,)
    db.execute('DROP TRIGGER reject_second')
    upload(http,admin,1,added=123)
print('PASS failed write rolls back earlier rows and drops the pending statement cache')

# Compare the real importer with the complete SQL ranking for a sequence
# of overlapping files. Check ids and every component of the unique key.
reference,_=fixture(root,1,'empty')
sql=(root/'src/import-bank.sql').read_text()
rng=Random(120)
operations=[]
for i in range(90):
    amount=rng.choice([-1100,-2000,-500,500])
    entry=dict(date=f'2026-03-{1+i%3:02d}',posted=f'2026-03-{4+i%2:02d}',fee=0,byn=amount//2,retail=True)
    if i%6==0:entry.update(usd=amount,market='1688')
    elif i%6 in (1,2,3):entry.update(cny=amount,market=['taobao','dewu','1688'][i%6-1])
    else:entry.update(cny=amount,pdd=True)
    operations.append(entry)
with server(root) as (db,http,admin,_):
    for size in (250,170,480,55):
        batch=rng.choices(operations,k=size)
        added=len(reference.execute(sql,[json.dumps(batch)]).fetchall())
        version=db.execute('SELECT version FROM shipment').fetchone()[0]
        upload(http,admin,version,statement_pdf(*map(line,batch),inline=True),added=added)
        read='SELECT * FROM bank_operations ORDER BY id'
        assert db.execute(read).fetchall()==reference.execute(read).fetchall()
        assert db.execute('SELECT version FROM shipment').fetchone()==(version+bool(added),)
reference.close()
print('PASS direct import matches full SQL for all columns and ids across overlapping files')

# A cached PDF may meet a legacy row for the first time on replay, without
# a revision bump. Reclassify the same ID instead of inserting a second debit.
with server(root) as (db,http,admin,_):
    body=statement_pdf('01.01.2026 10:00:00 Retail CHN ALP*Taobao -10.00 CNY 01.01.2026 0.00 -5.00',inline=True)
    version=db.execute('SELECT version FROM shipment').fetchone()[0]
    upload(http,admin,version,body,added=1)
    db.execute('UPDATE bank_operations SET source=0,id=1234567')
    http.request('POST','/api/bank',body,{**admin,'X-Cargo-Version':str(version+1)})
    response=http.getresponse()
    assert response.status==200 and json.load(response)=={'added':0}
    phases={timing(metric)['name'] for metric in response.headers.get_all('Server-Timing')}
    assert {'reuse_rows','check_legacy','bank_import'}<=phases and 'extract' not in phases
    assert not response.getheader('X-Cargo-Unchanged')
    assert db.execute('SELECT id,source,copy FROM bank_operations').fetchall()==[(1234567,2,1)]
    assert db.execute('SELECT version FROM shipment').fetchone()==(version+2,)
print('PASS replay checks legacy channels again under the write lock')

with server(root) as (db,http,admin,_):
    db.executescript("""
        INSERT INTO bank_operations VALUES(11,'2026-01-01','2026-01-01',-1000,-500,0,1,0,1);
        INSERT INTO bank_operations VALUES(12,'2026-01-01','2026-01-01',-1000,-500,0,1,0,2);
        CREATE TRIGGER reject_update BEFORE UPDATE OF source ON bank_operations
          WHEN old.id=12 BEGIN SELECT RAISE(ABORT,'second merchant'); END;
    """)
    payment='01.01.2026 10:00:00 Retail CHN ALP*Taobao -10.00 CNY 01.01.2026 0.00 -5.00'
    body=statement_pdf(payment,payment,inline=True)
    upload(http,admin,1,body,status=500)
    assert db.execute('SELECT id,source,copy FROM bank_operations ORDER BY id').fetchall()==[(11,0,1),(12,0,2)]
    assert db.execute('SELECT version FROM shipment').fetchone()==(1,)
print('PASS failed legacy reclassification rolls back the entire statement')

# Match the independent window-function reference even with gaps in copy
# numbers, a mix of old channels, and already classified duplicates.
reference,_=fixture(root,1,'empty')
with server(root) as (db,http,admin,_):
    history=[(300-i,'2026-03-01','2026-03-04',-1100,-550,0,1,source,copy)
             for i,(source,copy) in enumerate([(0,3),(5,7),(0,1),(5,1),(0,8),(2,1),(7,2),(6,3)])]
    for conn in (db,reference):
        conn.executemany('INSERT INTO bank_operations VALUES(?,?,?,?,?,?,?,?,?)',history)
    mixed=[]
    for market in ('other','taobao','dewu','1688','pdd','usd','other','dewu','taobao','dewu','other'):
        charge=dict(date='2026-03-01',posted='2026-03-04',fee=0,byn=-550,retail=True)
        if market=='usd':charge.update(usd=-1100,market='1688')
        else:
            charge['cny']=-1100
            if market=='pdd':charge['pdd']=True
            elif market!='other':charge['market']=market
        mixed.append(charge)
    def statement_line(item):
        text=line(item)
        return text if 'market' in item or 'pdd' in item else text.replace('WEIXIN*Panduo','Other')
    for batch in (mixed[:6],mixed,list(reversed(mixed))+mixed[:5]):
        body=statement_pdf(*map(statement_line,batch),inline=True)
        version=db.execute('SELECT version FROM shipment').fetchone()[0]
        changes=reference.execute(sql,[json.dumps(batch)]).fetchall()
        http.request('POST','/api/bank',body,{**admin,'X-Cargo-Version':str(version)})
        response=http.getresponse()
        expected=reference.execute(read).fetchall()
        assert response.status==200 and json.load(response)=={'added':len(expected)-len(history)}
        assert db.execute(read).fetchall()==expected
        history=expected
        assert db.execute('SELECT version FROM shipment').fetchone()==(version+bool(changes),)
reference.close()
print('PASS overlapping mixed statements retain legacy priorities, payment IDs and copy numbers')
