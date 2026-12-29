"""Check profiling against the SQL programs embedded by store.c."""
import json,sqlite3
from profile_store import CASES, profile, fixture, ROOT

db,_=fixture(ROOT,12,'empty')
has_dbstat=db.execute("SELECT sqlite_compileoption_used('ENABLE_DBSTAT_VTAB')").fetchone()[0]
def refresh():
    return [flag for flag, in db.execute('SELECT refresh FROM order_sync ORDER BY position')]

assert refresh()==[1]*12
db.execute("UPDATE orders SET tracking='  tra-ck'||(position-1)||'  '")
db.execute("UPDATE orders SET tracking='' WHERE position=10")
db.execute("UPDATE orders SET cny=NULL WHERE position=11")
db.execute("INSERT INTO pdd_details(order_id,stage) SELECT id,'signed' FROM orders WHERE position=12")
assert refresh()==[1]*10+[0,0]
for i,status in enumerate(('waiting','transit','arrived','delivered','returned','lost','cancelled')):
    db.execute('INSERT INTO parcel_statuses VALUES(?,?)',(f'TRACK{i}',status))
assert refresh()==[1,1]+[0]*5+[1,1,1,0,0]
db.executescript("""
    INSERT INTO parcel_arrivals(tracking) VALUES('TRACK7'),('@000000009');
    INSERT INTO parcel_statuses VALUES('TRACK7','transit');
""")
assert refresh()==[1,1]+[0]*6+[1,0,0,0]
db.execute("DELETE FROM parcel_arrivals WHERE tracking='TRACK7'")
assert refresh()==[1,1]+[0]*5+[1,1,0,0,0]
db.close()
print('PASS refresh checks normalized parcel IDs, receipts and terminal states')

db,_=fixture(ROOT,10,'empty')
collision=(ROOT/'src/check-parcels.sql').read_text()
def conflict(*positions):
    ids=json.dumps([f'{p-1:09d}' for p in positions]) if positions else None
    return db.execute(collision,(ids,)).fetchone() is not None
db.executescript("""
    UPDATE orders SET tracking='  tr-ack0  ',carrier='zto' WHERE position=2;
    UPDATE orders SET carrier=' ZTO ' WHERE position=1;
    INSERT INTO market_lines VALUES ('000000000','taobao','one','1','1'),('000000001','taobao','one','1','2');
    INSERT INTO market_allocations VALUES ('000000000','000000000',1),('000000001','000000001',1);
""")
assert not conflict() and not conflict(1,2)
for sql in ("UPDATE orders SET carrier='SF' WHERE position=1",
            "UPDATE market_lines SET account='two' WHERE id='000000001'",
            "UPDATE market_lines SET market='1688' WHERE id='000000001'",
            "UPDATE market_allocations SET line='000000000',part=2 WHERE order_id='000000001'",
            "UPDATE orders SET tracking='TRACK0' WHERE position=3"):
    db.execute('SAVEPOINT example')
    db.execute(sql)
    assert conflict() and conflict(1) and not conflict(4),sql
    db.execute('ROLLBACK TO example')
    db.execute('RELEASE example')
db.executescript("""
    UPDATE orders SET carrier='' WHERE position=2;
    UPDATE orders SET tracking='TRACK0',cny=NULL WHERE position=3;
    UPDATE orders SET tracking='TRACK0' WHERE position=4;
    INSERT INTO manual_items VALUES ('000000003','batch','shop','1','part');
""")
assert not conflict() and not conflict(1)
# A historical all-dash label maps to @id. A real label can coincide.
db.execute("UPDATE orders SET tracking='---' WHERE position=1")
db.execute("UPDATE orders SET tracking='@000000000' WHERE position=5")
assert conflict()
db.execute("UPDATE orders SET tracking='' WHERE position=1")
assert not conflict()
db.close()
print('PASS bulk and scoped parcel checks, carrier and shop isolation, duplicate parts and historical keys')

# The smaller extension plan must agree with the catalog, including the
# original order of physical boxes before commercial aliases are folded in.
db,_=fixture(ROOT,2520,'empty')
plan=(ROOT/'src/read-sync.sql').read_text()
aggregate=(ROOT/'src/read-sync-json.sql').read_text()
def check_plan():
    expected=db.execute("""
        SELECT id,day,refresh AND f.order_id IS NULL,f.order_id IS NOT NULL
          FROM pdd_sync LEFT JOIN pdd_refunds f ON f.order_id=id
         WHERE id NOT IN (SELECT order_id FROM manual_items)
         ORDER BY (SELECT position FROM orders WHERE orders.id=pdd_sync.id)
    """).fetchall()
    assert db.execute(plan).fetchall()==expected
    raw,=db.execute(aggregate).fetchone()
    entries=json.loads(raw)
    assert list(entries)==[key for key,*_ in expected]
    for key,day,refresh,refunded in expected:
        item=dict(day=day,refresh=bool(refresh))
        if refunded:item['refunded']=True
        assert entries[key]==item and entries[key]['refresh'] is bool(refresh)
        if refunded:assert entries[key]['refunded'] is True
def sync_order(identifier,day='2026-03-01'):
    db.execute("INSERT INTO orders(id,ordered_at,title,original,sku,variant,carrier,tracking,image_path,qty,cny) "
               "VALUES(?,?,'Item','','','','','','',1,1)",(identifier,day))
sync_order('Трек "📦"\\\n','2026-"\\\n')
check_plan()
db.executescript("""
    UPDATE orders SET tracking='TRACK'||position,cny=CASE WHEN position%11<>0 THEN cny END;
    INSERT INTO pdd_details(order_id,stage)
      SELECT id,CASE position%3 WHEN 0 THEN 'signed' WHEN 1 THEN 'completed' ELSE 'transit' END FROM orders;
    INSERT INTO loads(id,name) VALUES(1,'pending');
    INSERT INTO load_items SELECT id,1 FROM orders WHERE position%2=0;
""")
check_plan()
for event in (
    "INSERT INTO manual_items SELECT id,'shared','','','' FROM orders WHERE position=2",
    "INSERT INTO pdd_refunds SELECT id FROM orders WHERE position=2",
    "INSERT INTO parcel_statuses VALUES('TRACK2','lost')",
    "INSERT INTO parcel_arrivals(tracking) VALUES('TRACK2')",
    "UPDATE loads SET status='delivered',closed='2026-03-01',delivered='2026-03-02'"):
    db.execute('SAVEPOINT history')
    db.execute(event)
    check_plan()
    db.execute('ROLLBACK TO history')
    db.execute('RELEASE history')
    check_plan()
db.executescript("DELETE FROM load_items; DELETE FROM loads; DELETE FROM pdd_details;")
db.executescript("""
    UPDATE orders SET tracking='  tra-ck'||position||'  ',cny=CASE WHEN position%11<>0 THEN cny END;
    INSERT INTO manual_items SELECT id,'shared','','','' FROM orders WHERE position%13=0;
    INSERT INTO pdd_details(order_id,stage)
      SELECT id,CASE position%5 WHEN 0 THEN 'signed' WHEN 1 THEN 'completed' ELSE 'transit' END
      FROM orders WHERE position%5<>4;
    INSERT INTO loads(id,name) VALUES(1,'open');
    INSERT INTO loads(id,name,status,closed,delivered) VALUES(2,'sent','delivered','2026-03-01','2026-03-02');
    INSERT INTO load_items SELECT id,position%3 FROM orders WHERE position%3<>0 ORDER BY position DESC;
    INSERT INTO pdd_refunds SELECT id FROM orders WHERE position%7=0;
""")
check_plan()
db.executescript("""
    INSERT INTO parcel_statuses SELECT 'TRACK'||position,iif(position%2,'lost','transit')
      FROM orders WHERE position%4<>0;
    INSERT INTO parcel_arrivals(tracking) SELECT 'TRACK'||position FROM orders WHERE position%17=0;
""")
check_plan()
assert any('pdd_finished' in row[-1] for row in db.execute('EXPLAIN QUERY PLAN '+plan))
for market in ('tb','a8','dw'):
    line=market+'-'+'e'*32
    sync_order(line)
    check_plan()
    db.execute('DELETE FROM orders WHERE id=?',(line,))
    sync_order(line+'-2')
    assert db.execute(aggregate).fetchone()==(None,),'box two needs a commercial alias without box one'
    db.execute('DELETE FROM orders WHERE id=?',(line+'-2',))
db.close()
print('PASS extension plan agrees with catalog stages, load deliveries, receipts, refunds and manual exclusions')

# Only the last eligible purchase on the old label can move the receipt.
for peer,move in [('shared',False),('manual',False),('unavailable',True),('only',True)]:
    db,_=fixture(ROOT,4,'empty')
    db.execute("UPDATE orders SET tracking=' st-123456 ' WHERE position=1")
    if peer!='only':
        db.execute("UPDATE orders SET tracking='ST123456',cny=? WHERE position=2",(100 if peer=='shared' else None,))
    if peer=='manual':
        db.execute("INSERT INTO manual_items SELECT id,'shared','','','' FROM orders WHERE position=2")
    db.execute("INSERT INTO parcel_statuses VALUES('ST123456','transit')")
    db.execute("INSERT INTO parcel_arrivals(id,tracking) VALUES(23,'ST123456')")
    db.execute("UPDATE orders SET tracking='new-000001' WHERE position=1")
    label='NEW000001' if move else 'ST123456'
    assert db.execute('SELECT tracking,status FROM parcel_statuses').fetchall()==[(label,'arrived')],peer
    assert db.execute('SELECT tracking,id FROM parcel_arrivals').fetchall()==[(label,23)],peer
    db.close()
print('PASS receipt rekey on shared, manual, unavailable and unique tracking numbers')

db,_=fixture(ROOT,15,'empty')
db.executescript("""
    INSERT INTO loads(id,name) VALUES(1,'first'),(2,'second');
    INSERT INTO load_items SELECT id,1+position%2 FROM orders ORDER BY position DESC;
    UPDATE orders SET tracking='  tra-ck'||position||'  ';
    UPDATE orders SET grams=125 WHERE position IN (1,9);
    INSERT INTO parcel_statuses VALUES('TRACK1','lost'),('TRACK2','cancelled'),('TRACK3','returned'),
        ('TRACK4','lost'),('TRACK5','delivered'),('TRACK6','waiting');
    INSERT INTO pdd_refunds SELECT id FROM orders WHERE position IN (7,8,9);
    INSERT INTO bank_operations VALUES(1,'2026-03-31','2026-03-31',25,20,0,1,1,1);
    INSERT INTO bank_credit_links SELECT 1,id,1,position<>10 FROM orders WHERE position IN (8,10,11);
    UPDATE orders SET tracking='',cny=NULL WHERE position>=12;
    INSERT INTO manual_items SELECT id,'shared','','','' FROM orders WHERE position IN (12,13);
""")
weights=(ROOT/'src/read-weights.sql').read_text()
rows=db.execute(weights).fetchall()
assert [int(r[0]) for r in rows]==list(range(13))
assert [r[4] for r in rows]==[None]*4+['TRACK5','TRACK6']+[None]*3+['TRACK10',None,'@shared','@shared']
assert sum(r[2] or 0 for r in rows)==250
assert {r[0] for r in rows if r[4]}.isdisjoint(r[0] for r in db.execute('SELECT order_id FROM returned_orders'))
scan=(ROOT/'src/read-scan.sql').read_text()
def lookup(key):
    return db.execute(scan,(key,)).fetchone()
assert lookup('TRACK1')==(1,'lost')
assert lookup('TRACK5')==(1,'delivered')
assert lookup('TRACK6')==(1,None)
assert all(lookup('TRACK'+str(i))==(1,'returned') for i in [7,8,9,11])
assert lookup('TRACK10')==(1,None)
db.execute("UPDATE orders SET tracking=' Test-88 ' WHERE position>=12")
assert lookup('TEST88')==(1,None),'manual orders without a CNY price must be scannable'
db.execute("UPDATE orders SET tracking='Test-77' WHERE position=7")
assert lookup('TEST77')==(1,'returned')
db.execute("UPDATE orders SET tracking='test-77' WHERE position=13")
assert lookup('TEST77')==(1,None),'a shared label is still open when only one purchase was returned'
db.execute("UPDATE orders SET tracking='' WHERE position IN (12,13)")
assert lookup('TEST88')==(None,None),'unavailable non-manual purchases have no parcel'
assert any('SEARCH o USING INDEX parcel_tracking' in step[-1]
           for step in db.execute('EXPLAIN QUERY PLAN '+scan,('TEST88',)))
db.close()
print('PASS delivery estimates, measured returns, shared labels and rounding order')

# A commercial line can have missing, inactive and still-active boxes.
# Keep exactly the same membership as the parcel view, in part order.
db,_=fixture(ROOT,6,'empty')
metadata=(ROOT/'src/read-market-details.sql').read_text()
ids=[r[0] for r in db.execute('SELECT id FROM orders ORDER BY position')]
for i in [0,3]:
    db.execute("INSERT INTO market_lines VALUES(?,'taobao','test',?,'line')",(ids[i],ids[i]))
    db.executemany('INSERT INTO market_allocations VALUES(?,?,?)',[(ids[i+j],ids[i],j+1) for j in (0,2,1)])
def check_boxes():
    actual={}
    lines=list(db.execute(metadata))
    assert len(lines)==db.execute('SELECT count(*) FROM market_lines').fetchone()[0]
    for fields,packages in lines:
        line,market,account,external,label=json.loads(fields)
        assert (market,account,external,label)==('taobao','test',line,'line')
        boxes=json.loads(packages)
        assert line not in actual and line not in boxes
        if boxes:actual[line]=[line if box is None else box for box in boxes]
    expected={}
    for line,box in db.execute('SELECT line,order_id FROM market_allocations JOIN parcel_keys USING(order_id) ORDER BY line,part'):
        expected.setdefault(line,[]).append(box)
    assert actual==expected,(actual,expected)
check_boxes()
lock_sql=(ROOT/'src/check-market-locks.sql').read_text()
def locked(key):return bool(db.execute(lock_sql,(key,)).fetchone())
db.execute("INSERT INTO loads(id,name) VALUES(1,'First')")
db.execute("INSERT INTO bank_operations VALUES(1,'2026-03-01','2026-03-02',-40,-120,0,1,1,1)")
db.execute("INSERT INTO bank_operations VALUES(2,'2026-03-02','2026-03-03',40,120,0,1,1,1)")
db.execute("UPDATE orders SET tracking=' ab-012345 ' WHERE id=?",(ids[2],))
assert not locked(ids[0]) and not locked(ids[3])
for sql in ("UPDATE orders SET grams=1 WHERE id=?",
            "UPDATE orders SET cost=1,currency='BYN' WHERE id=?",
            "INSERT INTO load_items VALUES(?,1)",
            "INSERT INTO pdd_refunds VALUES(?)",
            "INSERT INTO bank_links VALUES(?,1,'exact',120)",
            "INSERT INTO bank_credit_links VALUES(2,?,90,0)",
            "INSERT INTO parcel_statuses VALUES('AB012345','transit')",
            "INSERT INTO parcel_arrivals(tracking) VALUES('AB012345')"):
    db.execute('SAVEPOINT one_lock')
    db.execute(sql,(ids[2],) if '?' in sql else ())
    assert locked(ids[0]) and not locked(ids[3]),sql
    db.execute('UPDATE orders SET cny=NULL WHERE id=?',(ids[2],))
    assert not locked(ids[0]),sql
    db.execute("INSERT INTO manual_items VALUES(?,'manual','','','')",(ids[2],))
    assert locked(ids[0]),sql
    db.execute('ROLLBACK TO one_lock')
    db.execute('RELEASE one_lock')
print('PASS weight, payment, refund, load and tracking locks cover eligible siblings only')
db.execute('UPDATE orders SET cny=NULL WHERE position<>3')
check_boxes()
db.execute("INSERT INTO manual_items VALUES(?,'manual','','','')",(ids[1],))
check_boxes()
db.execute('DELETE FROM orders WHERE position=3')
check_boxes()
db.execute('UPDATE orders SET cny=1000')
check_boxes()
db.close()
print('PASS marketplace line membership for cancelled, manual, removed and restored boxes')

def expected_ops(case,count):
    if case in ('sparse','history','legacy-tail'):return 1
    return count//2 if case.startswith('batch') else count

db,payload=fixture(ROOT,500,'sparse')
assert len(json.loads(payload))==1 and db.execute('SELECT count(cost) FROM orders').fetchone()==(499,)
db.close()
assert 'sparse' in CASES
db,payload=fixture(ROOT,500,'history')
assert len(json.loads(payload))==1 and db.execute('SELECT count(*) FROM bank_links').fetchone()==(499,)
db.close()
assert 'history' in CASES
assert 'legacy-tail' in CASES
tail=profile(ROOT,500,'legacy-tail',1,guard=True)
for name,action in tail['actions'].items():
    assert action['operations']==500 and action['linked']==action['retained']==1
    assert action['unclassified']==499
    sql,=[s for s in action['statements'] if s['file']=='src/import-bank.sql']
    old,=[s for s in sql['stages'] if s['name']=='legacy']
    assert old['rows']==(20 if name=='import' else 0),old
    assert sql['steps']<10000,(name,sql['steps'])
assert 'shops' in CASES
db,payload=fixture(ROOT,4,'shops')
assert [item.get('market') for item in json.loads(payload)]==['taobao','dewu']*2
assert db.execute('SELECT count(*) FROM market_allocations').fetchone()==(4,)
assert db.execute('SELECT count(*) FROM bank_operations').fetchone()==(0,)
db.close()
for case in CASES:
    run=profile(ROOT,40,case,2)
    guarded=profile(ROOT,40,case,1,guard=True)
    assert run['sqlite']==sqlite3.sqlite_version
    assert run['stepInterval']==1,'resolve short empty queries in small test sets'
    expected=0 if case in ('empty','usd-ambiguous','midnight','batch') else 1 if case in ('sparse','legacy-tail') else 40
    for action,report in run['actions'].items():
        checked=guarded['actions'][action]
        for key in ('linked','operations','priced'):
            assert report[key]==checked[key],(case,key)
        guard,=[r for r in checked['statements'] if r['file']=='src/matchable.sql']
        assert guard['steps']>0 and guard['plan'] and guard['rows'] in (0,1)
        assert checked['reconciled']==bool(guard['rows'])
        assert checked['reconciled']==any(r['file']=='src/reconcile.sql' for r in checked['statements'])
        if case=='empty' or action=='replay' and expected:assert not checked['reconciled']
        if action=='import' and expected:assert checked['reconciled']
        if case!='empty':
            imported,=[r for r in report['statements'] if r['file']=='src/import-bank.sql']
            assert imported['jsonEachReads']==dict(key=1,value=1),imported['jsonEachReads']
            stages={s['name']:s for s in imported['stages']}
            assert stages['raw']['rows']==expected_ops(case,40)
            assert stages['data']['rows']==stages['numbered']['rows']==expected_ops(case,40)
            assert stages['fresh']['rows']==stages['resolved']['rows']==(expected_ops(case,40) if action=='import' else 0)
            assert stages['legacy']['rows']==(40 if case.startswith('legacy') and action=='import' else 0)
            source=(ROOT/imported['file']).read_text().splitlines()
            for stage in stages.values():
                assert stage['name']+' AS' in source[stage['line']-1] and stage['ms']>=0
        assert report['linked']==expected
        if case in ('exact','shops') and action=='import':
            # A unique charge per day/amount needs no repeat ranking.
            matches,=[r for r in report['statements'] if r['sql'].startswith('WITH matches')]
            assert matches['changes']==expected and matches['steps']<80*expected,matches['steps']
        if case.startswith('usd'):
            assert report['operations']==40
            assert any(row['sql'].startswith('WITH shop_orders') and row['steps']>0 for row in report['statements'])
        if case=='midnight' or case.startswith('batch'):
            assert report['operations']==(40 if case=='midnight' else 20)
        if case=='legacy':
            assert report['operations']==40 and report['retained']==40
            assert report['unclassified']==0
        priced=1 if case=='history' else expected
        assert report['priced']==(priced if action=='import' else 0)
        writes={row['sql']:row['changes'] for row in report['statements']}
        assert all(n>=0 for n in writes.values())
        assert sum(n for sql,n in writes.items() if sql.startswith(('WITH matches','WITH local_day','WITH possible',
                                                                   'WITH targets','WITH shop_orders')))==report['priced']
        tables={row['sql'].split()[3]:row['materializedRows'] for row in report['statements']
                if row['sql'].startswith('CREATE TEMP TABLE ') and ' AS' in row['sql']}
        assert tables['candidates']==(0 if case=='empty' or action=='replay' and expected else 40)
        if case in ('exact','shops','repeat'):
            ranked=40 if case=='repeat' and action=='import' else 0
            assert tables['repeat_orders']==tables['repeat_charges']==ranked
            assert tables['repeat_groups']==(1 if ranked else 0)
        if case in ('exact','repeat','shops','fee','fee-same-time'):
            # Only the surcharge cases need a second lookup after exact matches.
            lookup,=[r for r in report['statements'] if r['sql'].startswith('INSERT INTO debit_lookup')]
            assert lookup['changes']==(40 if case.startswith('fee') and action=='import' else 0)
            targets,=[r for r in report['statements'] if r['sql'].startswith('WITH targets')]
            assert any('PRIMARY KEY (market=? AND day=? AND amount=?)' in p for p in targets['plan'])
        if has_dbstat:
            indexes={row['index']['name']:row['index'] for row in report['statements'] if row['sql'].startswith('CREATE INDEX ')}
            assert indexes['candidates_key']['rows']==tables['candidates']
            assert indexes['debits_key']['rows']==tables['debits']
            assert indexes['candidates_1688']['rows']==(tables['candidates'] if case.startswith('usd') else 0)
            for idx in indexes.values():
                assert idx['pages']>=1 and idx['bytes']>=idx['payloadBytes']>=0
                assert (idx['payloadBytes']>0)==(idx['rows']>0)
            assert indexes['candidates_local']['rows']==(tables['candidates'] if case=='midnight' else 0)
            assert indexes['batches_local']['rows']==0,'synthetic checkouts do not cross midnight'
        if case.startswith('batch') and action=='import':
            # A common timestamp adds a whole checkout alongside the 20 tracked pairs.
            assert tables['batches']==(20 if case=='batch' else 21)
            assert tables['batch_items']==(40 if case=='batch' else 80)
        assert len(report['samplesMs'])==2
        assert len(report['statements'])>=10
        for row in report['statements']:
            source=(ROOT/row['file']).read_text().splitlines()
            assert source[row['line']-1].strip()==row['sql']
            assert row['medianMs']>=0
        assert any(row['plan'] and row['steps']>0 for row in report['statements'])
        assert any(row['file']=='src/reconcile.sql' and row['sql'].startswith('CREATE TEMP TABLE candidates')
                   for row in report['statements'])
db,_=fixture(ROOT,150,'fee-same-time')
assert any(row[1]=='parcel_tracking' for row in db.execute('PRAGMA index_list(orders)')),'server parcel index missing'
assert db.execute('SELECT count(DISTINCT ordered_at), count(DISTINCT cny) FROM orders').fetchone()==(1,150)
db.close()
# VM instructions avoid wall-clock noise. Doubling independent payments
# must not scan the entire order list once for every possible surcharge.
def work(n,case='fee'):
    rows=profile(ROOT,n,case,1)['actions']['import']['statements']
    return sum(s['steps'] for s in rows if s['file']=='src/reconcile.sql')
small,large=work(500),work(1000)
assert large<3*small,(small,large)
busy,busier=(work(n,'fee-same-time') for n in (150,300))
assert busier<3*busy,(busy,busier)
for case in ('batch-same-time','batch-fee'):
    # Each tracking number has its own pair and price in the same second.
    # Do not scan unrelated parcels once for every checkout.
    busy,busier=(work(n,case) for n in (600,1200))
    assert busier<3*busy,(case,busy,busier)
    mixed=profile(ROOT,17,case,1)['actions']
    assert mixed['import']['linked']==16 and mixed['replay']['priced']==0
no_payments=work(1000,'empty')
assert no_payments<large/10,(no_payments,large)
# One new CNY payment must retain neighbouring competitors without
# materializing the entire history of paid orders and their charges.
for case in ('sparse','history'):
    report=profile(ROOT,2000,case,1,guard=True)['actions']['import']
    tables={row['sql'].split()[3]:row['materializedRows'] for row in report['statements']
            if 'materializedRows' in row}
    assert 40<=tables['candidates']<=120,(case,tables)
    assert 1<=tables['debits']<=120,(case,tables)
    if case=='history':
        debits,=[r for r in report['statements'] if r['sql'].startswith('CREATE TEMP TABLE debits')]
        assert debits['steps']<20000,debits
# A 1688 order can have a paid line far outside the date of a pending
# one. A USD payment cannot be assigned just to the remaining line.
db,payload=fixture(ROOT,2,'usd')
db.execute("UPDATE market_lines SET external_id='shared',line_id=id")
db.execute("UPDATE orders SET cost=50,currency='BYN',ordered_at='2025-01-02 12:00:00' WHERE position=1")
db.execute((ROOT/'src/import-bank.sql').read_text(),(json.dumps(json.loads(payload)[1:]),))
db.executescript((ROOT/'src/reconcile.sql').read_text())
assert not db.execute('SELECT 1 FROM bank_links').fetchall()
assert db.execute('SELECT cost FROM orders ORDER BY position').fetchall()==[(50,),(None,)]
db.close()
# The last unpriced order can be much later than the bounded probe.
db,payload=fixture(ROOT,102,'exact')
db.execute("UPDATE orders SET ordered_at='2026-03-01 11:00:00' WHERE position=102")
rows=json.loads(payload)
rows[-1].update(date='2026-03-01',posted='2026-03-01')
db.execute((ROOT/'src/import-bank.sql').read_text(),(json.dumps(rows),))
db.executescript((ROOT/'src/reconcile.sql').read_text())
assert db.execute('SELECT count(*) FROM bank_links').fetchone()==(102,)
db.close()
# Only a group with several eligible orders needs a stable pairing rank.
exact,repeated=(work(500,case) for case in ('exact','repeat'))
assert exact<repeated,(exact,repeated)
plain=profile(ROOT,500,'repeat',1)['actions']['import']['statements']
for case in ('exact','repeat','batch-same-time'):
    rows=plain if case=='repeat' else profile(ROOT,500,case,1)['actions']['import']['statements']
    targets,=[s for s in rows if s['sql'].startswith('WITH targets')]
    assert targets['changes']==0 and targets['steps']<15*500,(case,targets['steps'])
    if case!='batch-same-time':
        batches,=[s for s in rows if s['sql'].startswith('CREATE TEMP TABLE batches')]
        assert batches['materializedRows']==0 and batches['steps']<20*500,(case,batches['steps'])
markups,=[row for row in plain if row['sql'].startswith('INSERT INTO bank_markups')]
# All payments were exact. Do not join back to each purchase and debit.
assert markups['steps']<10*500,markups['steps']
for case in ('exact','usd'):
    # A fully priced set has no free purchases for a subsequent match.
    done=profile(ROOT,500,case,1)['actions']
    first,replay=[sum(s['steps'] for s in done[action]['statements'] if s['file']=='src/reconcile.sql')
                  for action in ('import','replay')]
    assert replay<first/5,(case,first,replay)
def import_work(case):
    rows=profile(ROOT,300,case,1)['actions']['import']['statements']
    return sum(s['steps'] for s in rows if s['file']=='src/import-bank.sql')
# Fresh operations need no slot numbering for either old parser.
fresh,legacy=import_work('exact'),import_work('legacy')
assert 3*fresh<2*legacy,(fresh,legacy)
for case in ('usd-ambiguous','usd','midnight','batch'):
    # One busy shop day must not materialize every order/payment pair.
    # Unique days must not rescan all orders from the account either.
    sizes=(300,600) if case=='usd' else (60,120)
    a,b=(work(n,case) for n in sizes)
    assert b<3*a,(case,a,b)
print('PASS SQL attribution, query plans, first reconciliation, replay and fee scaling',small,large)
