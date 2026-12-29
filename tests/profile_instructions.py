"""Use Callgrind to count instructions in one native profile phase."""
import argparse,json,os,re,shutil,subprocess,tempfile
from pathlib import Path

ROOT=Path(__file__).resolve().parents[1]

def function_costs(raw,limit):
    """Keep self costs separate from inclusive caller edges."""
    if not shutil.which('callgrind_annotate'):raise SystemExit('Install callgrind_annotate for --hotspots')
    command=['callgrind_annotate','--inclusive=no','--tree=caller','--auto=no','--show=Ir',
             '--show-percs=no','--threshold=100',raw]
    text=subprocess.check_output(command,env=dict(os.environ,LC_ALL='C'),text=True,errors='replace')
    # Each '*' row follows its '<' callers. Names can contain spaces.
    pattern=re.compile(r'\s*([\d,]+)\s+([<*])\s+([^:]+):(.+?)(?: \(([\d,]+)x\))? \[(.+)\]')
    rows,callers=[],[]
    for line in text.splitlines():
        match=pattern.fullmatch(line)
        if not match:continue
        count,kind,file,name,calls,obj=match.groups()
        item=dict(file=Path(file).name if os.path.isabs(file) else file,function=name,object=Path(obj).name)
        cost=int(count.replace(',',''))
        if kind=='<':
            callers.append(dict(**item,inclusive=cost,calls=int(calls.replace(',','')) if calls else None))
        else:
            callers.sort(key=lambda c:-c['inclusive'])
            rows.append(dict(**item,instructions=cost,callers=callers[:3]))
            callers=[]
    if not rows:raise SystemExit('No functions in callgrind_annotate output')
    return sorted(rows,key=lambda r:-r['instructions'])[:limit]

def profile(root,phase,fixture,simulate=False,output=None,hotspots=0,sqlite_source=False):
    if hotspots<0:raise SystemExit('--hotspots must be non-negative')
    executable=root.resolve()/'build'/('profile-callgrind-sqlite' if sqlite_source else 'profile-callgrind')
    if not executable.is_file():raise SystemExit(f'Build build/{executable.name} first')
    if not shutil.which('valgrind'):raise SystemExit('Valgrind is required for instruction counts')
    with tempfile.TemporaryDirectory(prefix='cargo-callgrind-') as tmp:
        raw=Path(tmp)/'callgrind.out'
        log=Path(tmp)/'valgrind.log'
        command=['valgrind','--tool=callgrind','--instr-atstart=no',f'--callgrind-out-file={raw}',f'--log-file={log}']
        if simulate:command+=['--cache-sim=yes','--branch-sim=yes']
        # Wall times from an instrumented process are not comparable with
        # profile-state. Keep its checks, discard its regular timing report.
        run=subprocess.run([*command,executable,*fixture],env=dict(os.environ,CARGO_PROFILE_PHASE=phase),
                           stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,text=True)
        if run.returncode:
            raise SystemExit(run.stderr+(log.read_text() if log.exists() else ''))
        markers=[s.split() for s in run.stderr.splitlines() if s.startswith('Callgrind ')]
        if len(markers)!=1 or markers[0][1]!=phase:
            raise SystemExit(f'Expected one measurement of {phase}, got {len(markers)}')
        _,_,file,line,caller,sqlite=markers[0]
        # STOP_INSTRUMENTATION resets the current summary. The final
        # totals include the complete interval before collection stopped.
        events=values=None
        with raw.open(errors='replace') as report:
            for row in report:
                if row.startswith('events:'):events=row.split()[1:]
                if row.startswith('totals:'):values=list(map(int,row.split()[1:]))
        if not events or not values or len(values)>len(events):raise SystemExit('Missing Callgrind totals')
        counts=dict(zip(events,values+[0]*(len(events)-len(values)),strict=True))
        if not counts.get('Ir'):raise SystemExit(f'No instructions recorded for {phase}')
        result=dict(phase=phase,fixture=fixture,file=file,line=int(line),caller=caller,sqlite=sqlite,
                    binary=executable.name,instructions=counts['Ir'],events=counts)
        if hotspots:result['hotspots']=function_costs(raw,hotspots)
        if output:shutil.copyfile(raw,output)
        return result

if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root',type=Path,default=ROOT)
    parser.add_argument('--output',type=Path,help='Save the raw Callgrind file for annotation')
    parser.add_argument('--simulate',action='store_true',help='Simulate caches and branch prediction')
    parser.add_argument('--hotspots',type=int,default=0,help='Show N functions with the most instructions and their callers')
    parser.add_argument('--sqlite-source',action='store_true',help='Use the diagnostic build with SQLite symbols')
    parser.add_argument('phase',help='Native phase name, e.g. select_rows')
    parser.add_argument('fixture',nargs=argparse.REMAINDER,help='Arguments for profile-state')
    print(json.dumps(profile(**vars(parser.parse_args())),indent=2))
