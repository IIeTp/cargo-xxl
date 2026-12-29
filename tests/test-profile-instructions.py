"""Optional integration check for the native Callgrind target."""
import json,subprocess,sys,tempfile
from pathlib import Path

root=Path(__file__).resolve().parents[1]
command=[sys.executable,root/'tests/profile_instructions.py']
source='--sqlite-source' in sys.argv
if source:command.append('--sqlite-source')

def measure(phase,*fixture,options=()):
    report=json.loads(subprocess.check_output([*command,*options,phase,*fixture]))
    assert report['phase']==phase and report['fixture']==list(fixture)
    assert report['sqlite'] and report['instructions']==report['events']['Ir']>0
    line=(root/report['file']).read_text().splitlines()[report['line']-1]
    assert phase in line
    return report

with tempfile.TemporaryDirectory() as tmp:
    raw=Path(tmp)/'selection.out'
    row=measure('select_rows','--varied','40','--shuffled',options=['--output',raw,'--simulate','--hotspots','12'])
    assert row['file']=='src/store.c' and row['caller']=='read_rows'
    assert row['events']['Bc']>0 and row['events']['Dr']>0
    assert row['binary']==('profile-callgrind-sqlite' if source else 'profile-callgrind')
    top=row['hotspots']
    assert len(top)==12
    counts=[r['instructions'] for r in top]
    assert counts==sorted(counts,reverse=True) and 0<sum(counts)<=row['instructions']
    assert any(r['callers'] and r['callers'][0]['calls']>0 for r in top)
    assert all(r['function'] and r['object'] and len(r['callers'])<=3 for r in top)
    assert str(root) not in json.dumps(top)
    if source:
        assert any(r['file'].endswith('sqlite3.c') and r['function'].startswith('sqlite3') for r in top)
    else:
        assert any('sqlite3' in r['object'] for r in top)
    assert raw.read_text().startswith('# callgrind format')
    assert 'sqlite3_step' in raw.read_text()
    before=raw.read_bytes()
    missing=subprocess.run([*command,'--output',raw,'select_market_details','--sync','10'],capture_output=True)
    assert missing.returncode and b'select_market_details' in missing.stderr and not missing.stdout
    assert raw.read_bytes()==before

small=measure('select_sync_json','--sync','20')
large=measure('select_sync_json','--sync','200')
assert small['caller']==large['caller']=='read_pdd'
assert large['instructions']>small['instructions']*4
assert set(small['events'])=={'Ir'}
assert 'hotspots' not in small
with tempfile.TemporaryDirectory() as tmp:
    # A mixed sync has a cheap format probe followed by a streaming SELECT.
    # All calls to sqlite3_step belong to the SELECT, none to packing.
    raw=Path(tmp)/'cursor.out'
    probe=measure('select_sync_json','--sync','240','--mixed')
    select=measure('select_pdd','--sync','240','--mixed',options=['--output',raw])
    assert select['caller']=='read_pdd' and select['instructions']>probe['instructions']*10
    assert 'sqlite3_step' in raw.read_text()
    build=measure('build_pdd','--sync','240','--mixed',options=['--output',raw])
    assert build['caller']=='read_pdd' and build['instructions']>probe['instructions']
    assert 'sqlite3_step' not in raw.read_text()
    for phase in ('select_weights','build_weights'):
        sizes=[measure(phase,'--varied','240','--weighed-load',n)['instructions'] for n in ('6','180')]
        assert sizes[1]>sizes[0]*4,(phase,sizes)
print('PASS Callgrind attribution, simulation, size scaling and absent phases')
