"""The optional SQLite build records real reads, including skipped branches."""
import json,subprocess
from pathlib import Path
from profile_vm import costs

root=Path(__file__).resolve().parents[1]

def measured(*args):
    return json.loads(subprocess.check_output([root/'build/profile-vm',*args]))

def execution(report,caller):
    row,=[r for r in report['sql'] if r['caller']==caller and 'execution' in r['bytecode']]
    data=row['bytecode']['execution']
    ops=data['operations']
    assert [op['address'] for op in ops]==list(range(len(ops)))
    assert any(op['runs']>0 for op in ops) and all(op['cycles']>=0 for op in ops)
    assert data['loops'] and all(loop['runs']>=0 and loop['visits']>=0 for loop in data['loops'])
    return row,data

for n in (127,254):
    sync=measured('--varied',str(n),'--sync','--shuffled')['sync']
    query,program=execution(sync,'read_pdd')
    assert query['source']['file']=='src/read-sync-json.sql'
    assert sync['items']==n and sync['refresh']==n-n//3
    assert any(loop['name']=='pdd_finished' and loop['visits']==n//3 for loop in program['loops'])
    # Both ordered branches have a scan in EXPLAIN. Only the short one
    # should execute here, with no per-order manual or refund lookups.
    scans=[loop for loop in program['loops'] if loop['name']=='orders']
    assert sorted(loop['visits'] for loop in scans)==[0,n]
    assert sum(loop['runs'] for loop in scans)==1
    aggregates=[op for op in program['operations'] if op['opcode'].startswith('AggStep')]
    assert sorted(op['runs'] for op in aggregates)==[0,n]
    for r in query['bytecode']['reads']:
        if r['table'] in ('manual_items','pdd_refunds','load_items','parcel_arrivals','parcel_statuses'):
            assert all(op['runs']<=1 for op in program['operations'] if op.get('cursor')==r['cursor'])
    assert all(r['name']!='pdd_details' for r in query['bytecode']['reads'])
    rank=costs(query)
    temporary=[r for r in rank['hotspots'] if r['kind']=='temporary']
    finished,=[r for r in temporary if any(i['name']=='pdd_finished' for i in r.get('inputs',[]))]
    assert finished['name']=='OpenEphemeral'
    assert finished['operations']['IdxInsert']['runs']==n//3
    assert finished['operations']['NotFound']['runs']==n
    source,=finished['inputs']
    assert source['table']=='pdd_details' and source['column']=='order_id'
    assert source['source']['file']=='src/workspace.sql'
    ops=program['operations']
    assert ops[source['insert']]['opcode']=='IdxInsert' and ops[source['insert']]['cursor']==finished['cursor']
    assert ops[finished['address']]['opcode']=='OpenEphemeral'
    assert rank['cycles']==sum(g['cycles'] for g in rank['hotspots'])
    assert rank['runs']==sum(g['runs'] for g in rank['hotspots'])
    # A missing data dependency cannot be inferred just from the order
    # of bytecodes. The cursor cost remains visible without a source.
    ops[source['insert']]['input']+=1
    incomplete=next(g for g in costs(query)['hotspots'] if g.get('cursor')==finished['cursor'])
    assert incomplete['kind']=='temporary' and 'inputs' not in incomplete
print('PASS real sync cursor counts on shuffled loaded orders')

for n in (127,254):
    sample=measured('--varied',str(n),'--shuffled','--weighed-load','7')
    read=sample['read']
    query,rows=execution(read,'read_rows')
    assert query['source']['file']=='src/read-rows.sql'
    assert any(loop['name']=='orders' and loop['visits']==n for loop in rows['loops'])
    # WITHOUT ROWID primary keys can appear under SQLite's implicit index name.
    assert any(loop['name'] in ('pdd_details','sqlite_autoindex_pdd_details_1')
               and loop['runs']==loop['visits']==n for loop in rows['loops'])
    assert any(op['runs']==0 for op in rows['operations'])
    # A left join can count a synthetic NULL row as a visit. Attribute
    # actual searches and null extensions to their own live cursors.
    for table,matched in (('pdd_details',n),('load_items',sample['loaded']),('bank_links',n-1)):
        cursors={r['cursor'] for r in query['bytecode']['reads'] if r['table']==table}
        assert cursors
        lookups=[op for op in rows['operations'] if op.get('cursor') in cursors]
        assert sum(op['runs'] for op in lookups if op['opcode']=='SeekGE')==n,table
        assert any(op['opcode']=='NullRow' and op['runs']==n-matched for op in lookups),table
        assert read['storage'][table]['entries']==matched
    assert all('cursor' not in op for op in rows['operations'] if op['opcode']=='Integer')
    # P2 indexes the stored record. An index includes its auxiliary
    # columns, a WITHOUT ROWID table begins with the primary key.
    fields={r['name']:r['columns'] for r in query['bytecode']['reads']}
    assert fields['orders'][:3]==['position','id','ordered_at']
    assert fields['pdd_details']==['order_id','stage','goods_id','sku_id']
    assert fields['sqlite_autoindex_bank_links_1']==['order_id',None]
    assert all(('column' in op)==(op['opcode']=='Column') for op in rows['operations'])
    def field_reads(table,column):
        cursors={r['cursor'] for r in query['bytecode']['reads'] if r['name']==table}
        return sum(op['runs'] for op in rows['operations']
                   if op.get('cursor') in cursors and 'column' in op and fields[table][op['column']]==column)
    assert field_reads('orders','id')>=n and field_reads('orders','original')==n
    assert field_reads('pdd_details','goods_id')==n
    assert field_reads('load_items','load_id')>=n
    sites=query['bytecode']['functionSites']
    assert any(s['name']=='json_array' and rows['operations'][s['address']]['runs']==n for s in sites)
    ranked=costs(query)
    assert ranked['source']==query['source'] and ranked['caller']=='read_rows'
    assert ranked['cycles']==sum(op['cycles'] for op in rows['operations'])
    hot=ranked['hotspots']
    assert sum(group['cycles'] for group in hot)==ranked['cycles']
    assert sum(group['runs'] for group in hot)==sum(op['runs'] for op in rows['operations'])
    assert [g['cycles'] for g in hot]==sorted((g['cycles'] for g in hot),reverse=True)
    details,=[g for g in hot if g.get('table')=='pdd_details' and g['runs']]
    assert details['source']['file']=='src/workspace.sql'
    assert details['operations']['SeekGE']['runs']==n
    assert details['columns']['goods_id']['runs']==n
    assert details['cycles']==sum(op['cycles'] for op in rows['operations']
                                  if op.get('cursor')==details['cursor'])
    encoder,=[g for g in hot if g['kind']=='function' and g['name']=='json_array']
    assert encoder['runs']==n and encoder['address']==next(s['address'] for s in sites if s['name']=='json_array')
    assert 'Широкая' not in json.dumps(ranked,ensure_ascii=False) and 'statement' not in ranked
    # All rows are priced. No lookup of a manual purchase is needed to
    # decide whether to expose the editable fields of any of them.
    for read_op in query['bytecode']['reads']:
        if read_op['table']=='manual_items' and read_op['type']=='index':
            assert rows['operations'][read_op['address']]['runs']==0,read_op
    weights_query,weights=execution(read,'read_delivery')
    assert any(r['name']=='items_by_load' and r['columns']==['load_id',None]
               for r in weights_query['bytecode']['reads'])
    assert any(loop['name']=='items_by_load' and loop['visits']==7 for loop in weights['loops'])
    # There is no refund or status history. An empty table should be
    # checked once for the whole load, even for distinct parcels.
    for loop in weights['loops']:
        if loop['name']=='one_final_credit' or 'parcel_statuses' in (loop['name'] or ''):
            assert loop['runs']<=1,loop
    assert 'Широкая' not in json.dumps(sample,ensure_ascii=False)
# Reused cursors and trigger subprograms must not inherit each other's costs.
fake={'file':'probe.c','line':3,'caller':'probe','bytecode':{
    'execution':{'operations':[
        dict(address=0,opcode='OpenRead',cursor=7,runs=1,cycles=5),
        dict(address=1,opcode='ReopenIdx',cursor=7,runs=1,cycles=7),
        dict(address=2,opcode='SeekGE',cursor=7,runs=30,cycles=60),
        dict(address=3,opcode='Function',runs=4,cycles=15)]},
    'reads':[dict(address=i,cursor=7,opcode=op,trigger=None,name=t,table=t)
             for i,op,t in [(0,'OpenRead','orders'),(1,'ReopenIdx','bank_links')]],
    'functionSites':[dict(address=3,opcode='Function',trigger='insert',name='unrelated')]}}
other=costs(fake)['hotspots']
assert sum(g['cycles'] for g in other)==87
assert other[0]['name']=='SeekGE' and other[0]['kind']=='opcode' and other[0]['cursor']==7
assert all(g['name']!='unrelated' for g in other)
print('PASS executed instructions and loop visits by SQLite statement, cursor and address')

ranked=json.loads(subprocess.check_output(['python3',root/'tests/profile_vm.py','--top','2'],
                                        input=json.dumps(sample).encode()))
assert all(len(row['hotspots'])<=2 and row['phase']=='read' for row in ranked)
assert [r['cycles'] for r in ranked]==sorted((r['cycles'] for r in ranked),reverse=True)
assert next(r for r in ranked if r['caller']=='read_rows')['hotspots']==hot[:2]
print('PASS SQLite cost ranking by query, function, table, index and column')
ledger,activity=execution(read,'read_ledger')
assert read['storage']['pdd_refunds']['entries']==read['storage']['bank_markups']['entries']==0
assert not any(r['table'] in ('bank_markups','bank_links','pdd_refunds') for r in ledger['bytecode']['reads'])
print('PASS compact ledger skips refund and markup joins without marketplace refunds or markups')

# A prepared INSERT is reused across groups. Its last sqlite3_step and
# finalization can live in different functions. Each trigger also has an
# independent cursor namespace, starting at address zero.
market=measured('--market','1200','--compact')['market']
def batch_write(path,table,count):
    q,=[q for q in market['sql'] if q.get('source',{}).get('file')=='src/'+path]
    program=q['bytecode']['execution']
    first=program['operations'][0]
    assert first['opcode']=='Init' and first['runs']==q['calls']>1
    ranked=costs(q)
    main,=[g for g in ranked['hotspots'] if g['kind']=='write' and g['name']==table and 'program' not in g]
    assert main['operations']['Insert']['runs']==count
    assert table in (root/main['source']['file']).read_text().splitlines()[main['source']['line']-1]
    programs=[program,*program['subprograms']]
    for p in programs:
        assert all(op['address']==i for i,op in enumerate(p['operations']))
    for field in ('runs','cycles'):
        assert ranked[field]==sum(op[field] for p in programs for op in p['operations'])
        assert ranked[field]==sum(g[field] for g in ranked['hotspots'])
    assert ranked['runs']==q['vmSteps']
    return q,ranked

orders,insert=batch_write('insert-bulk-orders.sql','orders',1472)
assert orders['caller']=='insert_group'
local,=[g for g in insert['hotspots'] if g.get('trigger')=='localize_new_order' and g['kind']=='write'
        and g['table']=='order_localization']
assert local['triggerSource']==orders['triggers']['localize_new_order']['source']
assert local['operations']['IdxInsert']['runs']==1472
assert not any(g['name']=='order_localization' and 'program' not in g for g in insert['hotspots'])
assert any(g['kind']=='write' and g['name']=='orders_recipient' and g['operations']['IdxInsert']['runs']==1472
           for g in insert['hotspots'])
links,alloc=batch_write('insert-allocations.sql','market_allocations',1500)
assert links['caller']=='execute' and links['triggers']['inherit_market_line']['bodyStarts']==0
inherited=[g for g in alloc['hotspots'] if g.get('trigger')=='inherit_market_line']
assert any(g['kind']=='read' and g['table']=='orders' for g in inherited)
assert not any(g['kind']=='write' for g in inherited)
assert all(g['triggerSource']['file']=='src/market-views.sql' for g in inherited)
assert all(g.get('trigger')!='localize_imported_text' for g in alloc['hotspots'])
assert '商品' not in json.dumps(alloc,ensure_ascii=False)
print('PASS repeated inserts and trigger programs by SQL source and local cursor')

# Both the main DELETE and an unnamed foreign-key action open cursor 0
# for writing at the same address. They refer to different tables.
removed=measured('--remove','120','bank')['remove']
bank,=[q for q in removed['sql'] if q['bytecode']['execution']['subprograms']]
groups=costs(bank)['hotspots']
deleted,=[g for g in groups if 'Delete' in g['operations'] and not g.get('program')]
assert deleted['kind']=='write' and deleted['name']=='bank_operations',deleted
assert deleted['operations']['Delete']['runs']==1
cascades=[g for g in groups if g.get('program') and g['kind']=='write' and g.get('cursor')==0]
assert {g['name'] for g in cascades}=={'bank_credit_links','bank_markups'}
assert len({g['program'] for g in cascades})==2
assert all('trigger' not in g and g['source']['file']=='src/bank.sql' for g in cascades)
assert sum(g['runs'] for g in groups)==bank['vmSteps']
# With an old saved report the overlap cannot be resolved safely.
for key in ('reads','writes','functionSites'):
    for site in bank['bytecode'][key]:site.pop('program')
legacy=costs(bank)
assert legacy['runs']==bank['vmSteps']
assert all(g['kind']=='opcode' for g in legacy['hotspots'] if 'Delete' in g['operations'])
print('PASS independent anonymous foreign key cursors at the same address as the main DELETE')

# A large priced catalog with no exceptional events must not touch the
# event tables per row. Keep the four data lookups and all purchase fields.
priced=measured('--varied','1200','--shuffled')['read']
query,program=execution(priced,'read_rows')
assert query['source']['file']=='src/read-priced-rows.sql'
assert {site['table'] for site in query['bytecode']['reads']}=={
    'orders','pdd_details','load_items','order_localization','bank_links'}
assert any(loop['name']=='orders' and loop['visits']==1200 for loop in program['loops'])
assert not any('TEMP B-TREE' in line for line in query['plan'])
assert costs(query)['runs']==query['vmSteps']
print('PASS linked priced purchases read only the four metadata and link tables')

# sqlite3_exec finalizes every statement internally. Its final scan
# counters must be read while the original cursor is still alive.
payments=measured('--import','120','--payments')
match,=[q for q in payments['import']['exec'] if q['statement']=='bank_match']
assert payments['import']['priced']==120 and match['caller']=='match_payments'
debits,=[s for s in match['statements'] if s['sql'].startswith('CREATE TEMP TABLE debits AS')]
# Only one shop has unpriced purchases. Do not rescan all transactions
# for every other CNY channel defined by the statement format.
bank_scans=[loop for loop in debits['loops'] if loop['name']=='bank_operations']
assert sum(loop['visits'] for loop in bank_scans)==120,bank_scans
repeated,=[s for s in match['statements'] if s['sql'].startswith('WITH matches')]
assert repeated['changes']==120
# The two ranks need only a group number and a position within the group.
assert repeated['vmSteps']<170*repeated['changes'],repeated['vmSteps']
assert all(isinstance(s['loops'],list) for s in match['statements'])
linked,=[s for s in match['statements'] if s['sql'].startswith('INSERT INTO bank_links')]
assigned,=[loop for loop in linked['loops'] if loop['name']=='assignments']
assert assigned['runs']==1 and assigned['visits']==linked['changes']==120
assert 'SCAN' in assigned['plan'] and assigned.get('cycles',0)>=0
assert assigned['selectId']>0 and assigned['parentId']==0
# Dropping the temporary tables reads the catalog itself. Those scans
# must not inherit the assignments cursor from the earlier insert.
dropped=[loop for s in match['statements'] if s['sql'].startswith('DROP ') for loop in s['loops']]
assert any(loop['runs']==1 and loop['visits']>0 for loop in dropped)
assert all(loop['name'] in ('sqlite_master','sqlite_schema','sqlite_temp_master','sqlite_temp_schema')
           for loop in dropped)
print('PASS SQLite visits inside multi-statement payment reconciliation')
loop_report=json.loads(subprocess.check_output(['python3',root/'tests/profile_vm.py','--loops','--top','500'],
                                             input=json.dumps(payments).encode()))
assert [r.get('cycles',0) for r in loop_report]==sorted((r.get('cycles',0) for r in loop_report),reverse=True)
visit,=[r for r in loop_report if r['caller']=='match_payments' and r['name']=='assignments'
        and r['source']==dict(file='src/reconcile.sql',line=linked['line'])]
assert visit['phase']=='import' and visit['visits']==120 and visit['line']==match['line']
assert visit['file']==match['file'] and visit['selectId']==assigned['selectId']
assert len(loop_report)==(sum(len(s['loops']) for s in match['statements'])+
    sum(len((s['bytecode'].get('execution') or {}).get('loops',[])) for s in payments['import']['sql']))
assert not any('statement' in r or 'sql' in r for r in loop_report)
print('PASS ranked scans by parent C call and statement line within a SQL script')

# A pair of ordered lists replaces two window functions and an
# automatic index. Count the cost of building both lists as well.
ranked=[s for s in match['statements'] if s['sql'].startswith('CREATE TEMP TABLE repeat_')]
assert len(ranked)==3
assert sum(s['vmSteps'] for s in [repeated,*ranked])<110*repeated['changes']
assert all(not s['autoIndexRows'] for s in [repeated,*ranked])
sorts=[node for s in ranked for node in s['planNodes'] if 'TEMP B-TREE' in node['plan']]
assert len(sorts)>=2 and all(s.get('cycles',0)>=0 and s['visits']==120 for s in sorts)
assert {s['name'] for s in repeated['loops'] if s['visits']==120}=={'repeat_orders','repeat_charges'}
# The two arms of the debit lookup use the same index with different parents.
probes=[r for r in loop_report if r['source']==dict(file='src/reconcile.sql',line=debits['line'])
        and r['name']=='candidates_key']
assert len({r['parentId'] for r in probes})==2
assert all(r['parents'][-1]['selectId']==r['parentId'] and r['estimate']>0 for r in probes)
assert any(any(p['plan']=='UNION ALL' for p in r['parents']) for r in probes)
assert any(r['runs']==0 and 'visitsPerRun' not in r for r in loop_report)
assert any(r.get('visitsPerRun')==120 and r['name']=='repeat_orders' for r in loop_report)
plans=json.loads(subprocess.check_output(['python3',root/'tests/profile_vm.py','--plan','--top','1000'],
                                        input=json.dumps(payments).encode()))
assert len(plans)==len(loop_report)+sum(len(s['planNodes']) for s in match['statements'])+sum(
    len((q['bytecode'].get('execution') or {}).get('planNodes',[])) for q in payments['import']['sql'])
assert any(p['source']==dict(file='src/reconcile.sql',line=ranked[1]['line'])
           and p['plan'].startswith('USE TEMP B-TREE') and p['caller']==match['caller'] for p in plans)
assert all(p.get('runs',0)>=0 and p.get('visits',0)>=0 and p.get('cycles',0)>=0 for p in plans)
# Check non-loop operators for prepared statements too.
ledger,details=execution(measured('--ledger','120','auto')['read'],'read_ledger')
assert 0<ledger['autoIndexRows']<=120
assert any(p['plan'].startswith('CREATE AUTOMATIC INDEX') and p['visits']==120 for p in details['planNodes'])
assert any(p['plan'].startswith('MATERIALIZE ') and 'visits' not in p and 'runs' not in p for p in details['planNodes'])
print('PASS plan parents, sorting, materialization and estimated versus observed rows')
