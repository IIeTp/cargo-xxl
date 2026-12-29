"""Verify attribution and response shapes on the synthetic native benchmark."""
import json
import subprocess
import time
from pathlib import Path
from statistics import median
from profile_store import statements

root=Path(__file__).resolve().parents[1]
aggregates={'ledger','bankChannels','bankLinks','creditLinks','orders','saved','manual','pdd','arrivals','parcelStatuses','marketDetails','items','payments'}

def check_pages(row):
    counters=row['pages']
    assert counters.keys()=={'hits','misses','writes','spills'}
    assert all(isinstance(n,int) and n>=0 for n in counters.values())
    assert min(row['pageCache'][k] for k in ('beforeBytes','afterBytes'))>0
    for step in row.get('statements',[]):
        check_pages(step)
    if 'statements' in row:
        # Execution also includes preparation, so it may touch more pages.
        for key in counters:
            assert sum(s['pages'][key] for s in row['statements'])<=counters[key],key

def check_sqlite_memory(report):
    memory=report['sqliteMemory']
    assert 0<memory['beforeBytes']<=memory['peakBytes']
    assert 0<memory['afterBytes']<=memory['peakBytes']
    assert all(row['stepPeakExtraBytes']>=0 for row in report['sql'])
    assert all(row['sorts']>=0 and row['autoIndexRows']>=0 for row in report['sql'])
    assert all(0<=row['fullScanSteps']<=row['vmSteps'] for row in report['sql'])
    assert all(isinstance(row['reprepares'],int) and row['reprepares']>=0 for row in report['sql'])
    for row in report['sql']+report['exec']:
        check_pages(row)
    sites=report['allocationSites']
    totals=report['allocations'].get('build',report['allocations'])
    for key in ('calls','bytes'):
        assert sum(site[key] for site in sites)==totals[key],(sites,key,totals)
    for site in sites:
        assert isinstance(site['sqliteDeltaBytes'],int)
        source=(root/site['file']).read_text().splitlines()
        location=source[site['line']-1]
        macros=('PROFILE_PHASE(','PROFILE_DB_PHASE(','PROFILE_SQL_STEP(','PROFILE_SCRIPT_PHASE(')
        assert any(macro+site['name']+',' in location for macro in macros),location
        assert site['caller'] and site['bytes']>=site['calls']>=0

def check_source(report,row,file):
    source,=statements(root,file)
    assert row['source']==dict(file=file,line=source[1]),row['caller']
    prep,=[p for p in report['prepare'] if p['statement']==row['statement']]
    assert prep['source']==row['source']

def parcel_checks(report):
    return [q for q in report['sql'] if 'parcel_keys' in q['statement'] or
            q.get('source',{}).get('file')=='src/check-parcels.sql']

def check_storage(report,market=False):
    storage=report['storage']
    if storage is None:return # SQLite without dbstat
    for tree in storage.values():
        assert tree['entries']>=0
        assert 1<=tree['leaves']<=tree['pages']-tree['overflowPages']
        assert tree['overflowPages']>=0
        assert (tree['levels']==1)==(tree['pages']==1+tree['overflowPages'])
        assert 1<=tree['levels']<=tree['pages']-tree['leaves']-tree['overflowPages']+1
        assert tree['tableWithoutRowid'] is storage[tree['table']]['tableWithoutRowid']
    assert storage['orders']['tableWithoutRowid'] is False
    assert storage['pdd_details']['tableWithoutRowid'] is True
    names=['orders','orders_recipient','parcel_tracking','order_localization','pdd_details']
    if market:names+=['market_lines','market_allocations']
    for name in names:
        tree=storage[name]
        assert tree['pages']>0 and tree['bytes']%tree['pages']==0
        assert 0<tree['payloadBytes']<=tree['bytes']-tree['unusedBytes'] and tree['unusedBytes']>=0
        loc=tree['source']
        assert name in (root/loc['file']).read_text().splitlines()[loc['line']-1]
    assert storage['orders']['type']=='table'
    assert storage['orders_recipient']['type']=='index' and storage['orders_recipient']['table']=='orders'
    assert {name for name,item in storage.items() if item['table']=='pdd_details'}=={'pdd_details','pdd_finished'}
    assert any(item['table']=='orders' and item['source']==storage['orders']['source'] and item['type']=='index'
               for item in storage.values())
    assert all('dbstat' not in row['statement'] for row in report['sql']),'page accounting in timed work'

def check_boolean_encoding(report,file):
    query,=[row for row in report['sql'] if row.get('source',{}).get('file')==file]
    sites=[s for s in query['bytecode']['functionSites'] if s['name']=='json']
    assert sites and all(s['constantMask']==1 for s in sites),('avoid parsing a boolean per row',file)

def check_row_encoding(report,field,caller,metric):
    row,=[r for r in report['sql'] if r['caller']==caller]
    probe=row[metric]
    assert probe['items']==report['fields'][field]['items']
    assert probe['bytes']==report['fields'][field]['bytes']
    assert probe['joinedBytes']+2==probe['bytes']
    assert report['fields'][field]['joinedBytes']==probe['joinedBytes']
    assert probe['vmSteps']==row['vmSteps']
    utf8=probe['utf8']
    widths=[utf8[k] for k in ('oneByte','twoByte','threeByte','fourByte')]
    assert sum(i*count for i,count in enumerate(widths,1))==probe['joinedBytes']
    assert 8*utf8['asciiWords']<=widths[0] and 4*utf8['twoByteWords']<=widths[1]
    if field=='ledger':
        assert widths[0]==probe['joinedBytes']
        assert utf8['asciiWords']==widths[0]//8
    for key in ('withJson','withoutJson'):
        values=probe[key]['samplesMs']
        assert len(values)==7 and min(values)>=0
        assert median(values)==probe[key]['medianMs']
    assert probe['deltaMs']==median(a-b for a,b in zip(probe['withJson']['samplesMs'],
                                                       probe['withoutJson']['samplesMs']))
    for key in ('checkedCopy','rawCopy','tableCopy'):
        values=probe[key]['samplesMs']
        assert len(values)==7 and min(values)>=0 and median(values)==probe[key]['medianMs']
    assert probe['validationMs']==median(a-b for a,b in zip(probe['checkedCopy']['samplesMs'],
                                                            probe['rawCopy']['samplesMs']))
    assert probe['tableValidationMs']==median(a-b for a,b in zip(probe['tableCopy']['samplesMs'],
                                                                 probe['rawCopy']['samplesMs']))
    if hasattr(time,'CLOCK_THREAD_CPUTIME_ID'):
        for key in ('withJson','withoutJson','checkedCopy','rawCopy','tableCopy'):
            sample=probe[key]
            cpu=sample['cpuSamplesMs']
            assert len(cpu)==7 and min(cpu)>=0 and median(cpu)==sample['cpuMs']
            assert sample['offCpuMs']==median(max(0,t-c) for t,c in zip(sample['samplesMs'],cpu))
        for name,left,right in [('deltaCpuMs','withJson','withoutJson'),
                                ('validationCpuMs','checkedCopy','rawCopy'),
                                ('tableValidationCpuMs','tableCopy','rawCopy')]:
            assert probe[name]==median(a-b for a,b in zip(probe[left]['cpuSamplesMs'],
                                                          probe[right]['cpuSamplesMs']))

def check_compact_encoding(report):
    check_row_encoding(report,'orders','read_rows','orderEncoding')
    check_row_encoding(report,'ledger','read_ledger','ledgerEncoding')

def check_fields(report):
    check_sqlite_memory(report)
    fields=report['fields']
    # Include the quotes, colons, commas and outer braces of the object.
    expected=1+sum(len(json.dumps(key).encode())+2+field['bytes'] for key,field in fields.items())
    assert expected==report['bytes'],(expected,report['bytes'])
    for key,field in fields.items():
        assert field['encoder']==('sqlite' if key in aggregates else 'jansson'),key
        assert field['bytes']>0 and field['encodeMs']>=0 and field['releaseMs']>=0
    return fields

for loaded,payments in [(0,0),(10,60),(120,120)]:
    run=json.loads(subprocess.check_output([root/'build/profile-state','120',str(loaded),str(payments)]))
    assert run['orders']==120 and run['loaded']==loaded
    assert run['payments']==payments
    prices=run['prices']
    assert set(check_fields(prices))=={'version','deliveryUnchanged'}
    assert prices['bytes']<100 and not prices['allocation']
    assert not any(row['caller'] in ('snapshot','read_delivery','read_loads') for row in prices['sql'])
    assert any(row['caller']=='apply_orders' for row in prices['sql'])
    # Each table is delivered in one SQLite result. The decoded fields below
    # must still contain every transaction and order link, even when empty.
    queries=[row for row in run['read']['sql'] if row['caller']=='read_ledger']
    for aggregate in ('json_group_array','json_group_object'):
        query,=[row for row in queries if aggregate in row['statement']]
        assert query['rows']==1
    if payments==120:
        for file in ('src/read-pdd.sql','src/ledger.sql','src/read-credit-links.sql'):
            check_boolean_encoding(run['read'],file)
        ledger,=[row for row in run['read']['sql'] if row['caller']=='read_ledger' and 'bank_operations' in row['statement']]
        check_source(run['read'],ledger,'src/ledger.sql')
        assert not any('TEMP B-TREE' in step or step=='SCAN l' for step in ledger['plan']),ledger['plan']
        assert ledger['vmSteps']<110*payments,ledger['vmSteps']
        # Repeated labels and dates. The intermediate ledger and link
        # objects alone used another 24 Jansson allocations per purchase.
        assert run['read']['allocations']['build']['calls']<55*payments,run['read']['allocations']
    for action in ('read','edit'):
        report=run[action]
        fields=check_fields(report)
        assert fields['membership']['items']==loaded
        if action=='read':
            assert fields['orders']['items']==120 and fields['ledger']['items']==payments
            assert fields['saved']['items']==120 and fields['manual']['items']==0
            assert fields['bankLinks']['items']==payments and fields['pdd']['items']==120
            catalog,=[row for row in report['sql'] if row['caller']=='read_catalog']
            assert catalog['rows']==1 and 'json_group_object' in catalog['statement']
            check_source(report,catalog,'src/read-pdd.sql')
            orders,=[row for row in report['sql'] if row['caller']=='read_orders']
            assert orders['rows']==1 and 'json_group_array' in orders['statement']
            check_source(report,orders,'src/read-orders.sql')
            assert orders['plan'].count('SCAN manual_items')==1,orders['plan']
            assert orders['stepPeakExtraBytes']>=fields['orders']['bytes']
            assert not any('TEMP B-TREE' in step for step in orders['plan']),orders['plan']
        else:
            assert 'orders' not in fields and 'ledger' not in fields
        assert len(report['samplesMs'])==7
        assert report['medianMs']==sorted(report['samplesMs'])[3]
        assert report['bytes']>0 and report['encodeMs']>=0
        assert report['releaseMs']>=0 and report['responseMs']>=report['medianMs']
        for phase in ('build','encode'):
            stats=report['allocations'][phase]
            assert 0<stats['calls']<=stats['bytes']
        weights=[entry for entry in report['buffers'] if entry['caller']=='allocate_delivery']
        assert sum(entry['bytes'] for entry in weights)==2*4*(loaded//2),weights
        for entry in weights:
            assert entry['function']=='calloc' and entry['ms']>=0
            assert 'calloc(' in (root/entry['file']).read_text().splitlines()[entry['line']-1]
        # The state encoder writes into the application buffer. The edit
        # response is encoded into a buffer owned entirely by Jansson.
        buffers=[entry for entry in report['buffers'] if entry['caller']!='allocate_delivery']
        if action=='read':
            assert buffers[0]['function']=='malloc'
            assert buffers[-1]['bytes']>=report['bytes']+1
            for entry in buffers:
                assert entry['caller']=='encode_tables' and entry['file']=='src/store.c'
                assert entry['function']+'(' in (root/entry['file']).read_text().splitlines()[entry['line']-1]
                assert entry['ms']>=0 and entry['calls']==1
        else:
            assert not buffers
            assert report['allocations']['encode']['bytes']>=report['bytes']
        assert report['jsonPack']
        for row in report['jsonPack']:
            source=(root/row['file']).read_text().splitlines()
            # Clang expands __LINE__ on the closing line of multiline macros.
            # Verify that the exact format is in the statement at that line.
            statement='\n'.join(source[:row['line']]).rstrip().removesuffix(';').rsplit(';',1)[-1]
            assert 'json_pack("'+row['format']+'"' in statement,statement
            assert row['calls']>0 and row['ms']>=0
            assert row['allocations']['bytes']>=row['allocations']['calls']>0
        assert sum(row['weights'] for row in report['allocation'])==loaded//2
        for row in report['allocation']:
            assert row['caller']=='allocate_delivery' and row['function']=='cargo_allocate'
            assert row['calls']==1 and row['ms']>=0
            assert 'cargo_allocate(' in (root/row['file']).read_text().splitlines()[row['line']-1]
        assert any(row['caller']=='snapshot' for row in report['sql'])
        for row in report['sql']:
            source=(root/row['file']).read_text().splitlines()
            assert any(call in source[row['line']-1] for call in ('sqlite3_step(','PROFILE_NEXT(','PROFILE_SQL_STEP('))
            assert row['calls']>=row['rows']
            assert row['ms']>=0 and row['statement']
            assert row['vmSteps']>=row['rows']
            if row['statement'].startswith('SELECT') and row['rows']:
                assert row['plan'],row['statement']
    assert run['read']['bytes']>run['edit']['bytes']
    assert run['read']['allocations']['build']['calls']>run['edit']['allocations']['build']['calls']
    def orders_read(action):
        return sum(row['rows'] for row in run[action]['sql']
                   if row['caller']=='read_delivery' and 'load_items' in row['statement'])
    assert orders_read('read')==loaded
    assert orders_read('edit')==loaded,(loaded,orders_read('edit'))
    for row in run['read']['sql']:
        if row['caller'] in ('read_catalog','read_orders'):
            assert not any('SEARCH orders ' in step for step in row['plan']),row['plan']
        if row['caller']=='read_delivery' and 'load_items' in row['statement']:
            check_source(run['read'],row,'src/read-weights.sql')
            for fn in ('upper','replace','trim','nullif'):
                assert row['bytecode']['functions'][fn]==1,'normalizing a shipment label twice'
            assert not any('MATERIALIZE returned_orders' in step for step in row['plan'])
            # Only the small delivery query needs one indexed lookup per
            # load member. Never scan all orders or join them to themselves.
            assert sum('SEARCH orders ' in step for step in row['plan'])==1,row['plan']
            assert not any('SCAN orders' in step for step in row['plan']),row['plan']
for kind in ('auto','repeat','manual','split'):
    run=json.loads(subprocess.check_output([root/'build/profile-state','--ledger','120',kind]))
    assert run['orders']==120 and run['kind']==kind
    data=run['read']
    check_sqlite_memory(data)
    fields=check_fields(data)
    assert fields['ledger']['items']==240 and fields['creditLinks']['items']==(0 if kind in ('auto','repeat') else 120)
    ledger,=[q for q in data['sql'] if q['caller']=='read_ledger']
    check_source(data,ledger,'src/read-ledger.sql' if kind in ('auto','repeat') else 'src/read-plain-ledger.sql')
    if kind=='auto':assert 0<ledger['autoIndexRows']<=120
    check_row_encoding(data,'ledger','read_ledger','ledgerEncoding')
    if kind=='repeat':
        # A hundred identical candidate credits must not multiply the work
        # for each debit. Ambiguous refunds have no automatic link.
        assert ledger['vmSteps']<300*120,ledger['vmSteps']
    stages={row['name']:row['caller'] for row in data['allocationSites']}
    assert stages['select_ledger']==stages['copy_ledger']==stages['read_credit_links']=='read_ledger'
    links,=[q for q in data['sql'] if q['caller']=='read_credit_links' and 'bank_credit_links' in q['statement']]
    assert links['rows']==1
    copied,=[s for s in data['allocationSites'] if s['name']=='read_credit_links']
    assert copied['calls']<=4 and copied['bytes']>=fields['creditLinks']['bytes']
    check_source(data,links,'src/read-credit-links.sql')
for parts in (0,1,20):
    profile=json.loads(subprocess.check_output([root/'build/profile-state','--refund','120',str(parts)]))
    assert profile['orders']==120 and profile['parts']==parts
    data=profile['refund' if parts else 'parcel']
    check_sqlite_memory(data)
    assert data['medianMs']==median(data['samplesMs'])
    stages={row['name']:row['caller'] for row in data['allocationSites']}
    if parts:
        assert stages['check_credit']==stages['write_shares']=='replace_credit_links'
        assert stages['replace_credit_links']=='allocate_refund'
        insert,=[q for q in data['sql'] if q['statement'].startswith('INSERT INTO bank_credit_links')]
        assert insert['calls']==parts
        assert any('bank_links_payment' in step and 'SEARCH l ' in step for step in insert['plan']),insert['plan']
        assert insert['vmSteps']<300*parts
        credit,=[q for q in data['sql'] if q['statement'].startswith('SELECT byn FROM bank_operations')]
        assert credit['vmSteps']<180 and any('bank_amount_day' in step for step in credit['plan'])
    else:
        assert stages['locate_parcel']=='update_parcel'
        lookup,=[q for q in data['sql'] if q['statement'].startswith('SELECT parcel,r.id')]
        assert lookup['vmSteps']<150 and any('one_final_credit' in step for step in lookup['plan'])
    assert not any(q['fullScanSteps'] for q in data['sql'])
for history in (0,120):
    run=json.loads(subprocess.check_output([root/'build/profile-state','--payments',str(history)]))
    assert run['history']==history
    data=run['payment']
    check_sqlite_memory(data)
    fields=check_fields(data)
    assert fields['payments']['items']==history+1 and fields['recipients']['items']==1
    assert data['responseMs']>=data['medianMs']==median(data['samplesMs'])
    stages={row['name']:row['caller'] for row in data['allocationSites']}
    assert stages['apply_person']==stages['read_people']=='update_person'
    assert stages['read_payments']==stages['read_profiles']=='read_people'
    assert any(q['caller']=='apply_person' and 'payments_by_person' in ' '.join(q['plan']) for q in data['sql'])
    query,=[q for q in data['sql'] if q['caller']=='read_payments' and 'recipient_payments' in q['statement']]
    assert query['rows']==1 and 'json_group_array' in query['statement']
    packed,=[s for s in data['allocationSites'] if s['name']=='read_payments']
    assert packed['calls']<=4 and packed['bytes']>=fields['payments']['bytes']
for option in ([],['--edit']):
    manual=json.loads(subprocess.check_output([root/'build/profile-state','--manual','120','20',*option]))
    data=manual['manual']
    assert manual['orders']==120 and manual['items']==20 and manual['edit']==bool(option)
    check_sqlite_memory(data)
    assert data['medianMs']==median(data['samplesMs'])
    stages={row['name']:row['caller'] for row in data['allocationSites']}
    assert stages['write_manual']==stages['snapshot']=='save_manual'
    assert ('previous' in stages)==bool(option)
    assert all(stages[name]=='write_manual' for name in ('check_parcel','plan_payment','save_items'))
    check,=[q for q in data['sql'] if q['caller']=='check_parcel']
    assert check['fullScanSteps']<3,check['plan']
    assert any('parcel_tracking' in step for step in check['plan']),check['plan']
    assert not any('returned_orders' in step for step in check['plan'])
    check_source(data,check,'src/manual-parcel.sql')
    order_sql='UPDATE orders SET' if option else 'INSERT INTO orders('
    orders,=[q for q in data['sql'] if q['statement'].startswith(order_sql)]
    assert orders['calls']==20 and orders['rows']==0
    writes=[r for r in data['prepare'] if r['statement'].startswith(
        (order_sql,'INSERT INTO manual_items','INSERT INTO bank_links','INSERT INTO load_items'))]
    assert len(writes)==4 and all(r['calls']==1 for r in writes),[r['calls'] for r in writes]
    assert all(r['reprepares']==0 for r in data['sql'] if r['statement'] in {q['statement'] for q in writes})

for kind in ('item','parcel','bank'):
    removed=json.loads(subprocess.check_output([root/'build/profile-state','--remove','120',kind]))
    data=removed['remove']
    assert removed['orders']==120 and removed['kind']==kind
    check_sqlite_memory(data)
    assert data['medianMs']==median(data['samplesMs'])
    stages={row['name']:row['caller'] for row in data['allocationSites']}
    assert stages['apply_removal']=='remove_record'
    if kind=='bank':
        steps=[r for r in data['sql'] if r['caller']=='remove_step']
        assert len(steps)==3
        assert all(r['fullScanSteps']==0 for r in steps),[r['plan'] for r in steps]
    else:
        assert stages['remove_orders']=='apply_removal'
        assert stages['select_removal']==stages['delete_orders']=='remove_orders'
        lookup,=[r for r in data['sql'] if 'CREATE TEMP TABLE removing' in r['statement']]
        check_source(data,lookup,'src/select-removal.sql')
        # The removed parcel contains just two purchases. Scans of the
        # temporary set are fine, scans of the whole order history are not.
        assert lookup['fullScanSteps']<10 and lookup['vmSteps']<2000,lookup['plan']
        program,=[r for r in data['exec'] if r.get('source',{}).get('file')=='src/delete-orders.sql']
        expected=list(statements(root,'src/delete-orders.sql'))
        for row,(_,line,sql) in zip(program['statements'],expected,strict=True):
            assert row['line']==line and row['sql']==sql.splitlines()[0].strip(),row
            assert 0<=row['fullScanSteps']<=row['vmSteps'] and row['ms']>=0
            assert row['fullScanSteps']<10,row
        assert any(row['sql'].startswith('DELETE FROM orders') and row['changes']>=1 for row in program['statements'])

for size,changed in [(120,1),(120,60)]:
    moved=json.loads(subprocess.check_output([root/'build/profile-state','--assign',str(size),str(changed)]))
    data=moved['assign']
    assert moved['orders']==size and moved['changed']==changed
    check_sqlite_memory(data)
    assert data['medianMs']==median(data['samplesMs'])
    phases={row['name']:row['caller'] for row in data['allocationSites']}
    assert phases['change_load']==phases['snapshot']=='update_loads'
    assert phases['move_parcels']=='change_load'
    assert phases['collect_parcels']==phases['write_members']=='move_parcels'
    lookup,=[r for r in data['sql'] if r['caller']=='collect_parcels']
    assert lookup['rows']==changed
    assert lookup['fullScanSteps']==0,lookup['plan']
    assert any('parcel_tracking' in step for step in lookup['plan']),lookup['plan']
    # Resolve the selected label once before looking up its neighbours.
    # SQLite may emit separate candidate checks for each index branch.
    assert lookup['bytecode']['functions']['upper']<9,lookup['bytecode']['functions']
    assert not any('returned_orders' in step for step in lookup['plan'])
    check_source(data,lookup,'src/load-members.sql')
    assert any(r['caller']=='write_members' and r['calls']==changed for r in data['sql'])

varied=json.loads(subprocess.check_output([root/'build/profile-state','--varied','127']))
permuted=json.loads(subprocess.check_output([root/'build/profile-state','--varied','127','--shuffled']))
assert varied['sequence']=='ascending' and varied['read']['idDescents']==0
assert permuted['sequence']=='shuffled' and 40<permuted['read']['idDescents']<110
for field in ('orders','payments','loaded'):assert varied[field]==permuted[field]
assert varied['read']['bytes']==permuted['read']['bytes']
check_compact_encoding(permuted['read'])
assert varied['orders']==127 and varied['payments']==126 and varied['loaded']==102
mixed=varied['read']
assert mixed['connectionMutex'] is False
check_storage(mixed)
if mixed['storage'] is not None:
    assert mixed['storage']['orders']['levels']>1
    assert mixed['storage']['loads']['levels']==1
    assert mixed['storage']['bank_links']['overflowPages']==0
    for name in ('orders','pdd_details','order_localization','orders_recipient'):
        assert mixed['storage'][name]['entries']==127,name
    assert mixed['storage']['pdd_finished']['entries']==127//3
    assert mixed['storage']['items_by_load']['entries']==varied['loaded']
    assert mixed['storage']['pdd_refunds']['entries']==0
assert mixed['assigned']==varied['loaded']
fields=check_fields(mixed)
assert fields['orders']['items']==varied['orders'] and fields['ledger']['items']==varied['payments']
assert 'Широкая' not in json.dumps(varied,ensure_ascii=False)
check_compact_encoding(mixed)
row_query,=[row for row in mixed['sql'] if row['caller']=='read_rows']
text=row_query['orderEncoding']['utf8']
assert text['twoByteWords']>varied['orders'] and text['threeByte']>=varied['orders']
assert text['asciiWords']>varied['orders'] and text['fourByte']==0
# The ordered subquery should pass a single encoded row to the aggregate.
# Copying each of the 25 separate values back out defeats that optimization.
assert row_query['bytecode']['opcodes'].get('Copy',0)<25,row_query['bytecode']['opcodes']
for caller,path in [('read_rows','src/read-rows.sql'),('read_ledger','src/read-plain-ledger.sql')]:
    statement,=[row for row in mixed['sql'] if row['caller']==caller]
    check_source(mixed,statement,path)
    assert statement['vmSteps']>100 and not any('TEMP B-TREE' in line for line in statement['plan'])
print('PASS native order encoding costs with varied products, partial loads and payment history')
assert 'pageReads' not in row_query
if mixed['storage'] is not None:
    disk=json.loads(subprocess.check_output([root/'build/profile-state','--varied','127','--shuffled','--page-reads']))
    assert disk['read']['bytes']==permuted['read']['bytes'] and disk['read']['idDescents']==permuted['read']['idDescents']
    selection,=[q for q in disk['read']['sql'] if q['caller']=='read_rows']
    reads=selection['pageReads']
    assert {'orders','pdd_details','order_localization','sqlite_autoindex_bank_links_1','load_items'}<=reads.keys()
    assert 'bank_operations' not in reads and 'pdd_finished' not in reads
    for name,item in reads.items():
        tree=disk['read']['storage'][name]
        assert item['table']==tree['table'] and item['source']==tree['source']
        assert 0<item['distinct']<=tree['pages'] and 0<=item['repeatedMisses']<=item['misses']
        assert item['misses']-item['repeatedMisses']<=item['distinct']<=item['hits']+item['misses']
    for field in ('hits','misses'):
        assert sum(t[field] for t in reads.values())==selection['pages'][field]
    assert reads['pdd_details']['hits']>0
    assert not any('pageReads' in r for r in disk['read']['sql'] if r['caller']!='read_rows')
    print('PASS page cache accesses by order table and index, excluding other queries')

for count in (7,102):
    weighed=json.loads(subprocess.check_output([root/'build/profile-state','--varied','127','--shuffled',
                                               '--weighed-load',str(count)]))
    assert weighed['weighedLoad']==count and weighed['loaded']==weighed['read']['assigned']==102
    fields=check_fields(weighed['read'])
    assert fields['delivery']['items']==fields['estimatedGrams']['items']==count
    assert weighed['read']['idDescents']==permuted['read']['idDescents']
    weights,=[row for row in weighed['read']['sql'] if row['caller']=='read_delivery']
    assert weights['rows']==count,(weights['rows'],count)
    if count<weighed['loaded']:
        assert any('items_by_load' in line for line in weights['plan']),weights['plan']
        assert weights['fullScanSteps']<count
    check_source(weighed['read'],weights,'src/read-weights.sql')
    if count==weighed['loaded']:separate=weighed
print('PASS varied load size and estimated delivery without changing purchase order')

shared_load=json.loads(subprocess.check_output([root/'build/profile-state','--varied','127','--shuffled',
                                               '--weighed-load','102','--shared']))
assert shared_load['estimatedParcels']==1 and separate['estimatedParcels']==102
assert shared_load['read']['fields']['estimatedGrams']['items']==shared_load['weighedLoad']==102
assert shared_load['read']['fields']['delivery']['bytes']==separate['read']['fields']['delivery']['bytes']
# A single purchase per parcel needs the ID and the map entry. Avoid
# allocating an array and its backing buffer before a second purchase.
for sample in (separate,shared_load):
    build,=[site for site in sample['read']['allocationSites'] if site['name']=='read_delivery']
    assert build['calls']<4*sample['weighedLoad'],build
print('PASS native delivery profile compares a shared tracking number with individual parcels')

arrived=json.loads(subprocess.check_output([root/'build/profile-state','120','80','120','--arrivals']))
for action in ('new','repeat','missing'):
    scan=arrived['scan'][action]
    check_sqlite_memory(scan)
    assert scan['kind']==action and scan['medianMs']==median(scan['samplesMs'])
    match,=[r for r in scan['sql'] if r['caller']=='scan_arrival' and 'load_items' in r['statement']]
    check_source(scan,match,'src/read-scan.sql')
    assert match['rows']==1 and match['calls']==1
    assert any('SEARCH o USING INDEX parcel_tracking' in step for step in match['plan']),match['plan']
    assert match['vmSteps']<200 and not any('MATERIALIZE returned_orders' in step for step in match['plan'])
    assert any(site['name']=='find_parcel' and site['caller']=='scan_arrival' for site in scan['allocationSites'])
    assert any(r['statement'].startswith('INSERT INTO parcel_arrivals') for r in scan['sql'])==(action=='new')
fields=check_fields(arrived['read'])
assert fields['arrivals']['items']==80 and fields['parcelStatuses']['items']==40
assert fields['arrivals']['bytes']>fields['parcelStatuses']['bytes']>2
assert 'arrivals' not in check_fields(arrived['edit'])
rows,=[row for row in arrived['read']['sql'] if row['caller']=='read_arrivals']
assert rows['rows']==1
check_source(arrived['read'],rows,'src/read-arrivals.sql')
compact=json.loads(subprocess.check_output([root/'build/profile-state','120','80','120','--arrivals','--rows']))
read=compact['read']
assert 'storage' in read and (read['storage'] is None or read['storage']['load_items']['leaves']>0)
fields=check_fields(read)
assert fields['orders']['items']==fields['ledger']['items']==120
assert fields['bankChannels']['items']==8
assert 'membership' not in fields
assert read['assigned']==80
check_sqlite_memory(read)
sites={site['name']:site for site in read['allocationSites']}
assert sites['select_rows']['caller']==sites['copy_order_rows']['caller']=='read_rows'
assert sites['validate_order_rows']['caller']=='read_rows' and sites['validate_order_rows']['bytes']==0
assert sites['fetch_order_rows']['caller']=='read_rows' and sites['fetch_order_rows']['bytes']==0
# Retrieving an already encoded array must not allocate another SQLite
# buffer for the full result just to append a trailing NUL.
assert sites['fetch_order_rows']['sqliteDeltaBytes']<fields['orders']['joinedBytes'],sites['fetch_order_rows']
assert sites['validate_order_rows']['sqliteDeltaBytes']==sites['copy_order_rows']['sqliteDeltaBytes']==0
assert sum(site['sqliteDeltaBytes'] for site in read['allocationSites'])==(
    read['sqliteMemory']['afterBytes']-read['sqliteMemory']['beforeBytes'])
assert sites['select_rows']['calls']==0
assert sites['copy_order_rows']['bytes']>=fields['orders']['bytes']
assert sites['read_delivery']['caller']=='snapshot'
assert sites['allocate_loads']['caller']=='read_delivery'
assert sites['copy_ledger']['bytes']>=fields['ledger']['bytes']
assert sites['copy_ledger']['caller']=='read_ledger'
# One delivery and one estimate per missing weight, one delivery per
# measured weight. Allocating a second list of measured IDs would exceed this.
assert 80<=sites['allocate_loads']['calls']<3*80+40,sites['allocate_loads']
# Measured purchases need just one copy of the ID for weight and owner.
assert sites['read_delivery']['calls']<4*80+20,sites['read_delivery']
assert fields['ledger']['bytes']+fields['bankChannels']['bytes']<arrived['read']['fields']['ledger']['bytes']*0.65
compact_ledger,=[r for r in read['sql'] if r['caller']=='read_ledger' and 'bank_operations' in r['statement']]
check_source(read,compact_ledger,'src/read-plain-ledger.sql')
assert compact_ledger['bytecode']['opcodes'].get('Copy',0)<10
assert compact_ledger['bytecode']['functions']['group_concat']==1
assert not any('TEMP B-TREE' in line for line in compact_ledger['plan'])
assert fields['arrivals']['items']==80
assert 'rowFormat' in fields and not {'saved','bankLinks','pdd'}.intersection(fields)
assert read['bytes']<arrived['read']['bytes']
orders,=[row for row in read['sql'] if row['caller']=='read_rows']
assert orders['rows']==1 and not any('TEMP B-TREE' in line for line in orders['plan'])
check_source(read,orders,'src/read-rows.sql')
assert orders['plan'].count('SCAN manual_items')==1,orders['plan']
assert not any('SEARCH m ' in step and 'manual_items' in step and 'LEFT-JOIN' in step for step in orders['plan'])
check_compact_encoding(read)
bytecode=orders['bytecode']
assert sum(bytecode['opcodes'].values())==bytecode['instructions']>0
assert bytecode['instructions']<orders['vmSteps']
assert bytecode['functions']['json_array']==bytecode['functions']['group_concat']==1
assert 'printf' not in bytecode['functions'] and bytecode['opcodes'].get('Copy',0)<25
for function in ('trim','replace','upper','nullif'):
    assert bytecode['functions'][function]==1,'normalizing a tracking number twice'
assert bytecode['opcodes']['AggStep']==2
assert not any(row['caller'] in ('read_orders','read_catalog') for row in read['sql'])
assert sum(line in ('SCAN o','SCAN orders') for line in orders['plan'])==1,orders['plan']
assert not any(step.startswith('SEARCH orders ') for step in orders['plan']),'second lookup per purchase'
rounded=json.loads(subprocess.check_output([root/'build/profile-state','120','120','120','180']))
assert rounded['charge']==180
distribution,=rounded['read']['allocation']
assert distribution['weights']==60 and distribution['extraUnits']==30

for legacy in (False,True):
    args=[root/'build/profile-state','--statement','120']
    if legacy:args.append('--legacy')
    run=json.loads(subprocess.check_output(args))
    assert run['payments']==120 and run['legacy']==legacy
    for action in ('import','replay'):
        report=run[action]
        check_sqlite_memory(report)
        assert report['added']==(0 if legacy or action=='replay' else 120)
        assert report['unchanged']==(action=='replay')
        assert len(report['samplesMs'])==len(report['encode']['samplesMs'])==7
        assert report['medianMs']==median(report['samplesMs'])
        assert report['bytes']>0
        reclassify=legacy and action=='import'
        caller='write_payment'
        checks=[r for r in report['sql'] if r['statement'].startswith('SELECT 1 FROM bank_operations WHERE source IN (0,5)')]
        assert len(checks)==int(legacy)
        if legacy:
            assert checks[0]['rows']==int(reclassify) and checks[0]['fullScanSteps']==0
            assert any('bank_legacy' in step for step in checks[0]['plan'])
        inputs=[r for r in report['bindText'] if r['caller']==caller]
        assert inputs and all(r['copyBytes']==0 for r in inputs)
        assert sum(r['bytes'] for r in inputs)==20*120
        writes,=[r for r in report['sql'] if r['caller']==caller]
        check_source(report,writes,'src/reclassify-payment.sql' if reclassify else 'src/insert-payment.sql')
        assert writes['vmSteps']>0 and writes['caller']==caller
        assert writes['calls']==120 and writes['fullScanSteps']==writes['reprepares']==0
        if reclassify:
            assert sum('COVERING INDEX' in plan for plan in writes['plan'])==3
            assert not any('TEMP B-TREE' in plan for plan in writes['plan'])
        assert {r['caller'] for r in report['buffers']}=={'encode_rows','rank_payments'}
        buffers=[r for r in report['buffers'] if r['caller']=='encode_rows']
        main,=buffers
        assert main['function']=='malloc' and main['bytes']==report['bytes']

for existing in (1,15,60,117,120):
    run=json.loads(subprocess.check_output([root/'build/profile-state','--import','120','--existing',str(existing)]))
    report=run['import']
    assert run['orders']==120 and run['existing']==existing
    assert report['result']=={'added':120-existing,'updated':0,'skipped':existing}
    assert report['preserved']==existing
    group,=[q for q in report['sql'] if q['statement'].startswith('INSERT INTO orders(')]
    sizes={}
    for i in range(0,120,8):
        size=str(8-((i+8)*existing//120-i*existing//120))
        sizes[size]=sizes.get(size,0)+1
    assert group['insertedPerGroup']==sizes
    assert group['changes']>=120-existing
    assert group['source']==dict(file='src/insert-orders.sql',line=1)
    mixed=sum(n for size,n in sizes.items() if 0<int(size)<8)
    lookups=[q for q in report['sql'] if q['caller']=='inserted_ids']
    if mixed:
        lookup,=lookups
        emitted=sum(n*int(size) for size,n in sizes.items() if 0<int(size)<8)
        assert lookup['rows']==emitted and lookup['calls']==emitted+mixed
        assert not any('TEMP B-TREE' in step for step in lookup['plan'])
        assert lookup['fullScanSteps']<=emitted
    else:assert not lookups
for existing in (-1,121):
    bad=subprocess.run([root/'build/profile-state','--import','120','--existing',str(existing)],capture_output=True)
    assert bad.returncode and b'--existing' in bad.stderr
print('PASS overlapping PDD imports, preserved orders and direct insert counts per group')

for option in ('','--translate','--payments'):
    translations=option=='--translate'
    args=[root/'build/profile-state','--import','120']
    if option:args.append(option)
    run=json.loads(subprocess.check_output(args))
    report=run['import']
    if option=='--payments':
        assert run['payments']==120 and report['priced']==120
    check_sqlite_memory(report)
    assert len(report['samplesMs'])==7
    assert report['medianMs']==sorted(report['samplesMs'])[3]
    assert report['result']=={'added':120,'updated':0,'skipped':0}
    assert not any(row['statement'].startswith('UPDATE orders SET title=') for row in report['sql']),\
        'accepted PDD translations must be inserted with their orders'
    bindings=report['bindText']
    order,=[b for b in bindings if b['statement'].startswith('INSERT INTO orders(')]
    assert order['caller']=='import_orders' and order['calls']==10*120
    expected=0
    for i in range(1,121):
        expected+=len(('2026-03-31 13:15:12'+f'260331-{i:014d}'+'Товар商品OrangeZTO'+
                       f'TRACK{i:09d}'+'sample/demo.pngTest').encode())
        expected+=len(('Оранжевый' if translations else 'Orange').encode())
    assert order['bytes']==expected
    assert order['copyBytes']==0,'the order batch already owns these strings'
    group,=[q for q in report['sql'] if q['statement']==order['statement']]
    assert group['insertedPerGroup']=={'8':15}
    assert group['rows']==0 and group['calls']==15
    assert not any(q['caller']=='inserted_ids' for q in report['sql'])
    assert group['changes']==242,'orders, automatic flags, one recipient and their profile'
    check_storage(report)
    clash,=parcel_checks(report)
    assert clash['vmSteps']<50 and clash['fullScanSteps']==0,'no marketplace lines to check'
    assert group['source']==dict(file='src/insert-orders.sql',line=1)
    assert not any('TEMP B-TREE' in step for step in group['plan'])
    assert group['triggers']['localize_new_order']['entries']==120
    assert group['triggers']['localize_new_order']['bodyStarts']==120
    assert group['triggers']['recipient_on_import']['bodyStarts']==120
    assert group['triggers']['new_profile']['bodyStarts']==1
    assert any(s['trigger']=='localize_new_order' and s['name']=='glob' for s in group['bytecode']['functionSites'])
    targets={t['name']:t for t in group['bytecode']['writes']}
    for name,file in [('orders','schema.sql'),('orders_recipient','src/recipients.sql'),('parcel_tracking','src/loads.sql'),
                      ('orders_unpriced','src/bank.sql'),('order_localization','src/order-localization.sql')]:
        t=targets[name]
        assert t['source']['file']==file
        assert name in (root/file).read_text().splitlines()[t['source']['line']-1]
    assert targets['order_localization']['trigger']=='localize_new_order'
    assert targets['orders']['trigger'] is None and targets['orders']['type']=='table'
    assert targets['orders_recipient']['type']=='index' and targets['orders_recipient']['table']=='orders'
    assert any(t['type']=='index' and t['table']=='orders' and t['source']==targets['orders']['source']
               for t in targets.values()),'unique key belongs to the table definition'
    assert sum(b['calls'] for b in bindings if b['caller']=='save_pdd')==4*120+12
    for b in bindings:
        line=(root/b['file']).read_text().splitlines()[b['line']-1]
        assert 'sqlite3_bind_text(' in line and b['ms']>=0
        assert 0<=b['copyBytes']<=b['bytes']
        assert b['copyBytes']==(b['bytes'] if 'SQLITE_TRANSIENT' in line else 0)
    executions={row['statement']:row for row in report['sql']}
    # Both translated fields in this fixture are Cyrillic. The insert
    # trigger has already protected them, so even a no-op lookup is wasteful.
    assert not any(sql.startswith('INSERT INTO order_localization') for sql in executions)
    for prefix,count in [('INSERT INTO pdd_details',15),('INSERT INTO pdd_refunds',12)]:
        rows=[row for sql,row in executions.items() if sql.startswith(prefix)]
        assert sum(row['calls'] for row in rows)==count
        for row in rows:
            assert not any('SEARCH orders ' in step for step in row['plan']),row['plan']
            if prefix.startswith('INSERT INTO pdd_details'):
                assert row['source']==dict(file='src/insert-details.sql',line=1)
                assert row['caller']=='insert_details'
                assert row['changes']==120
                tables={t['name'] for t in row['bytecode']['writes']}
                assert tables=={'pdd_details','pdd_finished'}, tables
                assert not row['bytecode']['opcodes'].get('OpenEphemeral',0),'temporary set for stage validation'
            preparation,=[p for p in report['prepare'] if p['statement']==row['statement']]
            assert preparation['calls']==1 and preparation['ms']>=0,(prefix,preparation['calls'])
    assert all(p['calls']==1 for p in report['prepare'])
    matches=[row for row in report['exec'] if row['statement']=='bank_match']
    if option!='--payments':
        assert not matches,'no bank operations to reconcile'
    else:
        match,=matches
        assert match['caller']=='match_payments' and match['calls']==1 and match['ms']>=0
        expected=list(statements(root,'src/reconcile.sql'))
        assert match['source']==dict(file=expected[0][0],line=expected[0][1])
        for row,(file,line,sql) in zip(match['statements'],expected,strict=True):
            assert row['line']==line and row['sql']==sql.splitlines()[0].strip(),row
            assert row['stepPeakExtraBytes']>=0 and row['sorts']>=0 and row['autoIndexRows']>=0
            assert row['vmSteps']>0 and row['ms']>=0 and 0<=row['fullScanSteps']<=row['vmSteps'],row
        repeated,=[s for s in match['statements'] if s['sql'].startswith('WITH matches')]
        assert repeated['sorts']==repeated['autoIndexRows']==0
        ranked=[s for s in match['statements'] if s['sql'].startswith('CREATE TEMP TABLE repeat_')]
        assert len(ranked)==3 and sum(s['sorts'] for s in ranked)>=2
        assert all(not s['autoIndexRows'] for s in ranked)
        # All purchases were matched. No empty sorters are needed for
        # shared charges, surcharges or USD payments on the same import.
        skipped=[s for s in match['statements'] if s['sql'].startswith(('WITH possible','WITH targets','WITH shop_orders'))]
        assert len(skipped)==3 and all(not s['sorts'] for s in skipped)
        assert repeated['stepPeakExtraBytes']>0
        assert 0<sum(row['ms'] for row in match['statements'])<=match['ms']
        writes=[(row['sql'].split()[1],row['changes']) for row in match['statements'] if row['changes']]
        assert writes==[('matches',report['priced']),('INTO',report['priced']),('orders',report['priced'])],writes
    for phase in ('exec','prepare'):
        for row in report[phase]:
            line=(root/row['file']).read_text().splitlines()[row['line']-1]
            assert 'sqlite3_'+phase in line,line
for lines in (1,9,120):
    run=json.loads(subprocess.check_output([root/'build/profile-state','--catalog',str(lines)]))
    orders=lines+lines//4-lines//8
    assert run['orders']==orders and run['lines']==lines and run['omitted']==lines//8
    read=run['read']
    fields=check_fields(read)
    assert fields['pdd']['items']==fields['orders']['items']==orders
    check_boolean_encoding(read,'src/read-catalog.sql')
    assert read['catalog']==dict(lines=lines,split=lines//4-lines//8,renumbered=lines//8)
    compact=json.loads(subprocess.check_output([root/'build/profile-state','--catalog',str(lines),'--rows']))['read']
    assert compact['catalog']==read['catalog']
    check_compact_encoding(compact)
    details=check_fields(compact)
    assert 'rowFormat' in details and 'pdd' not in details
    assert details['marketDetails']['items']==lines
    assert compact['bytes']<read['bytes']
    metadata,=[row for row in compact['sql'] if row['caller']=='read_market_details']
    copies,=[site for site in compact['allocationSites'] if site['name']=='copy_market_details']
    assert copies['caller']=='read_market_details' and copies['bytes']>=details['marketDetails']['bytes']
    check_sqlite_memory(compact)
    assert metadata['rows']==lines and metadata['calls']==lines+1 and metadata['vmSteps']<100*orders
    assert not any('TEMP B-TREE' in step for step in metadata['plan']),metadata['plan']
    assert any('orders_without_cny' in step for step in metadata['plan']),'full order lookup for each box'
    check_source(compact,metadata,'src/read-market-details.sql')
    query,=[row for row in read['sql'] if row['caller']=='read_catalog']
    assert query['rows']==1 and query['vmSteps']>0 and 'market_allocations' in query['statement']
    check_source(read,query,'src/read-catalog.sql')
    if lines==120:
        # Do not copy every market label into another indexed temporary table.
        assert not any('AUTOMATIC COVERING INDEX' in step and 'order_id' in step for step in query['plan']),query['plan']

first_catalog=json.loads(subprocess.check_output([root/'build/profile-state','--catalog','1200','--rows']))['read']
check_compact_encoding(first_catalog)
simple,=[q for q in first_catalog['sql'] if q['caller']=='read_rows']
check_source(first_catalog,simple,'src/read-unlinked-rows.sql')
assert simple['vmSteps']<100*1350 and not any('TEMP B-TREE' in step for step in simple['plan'])
print('PASS first catalog uses the shorter order query without sorting')

for option,tracks in [([],300),(['--shared'],180)]:
    run=json.loads(subprocess.check_output([root/'build/profile-state','--market','240',*option]))
    assert run['lines']==240 and run['orders']==300 and run['shared']==bool(option)
    assert run['market']['tracks']==tracks and run['market']['result']['added']==300
    clash,=[q for q in run['market']['sql'] if 'count(DISTINCT a.line)' in q['statement']]
    assert clash['calls']==1 and clash['rows']==0 and clash['vmSteps']>0
    check_source(run['market'],clash,'src/check-parcels.sql')
    assert any('SEARCH orders USING INDEX parcel_tracking' in q for q in clash['plan'])
    if not option:assert clash['vmSteps']<30*run['orders'],'unique labels should not need owner lookups'
for mode in ('new','replay','update'):
    replay=mode=='replay'
    update=mode=='update'
    args=[root/'build/profile-state','--market','120']
    if mode!='new':args.append('--'+mode)
    run=json.loads(subprocess.check_output(args))
    assert run['lines']==120 and run['orders']==150 and run['replay']==replay
    report=run['market']
    check_storage(report,market=True)
    check_sqlite_memory(report)
    batch,=[site for site in report['allocationSites'] if site['name']=='market_batch']
    assert batch['caller']=='import_orders'
    packed=json.loads(subprocess.check_output([*args,'--compact']))
    assert packed['rowFormat']=='market-v1' and run['rowFormat']=='objects'
    compact=packed['market']
    assert compact['result']==report['result'] and compact['tracks']==report['tracks']
    check_sqlite_memory(compact)
    split,=[site for site in compact['allocationSites'] if site['name']=='market_batch']
    assert split['calls']<=batch['calls'] if replay else split['calls']<batch['calls']
    assert [(q['statement'],q['changes']) for q in compact['sql']]==[(q['statement'],q['changes']) for q in report['sql']]
    if mode=='new':
        assert 0<batch['calls']<=30*2*30,batch
    assert run['update']==update
    assert report['result']==dict(added=150 if mode=='new' else 0,skipped=120 if replay else 0,updated=150 if update else 0)
    inserts=[q for q in report['sql'] if q['statement'].startswith('INSERT INTO orders(')]
    if update:
        assert not inserts
    else:
        group,=[q for q in inserts if q['caller']=='insert_group']
        assert group['insertedPerGroup']==({'0':15} if replay else {'8':18})
        assert sum(q['calls'] for q in inserts if q['caller']!='insert_group')==(0 if replay else 6)
        assert not any(q['caller']=='inserted_ids' for q in report['sql'])
    assert len(report['samplesMs'])==7
    assert report['allocations']['calls']>0 and report['allocations']['bytes']>report['allocations']['calls']
    parts=[row for row in report['sql'] if row['statement'].startswith('SELECT a.part')]
    assert len(parts)==1 and parts[0]['file']=='src/market.c'
    if update:
        assert parts[0]['rows']==150 and parts[0]['calls']==270
        assert parts[0]['pages']['hits']>=150
        check_source(report,parts[0],'src/read-market-boxes.sql')
        assert sum(t['table']=='orders' and t['type']=='table' for t in parts[0]['bytecode']['reads'])==1
        assert not any('bank_credit_links' in q['statement'] for q in report['sql']),'status-only update checked locks'
        for sample in (report,compact):
            assert not any(q['caller']=='expand' for q in sample['jsonPack']),'rebuilt a box as a JSON object'
        assert compact['allocations']['calls']<120*7,'unnecessary allocations on status-only update'
    else:
        # A duplicate only needs the first surviving box, even for a split.
        assert parts[0]['rows']==(120 if replay else 0)
        assert 'bank_credit_links' not in parts[0]['statement']
        assert not any(row['caller']=='expand' for row in report['jsonPack'])
    # Do not copy unmodified input rows just to set a default part number.
    assert report['allocations']['calls']<120*dict(new=30,replay=8,update=45)[mode],report['allocations']
    for sql,n,source in [('INSERT INTO market_lines',120,'src/insert-market-lines.sql'),
                         ('INSERT INTO market_allocations',150,'src/insert-allocations.sql')]:
        rows=[row for row in report['sql'] if row['statement'].startswith(sql)]
        if mode=='new':
            statement,=rows
            assert statement['calls']==19 and statement['reprepares']==0
            assert statement['source']==dict(file=source,line=1)
            assert statement['changes']==n,'no need to rewrite identical split text and flags'
            if n==120:
                assert not statement['bytecode']['opcodes'].get('OpenEphemeral',0),'temporary index per market name check'
            if n==150:
                inheritance=statement['triggers']['inherit_market_line']
                assert inheritance['entries']==150 and inheritance['bodyStarts']==0
                assert inheritance['firstStatement'].startswith('UPDATE orders')
                assert inheritance['source']['file']=='src/market-views.sql'
                for trigger in ('recipient_on_change','localize_imported_text'):
                    nested=statement['triggers'][trigger]
                    assert nested['entries']==nested['bodyStarts']==0
        else:assert not rows
    for sql in ('SELECT a.part','INSERT INTO market_lines','INSERT INTO market_allocations'):
        preparations=sum(p['calls'] for p in report['prepare'] if p['statement'].startswith(sql))
        assert preparations==(0 if mode!='new' and sql.startswith('INSERT') else 1),(sql,preparations)
bulk=json.loads(subprocess.check_output([root/'build/profile-state','--market','821','--compact']))['market']
assert bulk['result']==dict(added=1026,skipped=0,updated=0)
for caller,path in [('insert_group','src/insert-bulk-orders.sql'),('insert_details','src/insert-bulk-details.sql')]:
    statement,=[q for q in bulk['sql'] if q['caller']==caller]
    assert statement['calls']==32 and statement['reprepares']==0,caller
    assert statement['pages']['hits']>1024
    assert statement['pageCache']['afterBytes']>statement['pageCache']['beforeBytes']
    check_source(bulk,statement,path)
    if caller=='insert_group':assert statement['insertedPerGroup']=={'32':32}
assert sum(q['calls'] for q in bulk['sql'] if q['caller']=='execute')==66

for option in ('','--tracking','--mixed-tracking','--pending','--unrelated','--other-shop','--other-amount'):
    tracking=option in ('--tracking','--mixed-tracking')
    args=[root/'build/profile-state','--refresh','120','3']
    if option:args.append(option)
    run=json.loads(subprocess.check_output(args))
    assert (run['orders'],run['changed'],run['tracking'])==(120,3,tracking)
    refresh=run['refresh']
    check_sqlite_memory(refresh)
    assert refresh['result']==dict(added=0,updated=3,skipped=0)
    bound,=[b for b in refresh['bindText'] if b['caller']=='import_orders']
    assert bound['calls']==27 and bound['bytes']>0 and not bound['copyBytes']
    assert len(refresh['samplesMs'])==7
    details=[row for row in refresh['sql'] if row['caller']=='save_pdd']
    assert details and all(row['calls']==3 for row in details)
    assert not any('SEARCH orders ' in step for row in details for step in row['plan']),details
    assert sum(row['vmSteps'] for row in details)<3*100,'updating existing details processed an insert'
    checks=[row for row in refresh['sql'] if row.get('source',{}).get('file')=='src/check-order.sql']
    assert len(checks)==1 and checks[0]['calls']==3 and checks[0]['fullScanSteps']==0
    assert any('SEARCH orders ' in step for step in checks[0]['plan'])
    assert any('SEARCH d USING PRIMARY KEY' in step for step in checks[0]['plan'])
    edits=[row for row in refresh['sql'] if 'UPDATE orders SET' in row['statement']]
    assert len(edits)==int(tracking),'a status refresh must not execute a purchase update'
    if tracking:
        edit,=edits
        assert edit['calls']==1 and 'SET carrier=' in edit['statement']
        assert 'OpenEphemeral' not in edit['bytecode']['opcodes'],'temporary table on each single-order update'
        rekey=edit['triggers']['parcel_rekey']
        receipt=edit['triggers']['parcel_rekey_receipt']
        assert rekey['entries']==1 and rekey['plan']
        assert receipt['entries']==int(option=='--mixed-tracking')
        for name,trigger in edit['triggers'].items():
            src=trigger['source']
            assert name in (root/src['file']).read_text().splitlines()[src['line']-1]
        assert rekey['source']['file']==receipt['source']['file']=='src/arrivals.sql'
    if option in ('--pending','--unrelated','--other-shop','--other-amount'):
        unrelated=option!='--pending'
        assert run['payments']==119+unrelated and refresh['unpriced']==1
        assert refresh['unused']==int(unrelated)
        assert not parcel_checks(refresh)
        assert not any(row['statement']=='bank_match' for row in refresh['exec']),option
        guard,=[row for row in refresh['sql'] if row['caller']=='match_payments']
        assert guard['rows']==0 and guard['vmSteps']<35*run['payments'],guard
        assert any('bank_day_amount' in step and 'day=?' in step for step in guard['plan'])
        check_source(refresh,guard,'src/matchable.sql')
        continue
    assert not any(row['statement']=='bank_match' for row in refresh['exec']),'all orders already priced'
    guard,=[row for row in refresh['sql'] if row['caller']=='match_payments']
    assert guard['vmSteps']<100 and guard['rows']==0,guard
    assert any('orders_unpriced' in step for step in guard['plan']),guard['plan']
    if tracking:
        checks=parcel_checks(refresh)
        assert len(checks)==2
        if option=='--mixed-tracking':
            assert refresh['marketOrders']==117 and refresh['loads']==2
            assert refresh['movedReceipt']==1
            assert edit['fullScanSteps']==0,'moving the receipt scanned unrelated orders'
            assert any('USING INDEX parcel_tracking' in step for step in rekey['plan'])
            assert all(row['caller']=='import_orders' and row['calls']==1 for row in checks)
            for row in checks:
                assert any('USING INDEX parcel_tracking' in step for step in row['plan']),row['plan']
            assert sum(row['vmSteps'] for row in checks)<1800,'tracking correction scanned unrelated parcels'
            # Only the first status update also changes the tracking number.
            many=json.loads(subprocess.check_output([root/'build/profile-state','--refresh','400','300',option]))
            checks=parcel_checks(many['refresh'])
            assert len(checks)==2 and sum(row['vmSteps'] for row in checks)<1800,'status-only rows entered parcel checks'
        else:
            assert sum(row['vmSteps'] for row in checks)<40*run['orders'],'unnecessary parcel grouping in a single load'
    else:
        assert not parcel_checks(refresh), 'status change rescanned parcels'
for option in ('--tracking','--mixed-tracking','--tracking-only'):
    run=json.loads(subprocess.check_output([root/'build/profile-state','--refresh','400','300',option]))
    refresh=run['refresh']
    moves=300 if option=='--tracking-only' else 1
    assert refresh['trackingChanges']==moves
    assert refresh['result']==dict(added=0,updated=300,skipped=0)
    edit,=[r for r in refresh['sql'] if 'UPDATE orders SET' in r['statement']]
    assert edit['triggers']['parcel_rekey']['entries']==moves
    if option=='--tracking-only':
        assert edit['changes']==300
        assert 'localize_imported_text' not in edit['triggers']
        targets={t['name'] for t in edit['bytecode']['writes']}
        assert 'parcel_tracking' in targets and not {'orders_unpriced','orders_without_cny'}&targets
        assert refresh['movedReceipt']==0 and refresh['loads']==1
        assert not any(r['caller']=='save_pdd' for r in refresh['sql']),'second metadata lookup'
for option in ('--price','--force','--product'):
    run=json.loads(subprocess.check_output([root/'build/profile-state','--refresh','120','80',option]))
    refresh=run['refresh']
    assert refresh['result']==dict(added=0,updated=80,skipped=0)
    assert refresh['trackingChanges']==0 and refresh['priceChanges']==(0 if option=='--force' else 80)
    assert refresh['unpriced']==refresh['unused']==0
    edits=[r for r in refresh['sql'] if 'UPDATE orders SET' in r['statement']]
    if option=='--force':
        assert not edits
        assert any(r['caller']=='match_payments' for r in refresh['sql'])
    elif option=='--price':
        edit,=edits
        assert edit['changes']==80 and 'SET qty=' in edit['statement']
        assert 'parcel_tracking' not in {t['name'] for t in edit['bytecode']['writes']}
        assert not edit.get('triggers')
    else:
        edit,=edits
        assert edit['changes']==80
        check_source(refresh,edit,'src/update-order.sql')
for option in ('--unchanged','--missing-details'):
    run=json.loads(subprocess.check_output([root/'build/profile-state','--refresh','120','80',option]))
    refresh=run['refresh']
    check_sqlite_memory(refresh)
    same=option=='--unchanged'
    assert refresh['result']==dict(added=0,updated=0 if same else 80,skipped=80 if same else 0)
    assert not parcel_checks(refresh)
    assert any(row['caller']=='match_payments' for row in refresh['sql'])!=same
    details=[row for row in refresh['sql'] if row['caller']=='save_pdd']
    if same:
        assert not details,'replay revisited metadata after comparing the order'
        assert not any(row['changes'] for row in refresh['sql'])
    else:
        assert details and all(row['calls']==80 for row in details)
        assert any(row['statement'].startswith('INSERT INTO pdd_details') for row in details)
        assert not any(row['statement'].startswith('UPDATE pdd_details') for row in details)
for owned,loaded in [(0,0),(7,60),(7,120),(120,120)]:
    run=json.loads(subprocess.check_output([root/'build/profile-state','--report','120',str(owned),str(loaded)]))
    assert (run['orders'],run['owned'],run['loaded'])==(120,owned,loaded)
    report=run['report']
    assert check_fields(report)['items']['items']==owned
    # One shared load should require a fixed number of Jansson objects,
    # independent of the number of purchases included in the report.
    site,=[s for s in report['allocationSites'] if s['name']=='report_rows']
    assert site['calls']<40,site
    copied,=[s for s in report['allocationSites'] if s['name']=='copy_report_items']
    assert copied['bytes']>=report['fields']['items']['bytes'] and copied['calls']<=4
    assert any(r['function']=='malloc' and r['caller']=='encode_tables' for r in report['buffers'])
    assert report['medianMs']==sorted(report['samplesMs'])[3]
    assert report['items']==owned and report['bytes']>0
    assert any(row['caller']=='personal_report' and row['rows']==1 for row in report['sql'])
    assert not any(row['caller'] in ('read_ledger','read_pdd','read_catalog') for row in report['sql'])
    assert not any('bank_operations' in row['statement'] for row in report['sql'])
    if not owned:assert sum(row['rows'] for row in report['sql'])<10
    if owned==7 and loaded==120:
        # A shared load needs all measured weights for rounding. Constructing
        # the full membership and per-parcel estimates used 1677 allocations.
        assert report['allocation'][0]['weights']==60
        assert report['allocations']['build']['calls']<1100,report['allocations']
    if owned:
        weights,=[row for row in report['sql'] if row['caller']=='read_delivery' and 'load_items' in row['statement']]
        assert weights['rows']==loaded//2,weights['rows']
        check_source(report,weights,'src/report-weights.sql')
        # An unrelated refund history must not be indexed for a single
        # recipient's report. Both evidence sources have permanent indexes.
        assert not any('returned_orders' in step or 'AUTOMATIC' in step for step in weights['plan']),weights['plan']
    if owned==120:
        # No scan history in this fixture. Avoid normalizing the tracking
        # number twice and looking up empty tables for every purchase.
        purchases,=[r for r in report['sql'] if r['caller']=='report_rows' and 'orders_recipient' in ' '.join(r['plan'])]
        check_source(report,purchases,'src/report.sql')
        assert purchases['vmSteps']<150*owned,purchases['vmSteps']
    indexed={row['caller']:row for row in report['sql'] if 'orders_recipient' in ' '.join(row['plan'])}
    assert indexed['report_rows']['rows']==owned
    assert not any('TEMP B-TREE FOR ORDER BY' in step for step in indexed['report_rows']['plan'])
    if owned:assert {'read_loads','read_delivery'}<=indexed.keys(),list(indexed)
for mode in ('sync','market','state','statement'):
    subprocess.run([root/'build/profile-state','--check-'+mode+'-memory'],check=True)
def check_sync_encoding(sync):
    # The plan is already validated. Building the transport must not
    # allocate a temporary Jansson object for every purchase or alias.
    assert sync['allocations']['encode']['calls']==0,sync['allocations']['encode']
    buffer,=[b for b in sync['buffers'] if b['caller']=='encode_pdd']
    assert buffer['caller']=='encode_pdd' and buffer['function']=='malloc' and buffer['calls']==1
    assert sync['bytes']+1<=buffer['bytes']<=sync['bytes']*1.1+3
    assert 'malloc(' in (root/buffer['file']).read_text().splitlines()[buffer['line']-1]

sync=json.loads(subprocess.check_output([root/'build/profile-state','--sync','120']))['sync']
check_sqlite_memory(sync)
check_sync_encoding(sync)
assert sync['items']==120 and sync['responseMs']>=sync['medianMs']
assert not any(row['caller']=='read_pdd' for row in sync['jsonPack'])
assert sync['allocations']['build']['calls']<=3
plan,=[row for row in sync['sql'] if row['caller']=='read_pdd']
check_source(sync,plan,'src/read-sync-json.sql')
assert plan['rows']==1 and plan['bytecode']['functions']['json_group_object']==2
sites=plan['bytecode']['functionSites']
assert all(s['address']>=0 and s['trigger'] is None for s in sites)
assert {k:sum(s['name']==k for s in sites) for k in {s['name'] for s in sites}}==plan['bytecode']['functions']
aggregates=[s for s in sites if s['name']=='json_group_object']
assert all(a['opcode']=='AggStep' and 'constantMask' not in a for a in aggregates)
assert all(s['constantMask']>=0 for s in sites if s['opcode']!='AggStep')
assert any(s['name']=='substr' and s['constantMask']&7==6 for s in sites)
check_boolean_encoding(sync,'src/read-sync-json.sql')
assert not any('TEMP B-TREE' in line for line in plan['plan'])
# EXPLAIN includes both branches, but only one 120-row pass executes.
assert sum('SCAN orders' in line for line in plan['plan'])==2,plan['plan']
assert plan['fullScanSteps']==119,plan
assert plan['bytecode']['functions']['upper']==1
assert 'title_ru' not in plan['statement'] and 'sku_id' not in plan['statement']
for shuffle in ([],['--shuffled']):
    sample=json.loads(subprocess.check_output([root/'build/profile-state','--varied','127','--sync',*shuffle]))
    plan=sample['sync']
    assert sample['loaded']==102 and sample['payments']==126 and sample['orders']==plan['items']==127
    assert plan['days']==4 and plan['refresh']==85 and plan['refunded']==plan['aliases']==0
    assert plan['idDescents']==(permuted if shuffle else varied)['read']['idDescents']
    check_sync_encoding(plan)
    check_sqlite_memory(plan)
    query,=[r for r in plan['sql'] if r['caller']=='read_pdd']
    check_source(plan,query,'src/read-sync-json.sql')
    assert query['rows']==1 and not any('TEMP B-TREE' in line for line in query['plan'])
    assert 'Широкая' not in json.dumps(sample,ensure_ascii=False)
print('PASS extension sync on the same ascending and shuffled catalog as concurrent HTTP reads')
for size,expected in [(120,(132,72,24,12,12)),(12,(13,6,2,2,1))]:
    run=json.loads(subprocess.check_output([root/'build/profile-state','--sync',str(size),'--mixed']))
    sync=run['sync']
    check_sqlite_memory(sync)
    check_sync_encoding(sync)
    assert run['orders']==size and run['mixed']
    assert tuple(sync[k] for k in ('items','refresh','refunded','days','aliases'))==expected,sync
    probe,plan=[row for row in sync['sql'] if row['caller']=='read_pdd']
    check_source(sync,probe,'src/read-sync-json.sql')
    check_source(sync,plan,'src/read-sync.sql')
    # EXPLAIN shows underlying table opens even when the query plan only
    # names a partial index. One cursor can be reopened on several indexes.
    for sql in (plan,probe):
        bytecode=sql['bytecode']
        reads=bytecode['reads']
        assert len(reads)==sum(bytecode['opcodes'].get(op,0) for op in ('OpenRead','ReopenIdx'))
        assert len({r['address'] for r in reads})==len(reads)
        assert all(r['cursor']>=0 and r['trigger'] is None for r in reads)
        indexes={r['name']:r for r in reads}
        assert indexes['orders']['source']['file']=='schema.sql'
        finished=indexes['pdd_finished']
        assert finished['type']=='index' and finished['table']=='pdd_details'
        assert finished['source']['file']=='src/workspace.sql'
        assert 'pdd_finished' in (root/'src/workspace.sql').read_text().splitlines()[finished['source']['line']-1]
        assert 'pdd_details' not in indexes,'sync unnecessarily opens the metadata table for completed orders'
        assert any(t['table']=='pdd_refunds' and t['source']['file']=='src/bank.sql' for t in reads)
    assert probe['fullScanSteps']==0,probe['plan']
    assert plan['rows']==size
    assert sync['bytes']>size*40
    assert not any(row['caller']=='read_pdd' for row in sync['jsonPack'])
    assert sync['allocations']['build']['calls']<size,'allocating an object for every ID in a mixed sync plan'
    assert all(b['caller'] in ('encode_pdd','sync_row') for b in sync['buffers'])
    aliases,=[site for site in sync['allocationSites'] if site['name']=='sync_aliases']
    assert aliases['caller']=='read_pdd'
    assert aliases['calls']<=4*sync['aliases']+10,aliases
print('PASS native state timing, source attribution, delivery consistency, import, reports and extension sync')
