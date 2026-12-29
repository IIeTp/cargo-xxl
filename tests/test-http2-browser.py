"""Verify multiplexing with the unmodified application in Chromium."""
import json,subprocess,sys
from profile_store import ROOT
from profile_https import profile_strings

program=ROOT/'tests/profile_concurrency.py'
for extra in [[],['--http2','--readers','4'],['--http2','--encoding','gzip']]:
    result=subprocess.run([sys.executable,program,'--browser',*extra],capture_output=True,timeout=10)
    assert result.returncode==2 and b'--browser' in result.stderr

report=json.loads(subprocess.check_output([sys.executable,program,'--http2','--browser','--runs','1',
                                           '--orders','1200'],timeout=70))
sample,=report['samples']
assert sample['protocol']=='h2' and sample['connections']==1 and sample['overlap']
assert sample['orders']==1200 and sample['committed']
activity=sample['workerActivity']
assert 2<=activity['maxWorkers']<=3
assert 0<activity['readWriteMs']<=activity['concurrentMs']<=activity['busyMs']
document=sample['document']
assert document['protocol']=='h2' and document['encoding']=='zstd'
assert document['bytes']==(ROOT/'public/index.html').stat().st_size and 0<document['encodedBytes']<document['bytes']
assert document['worker']=='network' and 'reuse_page_zstd' in document['phases']
assert 0<document['firstByteMs']<=document['ms'] and document['ms']<=document['loadMs']
initial=sample['initial']
assert initial['protocol']=='h2' and initial['encoding']=='zstd' and initial['status']==200
assert initial['bytes']>initial['encodedBytes']>0 and initial['worker'] in ('reader1','reader2')
assert {'select_session','read_state','select_unlinked_rows','compress_zstd'}<=initial['details'].keys()
assert initial['startMs']<=initial['endMs']<=sample['startup']['readyMs']<=sample['startup']['twoFramesMs']
assert abs(initial['ms']-(initial['endMs']-initial['startMs']))<.01
assert abs(sample['startup']['responseToReadyMs']-(sample['startup']['readyMs']-initial['endMs']))<.01
startup=sample['startup']
parts=[startup[key] for key in ('unconsumedMs','bodyFinishMs','applicationMs')]
assert min(parts)>=0 and startup['applicationMs']>0
assert abs(sum(parts)-startup['responseToReadyMs'])<.01
assert abs(startup['framesMs']-(startup['twoFramesMs']-startup['readyMs']))<.01
assert 0<document['domInteractiveMs']<=document['loadMs']
consume=initial['startMs']+initial['body']['consumeMs']
parsed=initial['startMs']+initial['body']['parsedMs']
assert abs(startup['bodyOverlapMs']-max(0,min(document['domInteractiveMs'],parsed)-consume))<.01
assert 0<=startup['bodyOverlapMs']<=initial['body']['readMs']+.01
assert 0<=sample['startup']['overlapMs']<=min(initial['ms'],document['ms'])+.01
assert report['medianStartupMs']==sample['startup']
assert sum(w['requests'] for w in report['service']['workers'].values())==5
requests=sample['requests']
assert set(requests)=={'write','health','state','pdd','settings'}
assert all(r['status']==200 and r['protocol']=='h2' for r in requests.values())
for name,r in dict(document=document,initial=initial,**requests).items():
    # CDP dataLength measures decoded data handed to the renderer. It
    # may report empty notifications for separate encoded-byte updates.
    network=r['network']
    assert network['bytes']==r['bytes']>0 and network['chunks']>0
    assert 0<network['maxChunkBytes']<=network['bytes']
    assert 0<=network['firstChunkMs']<=network['lastChunkMs']
    assert ('largestGap' in network)==(network['chunks']>1)
    if 'largestGap' in network:
        gap=network['largestGap']
        assert network['firstChunkMs']<=gap['startMs']<=gap['endMs']<=network['lastChunkMs']
        assert 0<=gap['peerBytes']<=network['peerBytes']
        if gap['peerBytes']:
            assert gap['lastPeerRequest'] in ({'document','initial',*requests}-{name})
    if name=='document':continue
    body=r['body']
    assert 0<=body['consumeMs']<=body['parsedMs']
    assert abs(body['readMs']-(body['parsedMs']-body['consumeMs']))<.01
    assert abs(body['unconsumedMs']+body['bodyFinishMs']+r['ms']-body['parsedMs'])<.01
    assert report['medianJsonMs'][name]==body['parsedMs']
assert initial['body']['bodyFinishMs']==startup['bodyFinishMs']
assert initial['body']['unconsumedMs']==startup['unconsumedMs']
for key in ('health','state','pdd','settings'):
    r=requests[key]
    assert requests['write']['startMs']<=r['startMs']<=r['endMs']<requests['write']['endMs']
    assert report['medianMs'][key]==r['ms']
for key in ('state','pdd'):
    r=requests[key]
    assert r['worker'] in ('reader1','reader2') and r['bytes']>r['encodedBytes']>0
    assert r['encoding']=='zstd'
    assert 'compress_zstd' in r['phases'] or 'reuse_zstd' in r['phases']
    assert 'session_account' in r['phases']
    assert r['details']['queue']['backlog']['lane']=='read'
    assert r['details']['queue']['backlog']['requestBytes']==0
    reader=r['details']['queue']
    writer=requests['write']['details']['queue']
    assert reader['backlog']['active']['writer']==writer['backlog']['requestId']
    assert writer['work']['startMs']<=reader['work']['startMs']<reader['work']['endMs']<=writer['work']['endMs']
assert requests['write']['worker']=='writer'
assert requests['settings']['worker'] in ('reader1','reader2')
assert requests['settings']['details']['queue']['backlog']['lane']=='read'
assert 'ai_request' in requests['settings']['phases']
assert requests['write']['details']['queue']['backlog']['lane']=='write'
assert requests['write']['details']['queue']['backlog']['requestBytes']>0
assert 'update_state' in requests['write']['phases']
assert initial['details']['queue']['backlog']['requestId']<requests['write']['details']['queue']['backlog']['requestId']
# Independent streams can overtake each other at the proxy. The page's
# cached reply belongs to its reader and cannot follow an idle peer.
state=requests['state']
assert state['bytes']==initial['bytes']
if state['worker']==initial['worker']:
    assert 'reuse_zstd' in state['details'] and 'read_state' not in state['details']
else:
    busy=state['details']['queue']['backlog']['active'][initial['worker']]
    assert busy in {requests[key]['details']['queue']['backlog']['requestId'] for key in ('settings','pdd')}
    assert {'read_state','compress_zstd'}<=state['details'].keys()
    assert 'reuse_zstd' not in state['details']
assert all('000000000' not in text for text in profile_strings(report))
print('PASS Chromium confirms one trusted TLS connection, concurrent HTTP/2 reads and one committed write')
