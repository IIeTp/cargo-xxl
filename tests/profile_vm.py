"""Rank executed SQLite instructions by program, cursor and function in a profile-vm report."""
import argparse,json,sys
from collections import Counter

def add(item,op):
    for metric in ('runs','cycles'):
        item[metric]=item.get(metric,0)+op[metric]

def temporary_input(ops,index,reads):
    """Identify a direct single-column key, never a guess based on a nearby scan."""
    if index<2:return None
    column,record,put=ops[index-2:index+1]
    if (column['opcode']!='Column' or record['opcode']!='MakeRecord' or record.get('width')!=1
            or not column.get('output') or column['output']!=record.get('input')
            or not record.get('output') or record['output']!=put.get('input')
            or column['runs']!=record['runs'] or record['runs']!=put['runs']
            or column['address']+1!=record['address'] or record['address']+1!=put['address']):return None
    site=reads.get(column.get('cursor'))
    if not site:return None
    item={key:site[key] for key in ('cursor','name','table','source') if key in site}
    item['insert']=put['address']
    fields=site.get('columns',[])
    slot=column.get('column',-1)
    if 0<=slot<len(fields) and fields[slot]:item['column']=fields[slot]
    return item

def program_costs(code,ops,trigger=None,program=0):
    # Older saved reports can distinguish named triggers, but cannot
    # separate anonymous actions from each other or the main program.
    anonymous=any(not p.get('trigger') for p in code['execution'].get('subprograms',[]))
    def belongs(site):
        if site.get('trigger')!=trigger:return False
        if 'program' in site:return site['program']==program
        return bool(trigger) or not anonymous
    opens=Counter(op['cursor'] for op in ops if 'cursor' in op and
                  (op['opcode'].startswith('Open') or op['opcode'] in ('ReopenIdx','SorterOpen','VOpen')))
    targets={}
    for site in (*code['reads'],*code.get('writes',())):
        if not belongs(site) or site['address']>=len(ops):continue
        op=ops[site['address']]
        if op['opcode']==site['opcode'] and op.get('cursor')==site['cursor']:
            targets[site['address']]=site
    unique={r['cursor']:r for r in targets.values() if opens[r['cursor']]==1}
    temporary={op['cursor']:op for op in ops if op['opcode'] in ('OpenEphemeral','OpenAutoindex','SorterOpen')
               and 'cursor' in op and opens[op['cursor']]==1}
    functions={(f['address'],f['opcode']):f for f in code['functionSites'] if belongs(f)}
    groups={}
    for index,op in enumerate(ops):
        if not op['runs'] and not op['cycles']:continue
        addr,name,cursor=op['address'],op['opcode'],op.get('cursor')
        # A cursor may change indexes on different branches. Only the
        # opening instruction itself can then be assigned unambiguously.
        site=targets.get(addr) or unique.get(cursor)
        if site:
            kind='write' if site['opcode']=='OpenWrite' else 'read'
            owner=dict(kind=kind,**{k:site[k] for k in ('address','name','table','cursor','source') if k in site})
        elif cursor in temporary:
            opening=temporary[cursor]
            owner=dict(kind='temporary',address=opening['address'],name=opening['opcode'],cursor=cursor)
        elif (addr,name) in functions:
            owner=dict(kind='function',address=addr,name=functions[addr,name]['name'])
        else:
            owner=dict(kind='opcode',name=name)
            if cursor is not None:owner['cursor']=cursor
        key=(owner['kind'],owner.get('address'),owner['name'],cursor)
        group=groups.setdefault(key,owner)
        add(group,op)
        add(group.setdefault('operations',{}).setdefault(name,{}),op)
        if owner['kind']=='temporary' and name in ('IdxInsert','SorterInsert','Insert') and op['runs']:
            source=temporary_input(ops,index,unique)
            if source:group.setdefault('inputs',[]).append(source)
        if site and 'column' in op:
            columns=site.get('columns',[])
            slot=op['column']
            if 0<=slot<len(columns) and columns[slot]:
                add(group.setdefault('columns',{}).setdefault(columns[slot],{}),op)
    return groups.values()

def costs(row):
    code=row['bytecode']
    execution=code['execution']
    groups=list(program_costs(code,execution['operations']))
    for index,sub in enumerate(execution.get('subprograms',[]),1):
        name=sub.get('trigger')
        for g in program_costs(code,sub['operations'],name,index):
            g['program']=index
            if name:
                g['trigger']=name
                source=row.get('triggers',{}).get(name,{}).get('source')
                if source:g['triggerSource']=source
            groups.append(g)
    ranked=sorted(groups,key=lambda g:(-g['cycles'],-g['runs']))
    return dict(file=row['file'],line=row['line'],caller=row['caller'],source=row.get('source'),
                cycles=sum(g['cycles'] for g in groups),runs=sum(g['runs'] for g in groups),hotspots=ranked)

def profile(report):
    rows=[]
    for phase,section in report.items():
        if not isinstance(section,dict):continue
        for row in section.get('sql',[]):
            if row.get('bytecode',{}).get('execution'):
                rows.append(dict(phase=phase,**costs(row)))
    return sorted(rows,key=lambda r:(-r['cycles'],-r['runs']))

def plan_rows(step,include_nodes):
    loops=step.get('loops',[])
    nodes=step.get('planNodes',[])
    # IDs belong to one statement. Do not invent a path through incomplete
    # or ambiguous branches, including old reports with only scan counters.
    by_id={}
    for node in (*loops,*nodes):
        key=node.get('selectId')
        if key:by_id[key]=node if key not in by_id else None
    for node in (*loops,*nodes) if include_nodes else loops:
        row=node.copy()
        if node.get('runs',0)>0 and 'visits' in node:
            row['visitsPerRun']=node['visits']/node['runs']
        parents=[]
        seen={node.get('selectId')}
        parent=node.get('parentId')
        while parent and parent not in seen and by_id.get(parent):
            seen.add(parent)
            parents.append(dict(selectId=parent,plan=by_id[parent]['plan']))
            parent=by_id[parent].get('parentId')
        if parents:row['parents']=parents[::-1]
        yield row

def loop_profile(report,include_nodes=False):
    """Keep individual visits separate from opcode costs and from other statements."""
    rows=[]
    for phase,section in report.items():
        if not isinstance(section,dict):continue
        for key in ('sql','exec'):
            for row in section.get(key,[]):
                owner=dict(phase=phase,file=row['file'],line=row['line'],caller=row['caller'])
                if key=='sql':
                    execution=row.get('bytecode',{}).get('execution')
                    if not execution:continue
                    steps=[execution]
                else:steps=row.get('statements',[])
                for step in steps:
                    source=row.get('source')
                    if key=='exec' and source:source=dict(source,line=step['line'])
                    for loop in plan_rows(step,include_nodes):
                        rows.append(dict(**owner,source=source,**loop))
    return sorted(rows,key=lambda r:(-r.get('cycles',0),-r.get('visits',0),-r.get('runs',0)))

if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('report',nargs='?',type=argparse.FileType('r'),default=sys.stdin)
    modes=parser.add_mutually_exclusive_group()
    modes.add_argument('--loops',action='store_true',help='Rank query loops across prepared statements and SQL scripts')
    modes.add_argument('--plan',action='store_true',help='Also include sorting, materialization and other plan operators')
    parser.add_argument('--top',type=int,default=10,help='Groups per statement, or total entries with --loops or --plan')
    options=parser.parse_args()
    if options.top<1:parser.error('--top must be positive')
    report=json.load(options.report)
    if options.loops or options.plan:result=loop_profile(report,options.plan)[:options.top]
    else:
        result=profile(report)
        for item in result:del item['hotspots'][options.top:]
    if not result:parser.error('No execution counters. Use build/profile-vm to collect them.')
    print(json.dumps(result,indent=2,ensure_ascii=False))
