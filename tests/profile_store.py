"""Time the statement import and reconciliation SQL on isolated synthetic orders."""
import argparse
import json
import re
import sqlite3
from datetime import date,timedelta
from pathlib import Path
from statistics import median
from time import perf_counter_ns

ROOT=Path(__file__).resolve().parents[1]
CASES=('exact','sparse','history','repeat','fee','fee-same-time','empty','usd','usd-ambiguous','midnight',
       'batch','batch-same-time','batch-fee','shops','legacy','legacy-tail')
STEP_INTERVAL=100

def statements(root,name):
    source=(root/name).read_text()
    start=None
    sql=''
    for line,raw in enumerate(source.splitlines(keepends=True),1):
        if start is None:
            if not raw.strip() or raw.lstrip().startswith('--'):continue
            start=line
        sql+=raw
        if sqlite3.complete_statement(sql):
            yield name,start,sql
            start=None
            sql=''
    if sql:raise ValueError(f'Incomplete statement in {name} at line {start}')

def fixture(root,count,case):
    db=sqlite3.connect(':memory:',isolation_level=None,cached_statements=0)
    db.execute('PRAGMA foreign_keys=ON')
    for name in ('schema.sql','src/recipients.sql','src/bank.sql','src/loads.sql','src/upgrade-first-load.sql','src/arrivals.sql',
                 'src/order-localization.sql','src/workspace.sql','src/localize-existing.sql','src/market-views.sql'):
        db.executescript((root/name).read_text())
    return db,populate(db,count,case)

def populate(db,count,case):
    orders=[]
    payments=[]
    usd=case.startswith('usd')
    legacy=case.startswith('legacy')
    shops=legacy or case=='shops'
    last_only=case in ('sparse','history','legacy-tail')
    for i in range(count):
        if case in ('batch-same-time','batch-fee'):
            day='2026-01-01'
            group=i//2
            amount=100*(count+1)+2*group
            orders.append((f'{i:09d}',day+' 11:15:00',amount,f'TRACK{group}'))
            if i%2:
                total=2*amount
                paid=(total*103+50)//100 if case=='batch-fee' else total
                payments.append(dict(date=day,posted=day,cny=-paid,byn=-amount,fee=0,pdd=True,retail=True))
            continue
        if case in ('midnight','batch'):
            day='2026-01-01'
            previous=case=='midnight'
            group=i if previous else i//2
            stamp=('2026-01-02 01:' if previous else day+' 11:')+f'{group//60%60:02d}:{group%60:02d}'
            orders.append((f'{i:09d}',stamp,1000,f'TRACK{group}'))
            if previous or i%2:
                total=1000 if previous else 2000
                payments.append(dict(date=day,posted=day,cny=-total,byn=-total//2,fee=0,pdd=True,retail=True))
            continue
        same_time=case=='fee-same-time'
        offset=0 if same_time or case=='usd-ambiguous' else i if usd else i//40
        day=(date(2026,1,1)+timedelta(days=offset)).isoformat()
        amount=100*(count+1)+(0 if case=='repeat' else i)
        cost=amount//2
        paid=(amount*103+50)//100 if case in ('fee','fee-same-time') else amount
        key=f'a8-{i:032x}' if usd else f'{i:09d}'
        if shops:key=('dw-' if i%2 else 'tb-')+f'{i:032x}'
        orders.append((key,f'{day} 11:00:{0 if same_time else i%40:02d}',amount,f'TRACK{i}'))
        if last_only and i!=count-1:continue
        if usd:
            payments.append(dict(date=day,posted=day,usd=-(amount//7),byn=-cost,fee=0,market='1688',retail=True))
        elif shops:
            payments.append(dict(date=day,posted=day,cny=-amount,byn=-cost,fee=0,market='dewu' if i%2 else 'taobao',retail=True))
        elif case!='empty':
            payments.append(dict(date=day,posted=day,cny=-paid,byn=-cost,fee=0,pdd=True,retail=True))
    db.execute('BEGIN')
    db.executemany("""INSERT INTO orders(id,ordered_at,cny,tracking,title,variant,original,sku,qty,carrier,image_path)
                      VALUES(?,?,?,?,'Test','','Product','',1,'','demo.jpg')""",orders)
    if last_only:
        db.execute("UPDATE orders SET cost=cny/2,currency='BYN' WHERE position<?",(count,))
    if case=='history':
        db.execute("""INSERT INTO bank_operations
                      SELECT position,substr(ordered_at,1,10),substr(ordered_at,1,10),-cny,-cost,0,1,1,1
                      FROM orders WHERE cost IS NOT NULL""")
        db.execute("INSERT INTO bank_links SELECT id,position,'exact',cost FROM orders WHERE cost IS NOT NULL")
    if usd or shops:
        db.execute("""INSERT INTO market_lines
                      SELECT id,CASE substr(id,1,2) WHEN 'dw' THEN 'dewu' WHEN 'tb' THEN 'taobao' ELSE '1688' END,
                             'test',id,'line' FROM orders""")
        db.execute("INSERT INTO market_allocations SELECT id,id,1 FROM orders")
    if legacy:
        db.execute("""INSERT INTO bank_operations
                      SELECT position+100000,substr(ordered_at,1,10),substr(ordered_at,1,10),-cny,-cny/2,0,1,
                             CASE WHEN id GLOB 'dw-*' THEN 5 ELSE 0 END,1 FROM orders""")
    db.execute('COMMIT')
    return json.dumps(payments,separators=(',',':'))

def expected_links(count,case):
    if case in ('sparse','legacy-tail'):return 1
    if case=='empty' or case in ('midnight','usd-ambiguous') and count>1:return 0
    if case=='batch':return 2 if count//2==1 else 0
    if case.startswith('batch-'):return count//2*2
    return count

def import_stages(db,sql,line,args):
    # import-bank.sql has a single virtual table, json_each(?1). Count its
    # bytecode read sites, including branches that not every row takes.
    reads=dict(key=0,value=0)
    for _,op,_,column,*_ in db.execute('EXPLAIN '+sql,args):
        if op=='VColumn' and column in (0,1):
            reads[('key','value')[column]]+=1
    # Each top-level CTE in this file starts on its own line. Probe it
    # separately before the INSERT, retaining dependencies and binding.
    # Force projection of its fields even when counting is sufficient.
    stages=[]
    parts=list(re.finditer(r'^(?:WITH |\), )(\w+) AS (?:MATERIALIZED )?\(',sql,re.M))
    for i,part in enumerate(parts):
        name=part[1]
        end=parts[i+1].start() if i+1<len(parts) else sql.rindex('\n)')+1
        prefix=sql[:part.start(1)]+name+' AS MATERIALIZED ('+sql[part.end():end]
        start=perf_counter_ns()
        count=db.execute(prefix+f') SELECT count(*) FROM "{name}"',args).fetchone()[0]
        elapsed=(perf_counter_ns()-start)/1e6
        stages.append(dict(name=name,line=line+sql.count('\n',0,part.start()),rows=count,ms=elapsed))
    return reads,stages

def execute(db,program,payload,details,interval=STEP_INTERVAL):
    elapsed=[]
    inspect_indexes=details is not None and db.execute(
        "SELECT sqlite_compileoption_used('ENABLE_DBSTAT_VTAB')").fetchone()[0]
    db.execute('BEGIN IMMEDIATE')
    for name,line,sql in program:
        args=(payload,) if name=='src/import-bank.sql' else ()
        if details is not None:
            if name=='src/import-bank.sql':reads,stages=import_stages(db,sql,line,args)
            plan=[row[3] for row in db.execute('EXPLAIN QUERY PLAN '+sql,args)]
            before=db.total_changes
            steps=0
            def progress():
                nonlocal steps
                steps+=interval
                return 0
            db.set_progress_handler(progress,interval)
        start=perf_counter_ns()
        rows=db.execute(sql,args).fetchall()
        elapsed.append((perf_counter_ns()-start)/1e6)
        if details is not None:
            db.set_progress_handler(None,0)
            row=dict(file=name,line=line,sql=sql.splitlines()[0].strip(),plan=plan,steps=steps,
                     rows=len(rows),changes=db.total_changes-before)
            if name=='src/import-bank.sql':row.update(jsonEachReads=reads,stages=stages)
            # CREATE TABLE AS does not contribute to SQLite's change count.
            table=re.match(r'CREATE TEMP TABLE (\w+) AS\b',sql,re.I)
            if table:
                row['materializedRows']=db.execute(f'SELECT count(*) FROM temp."{table[1]}"').fetchone()[0]
            # Inspect each temporary B-tree immediately after creation.
            # Its size can be much smaller than the input for a partial index.
            index=re.match(r'CREATE (?:UNIQUE )?INDEX (\w+) ON ',sql,re.I)
            if inspect_indexes and index:
                entries,pages,size,used=db.execute("""
                    SELECT sum(ncell),count(*),sum(pgsize),sum(payload)
                    FROM dbstat('temp') WHERE name=?
                """,(index[1],)).fetchone()
                row['index']=dict(name=index[1],rows=entries,pages=pages,bytes=size,payloadBytes=used)
            details.append(row)
        if name=='src/matchable.sql' and not rows:
            priced=0
            break
    else:
        priced=db.execute('SELECT changes()').fetchone()[0]
    db.execute('COMMIT')
    return elapsed,priced

def profile(root,count,case,runs,guard=False):
    if count<1 or runs<1 or case not in CASES:raise ValueError('Invalid benchmark parameters')
    program=list(statements(root,'src/reconcile.sql'))
    if guard:program[:0]=statements(root,'src/matchable.sql')
    if case!='empty':program[:0]=statements(root,'src/import-bank.sql')
    expected=expected_links(count,case)
    # Short-circuited queries can finish before the first sampled callback.
    interval=1 if count<=100 else STEP_INTERVAL
    actions={name:dict(statements=[],samplesMs=[]) for name in ('import','replay')}
    timings={name:[] for name in actions}
    # One warm-up, timed runs, then a separate pass for plans and VM steps.
    for run in range(-1,runs+1):
        db,payload=fixture(root,count,case)
        try:
            for name,action in actions.items():
                details=action['statements'] if run==runs else None
                elapsed,priced=execute(db,program,payload,details,interval)
                linked=db.execute("""SELECT count(*) FROM orders o JOIN bank_links l ON l.order_id=o.id
                                     WHERE o.cost=o.cny/2 AND o.cost=l.share AND o.currency='BYN'""").fetchone()[0]
                operations=db.execute('SELECT count(*) FROM bank_operations').fetchone()[0]
                total=db.execute('SELECT count(*) FROM bank_links').fetchone()[0]
                new=1 if case=='history' else expected
                if total!=linked or linked!=expected or priced!=(new if name=='import' else 0):
                    raise AssertionError((name,case,linked,priced,expected))
                if 0<=run<runs:
                    timings[name].append(elapsed)
                    action['samplesMs'].append(sum(elapsed))
                action.update(linked=linked,priced=priced,operations=operations)
                if case.startswith('legacy'):
                    retained=db.execute("""SELECT count(*) FROM orders o JOIN bank_links l ON l.order_id=o.id
                                           WHERE l.payment=o.position+100000""").fetchone()[0]
                    unclassified=db.execute('SELECT count(*) FROM bank_operations WHERE source IN (0,5)').fetchone()[0]
                    if retained!=expected or operations!=count or unclassified!=count-expected:
                        raise AssertionError('Changed payment identity')
                    action.update(retained=retained,unclassified=unclassified)
        finally:
            db.close()
    for name,action in actions.items():
        action['medianMs']=median(action['samplesMs'])
        action['reconciled']=any(row['file']=='src/reconcile.sql' for row in action['statements'])
        for row,times in zip(action['statements'],zip(*timings[name]),strict=True):
            row['medianMs']=median(times)
        action['statements'].sort(key=lambda row:-row['medianMs'])
    return dict(sqlite=sqlite3.sqlite_version,source=str(root),orders=count,case=case,guard=guard,stepInterval=interval,actions=actions)

if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--orders',type=int,default=2000)
    parser.add_argument('--runs',type=int,default=5)
    parser.add_argument('--case',choices=CASES,default='exact')
    parser.add_argument('--root',type=Path,default=ROOT)
    parser.add_argument('--guard',action='store_true',help='Check for potential matches before reconciling, as on the server')
    args=parser.parse_args()
    print(json.dumps(profile(args.root,args.orders,args.case,args.runs,args.guard),indent=2))
