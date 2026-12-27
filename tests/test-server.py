"""Integration tests use a fresh, synthetic database and a loopback-only process."""
import http.client,json,os,sqlite3,socket,subprocess,tempfile
from pathlib import Path
from contextlib import contextmanager
root=Path(__file__).resolve().parents[1]

from synthetic_pdf import statement_pdf

@contextmanager
def serve(path):
    with socket.socket() as sock:
        sock.bind(('127.0.0.1',0))
        port=sock.getsockname()[1]
    proc=subprocess.Popen([str(root/'build/cargo'),str(path),str(root/'public/index.html'),str(port)],stdout=subprocess.PIPE)
    try:
        assert b'http://127.0.0.1:' in proc.stdout.readline()
        for route,origin,expected in [
                ('/api/health','moz-extension://test',200),
                ('/api/health','https://unrelated.example',403),
                ('/api/state','moz-extension://test',403),
                ('/api/orders','moz-extension://test',403)]:
            c=http.client.HTTPConnection('127.0.0.1',port,timeout=4)
            c.request('GET',route,headers={'Origin':origin})
            r=c.getresponse()
            assert r.status==expected,(route,r.status)
            if expected==200: assert json.loads(r.read())=={'service':'cargo-xxl','protocol':1,'imports':['dewu']}
            c.close()
        auth={'X-Cargo':'8777','Content-Type':'application/json'}
        for mode in ('login','setup'):
            c=http.client.HTTPConnection('127.0.0.1',port,timeout=5)
            c.request('POST','/api/'+mode,json.dumps({'login':'operator','password':'only-in-these-tests'}),auth)
            r=c.getresponse();r.read();c.close()
            if r.status==200:
                auth['Cookie']=r.getheader('Set-Cookie').split(';')[0]
                break
        assert 'Cookie' in auth
        def request(data=None,status=200,path='/api/state',version=None):
            conn=http.client.HTTPConnection('127.0.0.1',port,timeout=4)
            headers=auth.copy()
            if data is not None:headers['Origin']='http://127.0.0.1:'+str(port)
            if version is not None:headers['X-Cargo-Version']=str(version)
            if isinstance(data,bytes):
                headers['Content-Type']='application/pdf'
                conn.request('POST',path,data,headers)
            else:
                conn.request('POST' if path in ('/api/orders','/api/people','/api/loads','/api/arrivals','/api/parcels','/api/manual','/api/remove','/api/refund') and data is not None else 'PUT' if data is not None else 'GET',path,None if data is None else json.dumps(data),headers)
            res=conn.getresponse()
            assert res.status==status,(res.status,status)
            result=res.read()
            conn.close()
            return result if path=='/' else json.loads(result)
        auth['X-Cargo-Space']=request()['account']['space']
        yield request
    finally:
        proc.terminate();assert proc.wait(timeout=5)==0

with tempfile.TemporaryDirectory() as tmp:
    path=Path(tmp)/'test.sqlite3'
    db=sqlite3.connect(path)
    db.executescript((root/'schema.sql').read_text())
    db.execute("INSERT INTO shipment(id,gross,tare,charge,sample) VALUES(1,50800,4000,65001,'')")
    for i in range(105):
        db.execute('INSERT INTO orders(ordered_at,id,title,variant,original,sku,qty,cny,carrier,tracking,image_path) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
                   ['2026-01-01',str(i),'Пример','','商品','',1,1320 if i<104 else None,'X','ABC000'+str(i),'demo.png'])
    db.execute("UPDATE orders SET cost=990,currency='USD' WHERE id='1'")
    db.commit();db.close()
    with serve(path) as api:
        assert b'ParcelCode.scan(' in api(path='/')
        state=api()
        assert len(state['orders'])==105 and len(state['saved'])==104
        assert len(state['delivery'])==104 and sum(state['delivery'].values())==65001
        assert set(state['delivery'].values())=={625,626} and '104' not in state['delivery']
        shipment=state['loads']['1']
        assert shipment['charge']==65001 and shipment['localCharge']==0
        first={'version':state['version'],'shipment':shipment,'changes':{'0':{'who':'Лена','grams':350,'cost':1203,'currency':'BYN'}}}
        res=api(first)
        assert res['delivery']['0']==486 and sum(res['delivery'].values())==65001
        assert not any('grams' in item for k,item in api()['saved'].items() if k!='0')
        api(first,409)
        assert api()['saved']['0']==first['changes']['0']
        v=res['version']
        for currency in ('CNY','RUB','USD'):
            api({'version':v,'changes':{'0':dict(first['changes']['0'],currency=currency)}},422)
        legacy=state['saved']['1']
        api({'version':v,'changes':{'1':dict(legacy,cost=991)}},422)
        assert api()['saved']==dict(state['saved'],**first['changes'])
        v=api({'version':v,'changes':{'1':dict(legacy,grams=1)}})['version']
        assert api()['saved']['1']==dict(legacy,grams=1)
        v=api({'version':v,'changes':{'1':legacy}})['version']
        for bad in [{'0':{'who':'Я','grams':46801}},{'0':{'who':'Я','grams':0}},{'1':{'who':'А'},'104':{'who':'Б'}},{'0':{'who':'Я','cost':2}},{'0':{'who':'Я','grams':1.5}}]:
            api({'version':v,'shipment':shipment,'changes':bad},422)
            now=api()
            assert now['version']==v and now['saved']['1']['who']=='' and now['delivery']==res['delivery']
        api({'version':v,'shipment':dict(shipment,tare=50800),'changes':{}},422)
        records={str(i):{'who':'Получатель '+str(i%9),'grams':450+(1 if i%2 else -1)*((i//2*83)%311)} for i in range(104)}
        assert sum(r['grams'] for r in records.values())==46800
        for charge in [0,1,65001,65002,999999999]:
            res=api({'version':v,'shipment':dict(shipment,charge=charge),'changes':records})
            v=res['version']
            for name in set(r['who'] for r in records.values()):
                ids=[k for k in records if records[k]['who']==name]
                total=sum(records[k]['grams'] for k in ids)
                target=(charge*total+23400)//46800
                assert sum(res['delivery'][k] for k in ids)==target
                for k in ids:assert abs(res['delivery'][k]-target*records[k]['grams']/total)<1
        after=api()
        assert after['saved']==records
    with serve(path) as api:
        assert after==api()
        new={'version':after['version'],'shipment':after['loads']['1'],'changes':{'0':{'who':''}}}
        cleared=api(new)
        assert 'grams' not in api()['saved']['0']
        assert '0' in cleared['delivery'] and sum(cleared['delivery'].values())==999999999
    print('PASS: database restart, two writers, atomic rollback, clearing weight, 104 orders / 9 recipients, 5 tariffs.')
    with serve(path) as api:
        before=api()
        row={'id':'260311-000000000000123','date':'2026-03-11 12:45:00','title':'Зажимы','qty':1,
             'original':'Food clips','sku':'Blue','tracking':'','carrier':'','path':'images/example.jpg',
             'who':'ТестА','cny':608,'paid':True}
        def add(*rows,status=200,version=None):
            return api({'version':version or api()['version'],'rows':list(rows)},status,'/api/orders')
        api(None,405,'/api/orders')
        for bad in [dict(path='../other.jpg'),dict(id='invalid'),dict(date='2026-02-29 12:00:00'),
                    dict(tracking='bad track'),dict(cny=6.08),dict(paid=False),dict(qty=0),dict(who='*'*65)]:
            add(row,dict(row,**bad),status=422)
            assert api()==before
        assert add(row,row)=={'added':1,'updated':0,'skipped':1}
        state=api()
        assert state['version']==before['version']+1
        assert state['orders'][-1]==[row[k] for k in ['date','id','title','sku','original','sku','qty','cny','carrier','tracking','path']]
        add(row,status=409,version=before['version'])
        edits={'who':'Аня','grams':1,'cost':281,'currency':'BYN'}
        api({'shipment':state['loads']['1'],'version':state['version'],'changes':{row['id']:edits}})
        state=api()
        update=dict(row,tracking='JT0000000000001',carrier='极兔速递',who='Коля',title='Replacement')
        skipped={'added':0,'updated':0,'skipped':1}
        updated={'added':0,'updated':1,'skipped':0}
        assert add(update)==skipped and api()==state
        assert add(dict(update,action='add'))==skipped
        add(dict(update,action='overwrite'),status=422)
        assert add(dict(update,action='update'))==updated
        state=api()
        assert state['orders'][-1][8:10]==[update['carrier'],update['tracking']]
        assert state['orders'][-1][2]==row['title'] and state['saved'][row['id']]==edits
        assert {'Аня','ТестА'}<=set(state['recipients']) and 'Коля' not in state['recipients']
        assert add(dict(update,action='update'))==skipped
        assert add(dict(row,action='update',sku=''))==skipped and api()==state
        changed=dict(update,action='update',tracking='JT0000000000002',qty=3,cny=2110,
                     path='goods/other.jpg',sku='Green',original='Clip',date='2026-03-12 00:01:10')
        assert add(changed,changed)==dict(updated,skipped=1)
        now=api()
        assert len(now['orders'])==len(state['orders']) and now['saved']==state['saved']
        assert now['orders'][-1]==[changed['date'],row['id'],row['title'],'Green','Clip','Green',3,2110,
                                   update['carrier'],changed['tracking'],changed['path']]
        add(dict(update,action='force'),version=state['version'],status=409)
        assert add(dict(changed,action='force',sku='',carrier='',tracking=''))==updated
        state=api()
        assert state==dict(now,version=now['version']+1)
        other=dict(changed,id='260312-333333333333333',title='Clip')
        assert add(other)==skipped and add(dict(other,action='force'))==skipped
        assert api()==state
        assert add(dict(other,action='add'))['added']==1
        assert add(dict(other,original='New clip'))==updated
        state=api()
        assert state['orders'][-1][2]=='New clip'
        assert state['orders'][-1][9]==state['orders'][-2][9]
        assert state['recipients'].count('Коля')==1
        add(dict(changed,cny=15),dict(other,path='../../'),status=422)
        assert api()==state
    print('PASS: add, explicit update, force, no duplicates, shared tracks, local fields and persistent recipients.')
    with serve(path) as api:
        first=dict(row,id='260401-123456789012345',date='2026-04-01 02:29:00',cny=1245)
        later=dict(row,id='260402-123456789012345',date='2026-04-02 12:00:00',cny=400)
        add(first)
        lines=['31/03/26 Retail CHN -12.45 CNY 02/04/26 0.00 -5.60','WEIXIN*Panduo',
               '02/04/26 Retail CHN -4.00 CNY 03/04/26 0.00 -1.82','WEIXIN*Pinduoduo',
               '02/04/26 Retail CHN -4.00 USD 03/04/26 0.00 -12.82']
        pdf=statement_pdf(*lines)
        before=api()
        v=before['version']
        assert len(api(pdf,200,'/api/statement')['rows'])==2
        api(pdf,400,'/api/bank')
        api(pdf,409,'/api/bank',v+1)
        api(statement_pdf(*lines,'03/04/26 Retail CHN -2.00 CNY'),422,'/api/bank',v)
        assert api()==before
        assert api(pdf,200,'/api/bank',v)=={'added':2}
        matched=api()
        assert matched['bankLinks'][first['id']]['kind']=='previous'
        assert matched['saved'][first['id']]==dict(who=first['who'],cost=560,currency='BYN')
        assert api(pdf,200,'/api/bank',matched['version'])=={'added':0}
        timed=['31.03.2026 22:15:10 Retail CHN City WEIXIN*Panduo platform -12.45 CNY 02.04.2026 0.00 -5.60',
               '02.04.2026 08:04:59 Retail CHN City WEIXIN*Pinduoduo -4.00 CNY 03.04.2026 0.00 -1.82',
               '02.04.2026 10:11:12 Retail Test -4.00 BYN 03.04.2026 0.00 -4.00']
        new_pdf=statement_pdf(*timed,inline=True)
        assert api(new_pdf,200,'/api/statement')==api(pdf,200,'/api/statement')
        assert api(new_pdf,200,'/api/bank',matched['version'])=={'added':0}
        bad='04.04.2026 20:05:01 Retail Test -8.88 CNY 05.04.2026 0.00'
        api(statement_pdf(*timed,bad,inline=True),422,'/api/bank',matched['version'])
        assert api()==matched
        assert add(dict(first,action='update',tracking='JT12345678',who='Other'))['updated']==1
        assert api()['bankLinks']==matched['bankLinks'] and api()['saved']==matched['saved']
        add(later)
        after=api()
        assert after['saved'][later['id']]['cost']==182 and len(after['bankLinks'])==2
        assert after['saved'][row['id']]==edits
    with serve(path) as api:
        assert api()==after
    print('PASS: PDF preview, atomic bank import, stale/partial rejection, midnight conversion, replay, later orders and restart.')
    fee_path=Path(tmp)/'commission.sqlite3'
    with sqlite3.connect(fee_path) as fresh:
        fresh.executescript((root/'schema.sql').read_text())
        fresh.execute("INSERT INTO shipment(id,gross,tare,charge,sample) VALUES(1,1,0,0,'')")
    with serve(fee_path) as api:
        oid='260715-111111111111111'
        add(dict(row,id=oid,date='2026-07-15 12:00:00',cny=1550))
        slip=statement_pdf('15.07.2026 00:00:00 Retail CHN Test WEIXIN*Panduo platform -15.97 CNY 16.07.2026 0.00 -7.20',
                           '15.07.2026 00:00:00 Retail CHN Test ALP*Other -15.50 CNY 16.07.2026 0.00 -7.00',inline=True)
        assert api(slip,200,'/api/bank',api()['version'])=={'added':2}
        paid=api()
        assert paid['saved'][oid]['cost']==720 and paid['orders'][0][7]==1550
        assert paid['ledger'][0]['baseCny']==1550 and paid['ledger'][0]['cny']==-1597
        assert 'baseCny' not in paid['ledger'][1]
        assert api(slip,200,'/api/bank',paid['version'])=={'added':0}
        assert api()==paid
    with sqlite3.connect(fee_path) as legacy:
        legacy.executescript('DELETE FROM bank_markups; DELETE FROM bank_links; UPDATE orders SET cost=NULL,currency=NULL;')
    with serve(fee_path) as api:
        assert api(slip,200,'/api/bank',paid['version'])=={'added':0}
        assert api()==dict(paid,version=paid['version']+1)
    print('PASS: exact 3% inference, original BYN debit, other merchant exclusion and rechecking an older statement.')
    checkout_path=Path(tmp)/'checkout.sqlite3'
    with sqlite3.connect(checkout_path) as fresh:
        fresh.executescript((root/'schema.sql').read_text())
        fresh.execute("INSERT INTO shipment(id,gross,tare,charge,sample) VALUES(1,1,0,0,'')")
    with serve(checkout_path) as api:
        pair=[dict(row,id='260715-11111111111111'+str(i),date='2026-07-15 01:32:18',
                   tracking='TEST000'+str(i),cny=price) for i,price in enumerate([300,600])]
        slip=statement_pdf('15.07.2026 00:00:00 Retail CHN Test WEIXIN*Panduo platform -9.00 CNY 16.07.2026 0.00 -4.00',inline=True)
        api(slip,200,'/api/bank',api()['version'])
        add(*pair)
        matched=api()
        assert [o[9] for o in matched['orders']]==[o['tracking'] for o in pair]
        assert [matched['bankLinks'][o['id']] for o in pair]==[
            dict(kind='split',payment=1,share=133),dict(kind='split',payment=1,share=267)]
        assert [matched['saved'][o['id']]['cost'] for o in pair]==[133,267]
    # Simulate the same invoice from an earlier version that required a shared track.
    with sqlite3.connect(checkout_path) as legacy:
        legacy.executescript('DELETE FROM bank_links; UPDATE orders SET cost=NULL,currency=NULL; PRAGMA user_version=2;')
    with serve(checkout_path) as api:
        replayed=api()
        assert replayed==dict(matched,version=matched['version']+1)
        assert api(slip,200,'/api/bank',replayed['version'])=={'added':0}
    with serve(checkout_path) as api:
        assert api()==replayed
    print('PASS: one checkout across different tracks, atomic migration, statement replay and restart.')
    with serve(path) as api:
        refund=dict(row,id='240131-123456789012345',date='2024-01-31 13:12:34',stage='refunded',tracking='',cny=1200)
        lines=['31/01/24 Retail CHN -12.00 CNY 01/02/24 0.00 -5.50','WEIXIN*Panduo',
               '05/02/24 Credit CHN +12.00 CNY 06/02/24 0.00 +5.30','WEIXIN*Panduo']
        timed_refund=statement_pdf(
            '31.01.2024 12:00:01 Retail CHN City WEIXIN*Panduo -12.00 CNY 01.02.2024 0.00 -5.50',
            '05.02.2024 15:30:08 Credit CHN City WEIXIN*Panduo 12.00 CNY 06.02.2024 0.00 5.30',inline=True)
        assert api(timed_refund,200,'/api/bank',api()['version'])=={'added':2}
        assert not any('refundOf' in entry for entry in api()['ledger'])
        assert add(refund)['added']==1
        matched=api()
        oid=refund['id']
        assert matched['pdd'][oid]['stage']=='refunded' and not matched['pdd'][oid]['refresh']
        assert api(path='/api/pdd')[oid]==dict(day='2024-01-31',refresh=False,refunded=True)
        assert matched['saved'][oid]['cost']==550
        assert [(x['refundOf'],x['byn']) for x in matched['ledger'] if 'refundOf' in x]==[(matched['bankLinks'][oid]['payment'],530)]
        automatic=next(x['id'] for x in matched['ledger'] if 'refundOf' in x)
        api(dict(version=matched['version'],credit=automatic,items=[dict(id=oid,share=1,full=True)]),422,'/api/refund')
        assert api()==matched
        assert add(refund)==skipped
        assert api(statement_pdf(*lines),200,'/api/bank',matched['version'])=={'added':0}
        api(dict(version=matched['version'],order=oid,status='transit',receiptId=0),422,'/api/parcels')
        assert api()==matched
    with serve(path) as api:
        assert api()==matched
        assert add(dict(later,action='update',stage='refunded'))==updated
        assert api()['pdd'][later['id']]['stage']=='refunded'
        assert api()['bankLinks']==matched['bankLinks']
        # Older shipping snapshots cannot resurrect a refunded order.
        add(dict(later,action='update',stage='waiting'))
        assert api()['pdd'][later['id']]['stage']=='refunded'
        assert api(statement_pdf(*lines,*lines[2:]),200,'/api/bank',api()['version'])=={'added':1}
        assert not any('refundOf' in x for x in api()['ledger'])
    print('PASS: confirmed PDD refund, bank credit, BYN difference, import order, replay, restart and ambiguous credit.')
    with serve(path) as api:
        before=api()
        many=[dict(row,id='260311-'+str(10000000000000+i),original='题'*470,title='Товар '+str(i)) for i in range(1100)]
        add(*many,dict(many[0],date='2026-02-31 00:00:00'),status=422)
        assert api()==before
        assert add(*many,many[0])=={'added':1100,'updated':0,'skipped':1}
        state=api()
        assert state['version']==before['version']+1 and len(state['orders'])==len(before['orders'])+1100
        assert add(*many)=={'added':0,'updated':0,'skipped':1100}
        assert api()==state
    print('PASS: atomic import, rollback, replay and deduplication for 1100 orders over 1 MiB.')
    with serve(path) as api:
        def person(action,name='Вероника',expected=200,**fields):
            return api(dict(action=action,name=name,version=api()['version'],**fields),expected,'/api/people')
        person('create','   ',422)
        person('create')
        person('create',expected=422)
        person('create','Временный')
        person('remove','Временный')
        before=api()
        payment=dict(action='payment',name='Вероника',amount=2301,note='Перевод',day='2026-04-04',version=before['version'])
        for patch in [{'day':'2026-02-29'},{'amount':0},{'amount':-1},{'amount':1.5},{'amount':10**11},{'note':'a'*161},{'name':'Не существует'}]:
            api(dict(payment,**patch),422,'/api/people')
        assert api()==before
        res=api(payment,200,'/api/people')
        api(payment,409,'/api/people')
        assert res['payments']==[dict(id=1,name='Вероника',day='2026-04-04',amount=2301,note='Перевод')]
        person('payment',amount=199,note='',day='2026-04-05')
        person('payment',expected=422,amount=-2501,note='',day='2026-04-05')
        person('payment',amount=-500,note='Возврат',day='2026-04-05')
        person('remove',expected=422)
        state=api()
        api(dict(version=state['version'],shipment=state['loads']['1'],changes={first['id']:dict(state['saved'][first['id']],who='Вероника')}))
        person('rename',newName='Вероника 2')
        state=api()
        assert 'Вероника' not in state['recipients'] and state['saved'][first['id']]['who']=='Вероника 2'
        assert sum(p['amount'] for p in state['payments'] if p['name']=='Вероника 2')==2000
        person('remove','Вероника 2',422)
        person('create','Борис')
        person('rename','Вероника 2',422,newName='Борис')
        state=api()
        assert state['saved'][first['id']]['who']=='Вероника 2'
    with serve(path) as api:
        assert api()==state
    print('PASS: recipient CRUD, payment history, refunds, replay, rename, constraints and restart.')

    path=Path(tmp)/'loads.sqlite3'
    with sqlite3.connect(path) as db:
        db.executescript((root/'schema.sql').read_text())
        db.execute("INSERT INTO shipment(id,gross,tare,charge,sample) VALUES(1,50800,4000,65001,'')")
    db.close()
    with serve(path) as api:
        assert api()['loads']=={}
        def load(action,expected=200,**args):
            payload=dict(version=api()['version'],action=action)
            payload.update(args)
            return api(payload,expected,'/api/loads')
        def change(changes,expected=200,**args):
            return api(dict(version=api()['version'],changes=changes,**args),expected)
        a,b,c,d=['260311-00000000000012'+str(x) for x in range(4)]
        add(*(dict(row,id=key,tracking=track) for key,track in zip([a,b,c,d],['YT000010','yt000010','',''])))
        change({x:dict(who='Ира',grams=100) for x in [a,b,c,d]})
        assert api()['delivery']=={}
        old=api()
        first=load('create',name='Китай 01',orders=[a])
        one=first['loadId']
        assert first['membership']=={a:one,b:one} and not first['delivery']
        load('create',409,version=old['version'],name='Повтор')
        load('create',422,name='Китай 01')
        load('create',422,name='Не создавать',orders=['x'])
        assert len(api()['loads'])==1
        two=load('create',name='Китай 02')['loadId']
        load('close',422,id=two)
        load('deliver',422,id=one)
        load('rename',id=two,name='Китай 2')
        load('assign',id=two,orders=[c,d])
        load('assign',id=0,orders=[d])
        assert api()['membership']=={a:one,b:one,c:two}
        load('assign',id=one,orders=[c,d])
        unknown=dict(id=one,gross=50800,tare=None,cargoCharge=65001,localCharge=235)
        waiting=change({},shipment=unknown)
        assert waiting['delivery']=={} and waiting['estimatedGrams']=={}
        assert waiting['loads'][str(one)]['charge']==65236 and waiting['loads'][str(one)]['tare'] is None
        for invalid in [dict(unknown,tare=t) for t in [-1,0.5,'',False,50800]]+[dict(unknown,gross=399)]:
            change({},422,shipment=invalid)
        change({a:dict(who='Ира',grams=50800)},422)
        pending_load=api()
    with serve(path) as api:
        assert api()==pending_load
        assert api()['loads'][str(one)]['tare'] is None and api()['loads'][str(one)]['localCharge']==235
        assert change({},shipment=dict(unknown,tare=0,gross=400))['delivery']=={a:16309,b:16309,c:16309,d:16309}
        assert change({},shipment=unknown)['delivery']=={}
        print('PASS: saved payment with unknown packaging survives restart, explicit zero allocates, invalid weights rejected.')
        # One weighed parcel, one shared track with two rows and one untracked parcel.
        mixed=dict(id=one,gross=50000,tare=5000,cargoCharge=45000,localCharge=5000)
        estimate=change({a:{'who':'А'},b:{'who':'Б'},c:{'who':'А','grams':18000},d:{'who':'Б'}},shipment=mixed)
        assert estimate['delivery']=={a:7500,b:7500,c:20000,d:15000}
        assert estimate['estimatedGrams']=={a:6750,b:6750,d:13500}
        for status in ('cancelled','returned','lost'):
            api(dict(order=a,status=status,receiptId=0,version=api()['version']),200,'/api/parcels')
            assert api()['delivery']=={c:20000,d:30000} and api()['estimatedGrams']=={d:27000}
        api(dict(order=a,status='transit',receiptId=0,version=api()['version']),200,'/api/parcels')
        assert api()['delivery']==estimate['delivery'] and 'grams' not in api()['saved'][a]
        assert change({d:{'who':'Б','grams':9000}})['delivery']=={a:10000,b:10000,c:20000,d:10000}
        assert change({a:{'who':'А','grams':9000}})['delivery']=={a:10000,b:10000,c:20000,d:10000}
        assert change({a:{'who':'А','grams':18000}})['delivery']=={a:20000,c:20000,d:10000}
        assert change({x:{'who':'Ира'} for x in [a,b,c,d]},shipment=dict(mixed,cargoCharge=1,localCharge=0))['delivery']=={a:1,b:0,c:0,d:0}
        tiny=change({},shipment=dict(id=one,gross=2,tare=1,charge=100))
        assert tiny['delivery']=={a:17,b:17,c:33,d:33}
        assert change({},shipment=dict(mixed,cargoCharge=0,localCharge=0))['delivery']=={a:0,b:0,c:0,d:0}
        load('assign',id=two,orders=[c])
        load('assign',id=0,orders=[d])
        change({x:dict(who='Ира',grams=100) for x in [a,b,c,d]})
        s1=dict(id=one,gross=220,tare=20,charge=101)
        s2=dict(id=two,gross=100,tare=0,charge=900)
        change({},shipment=s1)
        change({},shipment=s2)
        assert api()['delivery']=={a:51,b:50,c:900}
        split=dict(id=one,gross=220,tare=20,cargoCharge=101,localCharge=34)
        change({},shipment=split)
        charged=api()
        assert charged['loads'][str(one)]['charge']==135 and charged['loads'][str(one)]['localCharge']==34
        assert charged['delivery']=={a:68,b:67,c:900}
        for invalid in [s1,dict(s1,localCharge=102),dict(split,cargoCharge=-1),dict(split,localCharge=1.5),
                        dict(split,localCharge=-1),dict(split,localCharge=None),dict(split,charge=101),
                        dict(split,cargoCharge=999999999)]:
            change({},422,shipment=invalid)
            assert api()==charged
        change({},shipment=dict(split,cargoCharge=67))
        assert api()['delivery']=={a:51,b:50,c:900}
        before=api()
        add(dict(row,id=c,action='update',tracking='YT000010'),status=422)
        load('assign',422,id=two,orders=[a])
        change({},422,shipment=dict(split,tare=21))
        assert before==api()
        load('close',id=one)
        load('assign',422,id=one,orders=[d])
        load('assign',422,id=0,orders=[c,b])
        assert api()['membership'][c]==two
        change({a:dict(who='Ира',grams=99)})
        change({a:dict(who='Ира',grams=100)})
        load('deliver',id=one)
        before=api()
        change({a:dict(who='Ира',grams=99)},422)
        change({a:dict(who='Надя',grams=100)},422)
        change({},422,shipment=split)
        load('assign',422,id=0,orders=[a])
        load('remove',422,id=one)
        assert before==api()
        assert before['loads'][str(one)]['delivered'] and before['loads'][str(one)]['closed']
        add(dict(row,id=a,action='force',tracking='YT000010'))
        change({a:dict(who='Ира',grams=100,cost=155,currency='BYN')})
        after=api()
        assert after['delivery']==before['delivery'] and after['membership']==before['membership']
    with serve(path) as api:
        assert api()==after
        assert api()['loads'][str(one)]['localCharge']==34
        print('PASS: cargo and local charges, total, isolation, invalid inputs, legacy clients, delivered lock and restart.')
        load('reopen',id=one)
        load('assign',id=0,orders=[b])
        assert api()['membership']=={c:two} and api()['delivery']=={c:900}
        load('remove',id=one)
        assert len(api()['loads'])==1 and len(api()['orders'])==4
    print('PASS: load lifecycle, shared tracks, unknown tariffs, per-load rounding, archive, conflict, rollback and restart.')
    def scan(code,expected=200,**opts):
        body=dict(tracking=code,action='arrive')
        body.update(opts)
        return api(body,expected,'/api/arrivals')
    with serve(path) as api:
        before=api()
        assert before['arrivals']=={}
        assert scan('MISSING777')=={'kind':'missing'}
        scan('',422)
        scan('YT000010',422,action='undo')
        assert api()==before
        one=scan('YT000010')
        assert one['kind']=='new'
        receipt=one['receipt']
        assert receipt['stamp'] and receipt['id']>=1
        assert scan('YT000010')==dict(one,kind='repeat')
        expected={k:dict(v,refresh=False) if k in (a,b) else v for k,v in before['pdd'].items()}
        assert before['parcelStatuses']=={'YT000010':'transit'}
        assert api()==dict(before,pdd=expected,arrivals={'YT000010':receipt},parcelStatuses={'YT000010':'arrived'})
        three=load('create',name='Проверка',orders=[a])['loadId']
        load('close',id=three)
        assert scan('YT000010')==dict(one,kind='repeat')
        assert scan('YT000010',action='undo',id=receipt['id'])=={'kind':'undone'}
        latest=scan('YT000010')['receipt']
        assert latest['id']>receipt['id']
        scan('YT000010',409,action='undo',id=receipt['id'])
        assert api()['arrivals']=={'YT000010':latest}
        load('deliver',id=three)
        assert scan('YT000010')=={'kind':'delivered'}
        scan('YT000010',409,action='undo',id=latest['id'])
        after=api()
        assert after['saved']==before['saved']
    with serve(path) as api:
        assert api()==after and api()['arrivals']=={'YT000010':latest}
    print('PASS: shared tracking receipt, repeat, closed and delivered loads, missing codes, stale undo, unchanged weights, restart.')

    bill=dict(carrier='8777',number='04-08-TEST7-1',date='08.04',pieces=1,gross=4600,volume=100,
              density=4600,rate=300,packing=100,total=1580,advance=0,discount=0,value=10000,
              insurancePct=100,insurance=100,vat=0,inspection=0,landing=0)
    with serve(path) as api:
        before=api()
        for bad in [dict(gross=0),dict(pieces=-1),dict(insurancePct=10001),dict(total=0.1),
                    dict(number=''),dict(date='30.02'),dict(carrier='other'),dict(photo='invalid'),
                    dict(volumeMl=101000),dict(landingMicros=-1),dict(landingMicros=0.1)]:
            load('create',422,name='Без записи',waybill=dict(bill,**bad))
        assert before==api()
        created=load('create',name=bill['number'],waybill=bill)
        key=created['loadId']
        assert created['loads'][str(key)]['waybill']==bill and 'charge' not in created['loads'][str(key)]
        load('rename',id=key,name='Проверка загрузки')
        before=api()
        load('create',422,name='Дубль',waybill=bill)
        load('waybill',422,id=two,waybill=bill)
        load('waybill',422,id=three,waybill=dict(bill,number='TEST-008'))
        load('waybill',422,id=key,waybill=bill)
        load('waybill',422,id=key,waybill=bill,previous='WRONG')
        assert before==api()
        load('remove',id=key)
        before=api()
        load('waybill',id=two,waybill=bill)
        load('waybill',409,id=two,waybill=bill,previous=bill['number'],version=before['version'])
        updated=dict(bill,insurancePct=0,insurance=0,total=1480,volumeMl=100250,landingMicros=3650)
        load('waybill',id=two,previous=bill['number'],waybill=updated)
        after=api()
        assert after['loads'][str(two)]==dict(before['loads'][str(two)],waybill=updated)
        assert all(after[k]==before[k] for k in ('saved','membership','delivery','orders','arrivals'))
    with serve(path) as api:
        assert api()==after
    print('PASS: waybill create, validation, duplicate rollback, delivered lock, revision, update, independent BYN and restart.')

    with serve(path) as api:
        def mark(order,status,receipt=0,expected=200,version=None):
            return api(dict(order=order,status=status,receiptId=receipt,version=version or api()['version']),expected,'/api/parcels')
        load('reopen',id=three)
        before=api()
        mark('missing','lost',expected=422)
        mark(c,'bad',expected=422)
        mark(a,'cancelled',expected=409) # a concurrent scan is invisible to the main revision
        assert api()==before
        mark(a,'transit',latest['id'])
        mark(b,'waiting',version=before['version'],expected=409)
        assert 'YT000010' not in api()['arrivals']
        mark(b,'waiting')
        r=scan('YT000010')['receipt']
        assert api()['parcelStatuses']=={'YT000010':'arrived'}
        delivered=mark(a,'delivered',r['id'])
        assert delivered['receipt']==r and scan('YT000010')=={'kind':'inactive','status':'delivered'}
        for value in ('lost','cancelled','returned'):
            mark(b,value,r['id'])
            assert scan('YT000010')==dict(kind='inactive',status=value)
            scan('YT000010',409,action='undo',id=r['id'])
            assert api()['parcelStatuses']=={'YT000010':value}
        mark(b,'transit',r['id'])
        r=mark(a,'arrived')['receipt']
        assert scan('YT000010')==dict(kind='repeat',receipt=r)
        scan('YT000010',action='undo',id=r['id'])
        assert api()['parcelStatuses']=={'YT000010':'transit'}
        mark(c,'cancelled')
        receipt=mark(d,'arrived')['receipt']
        after=api()
        assert after['parcelStatuses']=={'YT000010':'transit','@'+c:'cancelled','@'+d:'arrived'}
        assert all(after[k]==before[k] for k in ('orders','membership','loads','saved','delivery','payments','bankLinks'))
        add(dict(row,id=d,action='update',tracking='NEW0022'))
        assert scan('NEW0022')==dict(kind='repeat',receipt=receipt)
        add(dict(row,id=d,action='force',tracking='NEW0022'))
        after=api()
        assert after['parcelStatuses']['NEW0022']=='arrived' and '@'+d not in after['arrivals']
    with serve(path) as api:
        assert api()==after
    print('PASS: manual parcel states, shared and missing tracking, scan races, reconciliation, protected totals, reimport and restart.')

# One commercial line can be divided across physical shipments. Keep integer
# amounts exact even when the item total is not divisible by the quantity.
with tempfile.TemporaryDirectory() as tmp:
    import hashlib
    path=Path(tmp)/'market.sqlite3'
    fresh=sqlite3.connect(path)
    fresh.executescript((root/'schema.sql').read_text())
    fresh.execute("INSERT INTO shipment(id,gross,tare,charge,sample) VALUES(1,1,0,0,'')")
    fresh.commit();fresh.close()
    def purchase(market,alias,line,**kw):
        order=kw.get('orderId','10000001')
        raw=f'{market}/{alias}/{order}/{line}'
        prefix={'1688':'a8','taobao':'tb','dewu':'dw'}[market]
        row=dict(market=market,account=alias,orderId='10000001',lineId=line,
                 id=prefix+'-'+hashlib.sha256(raw.encode()).hexdigest()[:32],
                 date='2026-03-09 16:04:23',original='衬衣',title='Рубашка',sku='蓝',who='Тест',
                 qty=1,cny=1220,path='https://cbu01.alicdn.com/a/photo.jpg',goodsId='555555555555555555',
                 carrier='ZTO',tracking='',paid=True,stage='transit')
        return dict(row,**kw)
    first=purchase('1688','main','20000002',qty=3,cny=1001,tracking='ZT000001',parcels=[
        dict(tracking='ZT000001',carrier='ZTO',qty=1),dict(tracking='ZT000002',carrier='ZTO',qty=2)])
    second=purchase('1688','main','20000003',tracking='ZT000001')
    other=purchase('taobao','main','20000002',path='')
    def send(*rows,status=200):
        return api(dict(version=api()['version'],rows=list(rows)),status,'/api/orders')
    with serve(path) as api:
        assert send(first,second,other)['added']==4
        data=api()
        assert len(data['orders'])==4
        assert data['pdd'][first['id']]['parts']==2
        assert data['pdd'][other['id']]['market']=='taobao'
        assert data['pdd'][first['id']+'-2']['lineId']=='20000002'
        assert [(r[6],r[7],r[9]) for r in data['orders'][:2]]==[(1,334,'ZT000001'),(2,667,'ZT000002')]
        assert send(first,second,other)['skipped']==3
        assert api()==data
        for bad in (dict(first,account='other'),dict(other,market='1688'),dict(other,path='https://alicdn.com.example.org/p'),
                    dict(other,id='tb-'+'0'*32),dict(first,action='update',qty=4),
                    purchase('1688','second','20000002',tracking='ZT000001')):
            send(purchase('taobao','extra','20000004'),bad,status=422)
            assert api()==data
        assert api(dict(tracking='ZT000001',action='arrive'),200,'/api/arrivals')['kind']=='new'
        assert api(dict(tracking='ZT000001',action='arrive'),200,'/api/arrivals')['kind']=='repeat'
        assert 'ZT000002' not in api()['arrivals']
        assert api(path='/api/pdd')[first['id']]['refresh']
        assert send(dict(first,action='update',stage='signed'))['updated']==2
        assert send(dict(other,action='update',tracking='SF120001'))['updated']==1
        data=api()
        assert data['saved'][first['id']]['who']=='Тест' and len(data['orders'])==4
        assert data['pdd'][first['id']]['stage']=='signed'
        assert data['orders'][-1][9]=='SF120001'
        assert 'account' not in api(path='/api/pdd')[other['id']]
        late=purchase('taobao','main','20000008',qty=2,title='衬衣')
        assert send(late)['added']==1
        parts=[dict(tracking=track,carrier='ZTO',qty=1) for track in ('ZT000003','ZT000004')]
        # A manually allocated credit also locks a marketplace position that
        # has no debit yet. It cannot silently move to the first of two parts.
        with sqlite3.connect(path) as bank:
            bank.execute("INSERT INTO bank_operations VALUES(100,'2026-03-20','2026-03-21',750,350,0,0,2,1)")
        api(dict(version=api()['version'],credit=100,items=[dict(id=late['id'],share=50,full=False)]),200,'/api/refund')
        guarded=api()
        send(dict(late,parcels=parts,tracking='ZT000003',action='update',who=''),status=422)
        assert api()==guarded
        api(dict(version=api()['version'],credit=100,items=[]),200,'/api/refund')
        assert send(dict(late,parcels=parts,tracking='ZT000003',action='update',who=''))['added']==1
        assert send(dict(late,action='update',stage='completed'))['updated']==2
        data=api()
        assert [o[9] for o in data['orders'][-2:]]==['ZT000003','ZT000004']
        assert data['saved'][late['id']+'-2']['who']=='Тест'
        assert not data['pdd'][late['id']+'-2']['titleRu']
        assert not data['pdd'][late['id']+'-2']['variantRu']
    with serve(path) as api:
        assert api()['orders']==data['orders']
        assert api()['arrivals']==data['arrivals']
        # Removing the first package must not let a sync bill the full line
        # against the surviving package or break the next import.
        shipment=first['id']
        def drop_part(ident,receipt=0):
            api(dict(version=api()['version'],kind='item',id=ident,receiptId=receipt,
                     count=1,confirm=True),path='/api/remove')
        drop_part(shipment,data['arrivals']['ZT000001']['id'])
        assert shipment in api(path='/api/pdd') and shipment not in api()['pdd']
        assert send(first)['skipped']==1
        assert send(dict(first,action='update',stage='completed'))['updated']==1
        assert next(r for r in api()['orders'] if r[1]==shipment+'-2')[7]==667
        assert 'ZT000001' in api()['arrivals']
        drop_part(shipment+'-2')
        assert shipment not in api(path='/api/pdd')
        assert send(first)['added']==2
        drop_part(shipment+'-2')
        short={**first,'action':'update','tracking':'','stage':'completed'}
        del short['parcels']
        assert send(short)['updated']==1
        assert next(r for r in api()['orders'] if r[1]==shipment)[7]==334
    # Recreate the v3 constraint, keeping a partial order with one omitted box.
    with sqlite3.connect(path) as old:
        old.executescript("""
            DROP VIEW market_parcels;
            CREATE TABLE legacy_lines(
              id TEXT PRIMARY KEY,market TEXT NOT NULL CHECK(market IN ('1688','taobao')),
              account TEXT NOT NULL,external_id TEXT NOT NULL,line_id TEXT NOT NULL,
              UNIQUE(market,account,external_id,line_id)) STRICT;
            INSERT INTO legacy_lines SELECT * FROM market_lines;
            DROP TABLE market_lines;
            ALTER TABLE legacy_lines RENAME TO market_lines;
            PRAGMA user_version=3;
        """)
        before={t:old.execute('SELECT * FROM '+t+' ORDER BY 1,2').fetchall()
                for t in ('market_lines','market_allocations','market_omissions','orders','order_localization','bank_operations')}
        assert before['market_omissions']
    with serve(path) as api:
        with sqlite3.connect(path) as upgraded:
            assert upgraded.execute('PRAGMA user_version').fetchone()==(5,)
            assert not upgraded.execute('PRAGMA foreign_key_check').fetchall()
            for table,values in before.items():
                assert upgraded.execute('SELECT * FROM '+table+' ORDER BY 1,2').fetchall()==values
        order='9000000000000000001'
        def dew(line,**changes):
            return purchase('dewu','main',line,orderId=order,
                            **{'path':'https://cdn.poizon.com/demo/img.jpeg','tracking':'DW1234567',**changes})
        shoe=dew('9000000000000000002',who='Тест',cny=1234,skuId='9000000000000000008')
        bag=dew('9000000000000000003',cny=766)
        assert send(shoe,bag)['added']==2
        data=api()
        assert data['pdd'][shoe['id']]['market']=='dewu'
        assert data['pdd'][shoe['id']]['orderId']==order
        assert data['pdd'][shoe['id']]['skuId']==shoe['skuId']
        assert sum(o[7] for o in data['orders'] if o[9]=='DW1234567')==2000
        assert send(shoe,bag)['skipped']==2 and api()==data
        for bad in (dict(shoe,market='taobao'),dew('d4',path='https://cdn.poizon.com.example.org/a'),
                    dew('d4',path='https://img.alicdn.com/a'),dew('d4',tracking='ZT000001'),
                    dict(other,path=shoe['path']),dict(shoe,id='dw-'+'0'*32)):
            send(dew('new-item'),bad,status=422)
            assert api()==data
        assert send(dict(shoe,who='',tracking='',path='',stage='signed',action='update'))['updated']==1
        assert api()['saved'][shoe['id']]['who']=='Тест'
        assert next(o for o in api()['orders'] if o[1]==shoe['id'])[9:11]==['DW1234567',shoe['path']]
        assert api(dict(tracking='DW1234567',action='arrive'),200,'/api/arrivals')['kind']=='new'
        data=api()
    with serve(path) as api:
        assert api()==data
    print('PASS: Dewu import, v3 migration, retained boxes and omitted parts, tracking and restarts.')
    print('PASS: buyer sources, split parcels, account isolation, idempotency, exact prices, rollback, scans and restart.')

    def clean(name):
        f=Path(tmp)/name
        with sqlite3.connect(f) as db:
            db.executescript((root/'schema.sql').read_text())
            db.execute("INSERT INTO shipment(id,gross,tare,charge,sample) VALUES(1,1,0,0,'')")
        return f
    shop_path=clean('shops.sqlite3')
    a=purchase('taobao','main','20000001',cny=2455)
    b=purchase('taobao','main','20000002',orderId='10000002',cny=1199)
    c=purchase('1688','main','20000003',cny=6333,date='2026-03-09 02:38:05')
    def slip(shop,amount,price,day='09',unit='CNY',fee='0.00'):
        return f'{day}.03.2026 00:00:00 Retail XX City {shop} -{amount} {unit} 11.03.2026 {fee} -{price}'
    # A v4 statement stored Dewu as unknown. Even an identical turnover
    # from another shop must retain its own id and a separate matching pool.
    dw_path=clean('dewu-bank.sqlite3')
    with serve(dw_path) as api:
        send(shoe,dict(a,cny=1271))
    with sqlite3.connect(dw_path) as db:
        db.executescript("""PRAGMA user_version=4;
            DROP VIEW bank_channels;
            CREATE VIEW bank_channels(source,market,unit) AS VALUES (0,'','CNY'),(5,'','CNY');""")
        db.executemany("INSERT INTO bank_operations VALUES(?,'2026-03-09','2026-03-11',-1271,-585,0,1,?,?)",
                       [(61,5,1),(62,5,2),(63,0,1)])
    identical=statement_pdf(*(slip(s,'12.71','5.85') for s in ('Other','ALP*Taobao','ALP*Dewu')),inline=True)
    with serve(dw_path) as api:
        old=api()
        assert not old['bankLinks'] and len(old['ledger'])==3
        assert api(identical,200,'/api/bank',old['version'])=={'added':0}
        priced=api()
        assert [r.get('market') for r in priced['ledger']]==[None,'dewu','taobao']
        assert priced['bankLinks'][shoe['id']]['payment']==62 and priced['bankLinks'][a['id']]['payment']==63
        assert priced['saved'][shoe['id']]['cost']==585
        assert priced['ledger'][1]['baseCny']==1234 and priced['ledger'][1]['cny']==-1271
        assert api(identical,200,'/api/bank',priced['version'])=={'added':0}
        assert api()==priced
    with serve(dw_path) as api:
        assert api()==priced
    with serve(clean('dewu-first.sqlite3')) as api:
        # A newly imported unknown merchant is never a legacy slot for Dewu.
        for shop in ('Other','ALP*Dewu'):
            pdf=statement_pdf(slip(shop,'20.60','9.14'),inline=True)
            assert api(pdf,200,'/api/bank',api()['version'])=={'added':1}
        send(shoe,bag)
        priced=api()
        assert len(priced['ledger'])==2 and priced['ledger'][1]['baseCny']==2000
        assert len(priced['bankLinks'])==2 and sum(x['share'] for x in priced['bankLinks'].values())==914
        assert all(x['payment']==2 and x['kind']=='split' for x in priced['bankLinks'].values())
        assert api(pdf,200,'/api/bank',priced['version'])=={'added':0} and api()==priced
    print('PASS: Dewu merchant replay, isolated equal payments, surcharge, shared debit and late orders.')
    tb=[slip('WEIXIN*Taobao platform','24.55','10.57'),slip('WEIXIN*Taobao platform','11.99','5.24')]
    usd=slip('1688.com','9.70','31.23','08','USD')
    mixed=statement_pdf(*tb,usd,slip('Other','9.70','31.23','08','USD'),inline=True)
    with serve(shop_path) as api:
        send(a,b,c)
        # Two non-PDD rows in the old schema have no shop information.
        with sqlite3.connect(shop_path) as db:
            db.executemany("INSERT INTO bank_operations VALUES(?,'2026-03-09','2026-03-11',?,?,0,1,0,1)",
                           [(41,-2455,-1057),(42,-1199,-524)])
        before=api()
    with sqlite3.connect(shop_path) as db:
        db.executescript('ALTER TABLE bank_operations RENAME COLUMN amount TO cny;'
                         'ALTER TABLE bank_operations RENAME COLUMN source TO pdd;'
                         'ALTER TABLE bank_operations RENAME TO bank_cny;DROP VIEW bank_channels;')
    with serve(shop_path) as api:
        assert api()==before
        v=before['version']
        assert api(mixed,200,'/api/bank',v)=={'added':1}
        applied=api()
        assert [applied['saved'][o['id']]['cost'] for o in (a,b,c)]==[1057,524,3123]
        assert [applied['bankLinks'][o['id']]['payment'] for o in (a,b,c)]==[41,42,43]
        assert applied['bankLinks'][c['id']]['kind']=='previous'
        assert [r['market'] for r in applied['ledger']]==['1688','taobao','taobao']
        assert applied['ledger'][0]['usd']==-970 and 'cny' not in applied['ledger'][0]
        assert api(mixed,200,'/api/bank',applied['version'])=={'added':0}
        assert api()==applied
    with serve(shop_path) as api:
        assert api()==applied
    print('PASS: legacy marketplace debits, merchant enrichment without duplicates, 1688 USD and Minsk midnight.')
    def operator(file,version,pdf,ok):
        run=subprocess.run([str(root/'build/cargo'),'--import-statement',str(file),str(version)],
                           input=pdf,capture_output=True)
        assert (run.returncode==0)==ok,(run.returncode,run.stderr)
        if ok:return json.loads(run.stdout)
    alt=clean('late-orders.sqlite3')
    with serve(alt) as api:
        v=api()['version']
        operator(alt,v+1,mixed,False)
        assert api()['ledger']==[]
        assert operator(alt,v,mixed,True)=={'added':3}
        send(a,b,c)
        late=api()
        assert late['saved']==applied['saved']
        assert operator(alt,late['version'],mixed,True)=={'added':0}
        assert api()==late
    print('PASS: statements before orders, local stdin import, stale revision refusal and replay.')
    for i,(items,charges) in enumerate([
        ([c,purchase('1688','main','20000003',orderId='20000002',date='2026-03-08 16:00:00')],[usd]),
        ([c,purchase('1688','two','20000003',date=c['date'])],[usd]),
        ([c],[usd,usd]),([c],[usd,slip('1688.com','8.88','29.00',unit='USD')]),
        ([c],[usd,slip('1688.com','1.00','0.40')]),
        ([c],[slip('1688.com','9.70','31.23','08','USD','0.05')]),
        ([dict(c,date='2026-03-09 05:00:00')],[usd]),
        ([a],[slip('WEIXIN*Panduo','24.55','10.57'),slip('1688.com','24.55','11.23')]),
        ([c],[slip('WEIXIN*Taobao','63.33','28.68')])
    ]):
        with serve(clean(f'ambiguous{i}.sqlite3')) as api:
            send(*items)
            api(statement_pdf(*charges,inline=True),200,'/api/bank',api()['version'])
            assert api()['bankLinks']=={},i
    with serve(clean('split-dollars.sqlite3')) as api:
        send(first,second,a)
        debit=slip('1688.com','2.98','10.01',unit='USD')
        api(statement_pdf(debit,inline=True),200,'/api/bank',api()['version'])
        links=api()['bankLinks']
        assert len(links)==3 and a['id'] not in links
        assert sum(o['share'] for o in links.values())==1001 and all(o['kind']=='split' for o in links.values())
    with serve(clean('split-taobao.sqlite3')) as api:
        send(a,b,c)
        api(statement_pdf(slip('WEIXIN*Taobao','37.64','16.32'),inline=True),200,'/api/bank',api()['version'])
        links=api()['bankLinks']
        assert len(links)==2 and sum(o['share'] for o in links.values())==1632
    print('PASS: account and currency ambiguity, unrelated merchants, multiple lines, shared parcels and surcharges.')
    manual_pair=clean('manual-1688.sqlite3')
    with serve(manual_pair) as api:
        send(a,c)
        api(statement_pdf(usd,usd,inline=True),200,'/api/bank',api()['version'])
        def bind(o,cost,status,version=None,payment=1):
            change={o['id']:dict(who=o['who'],cost=cost,currency='BYN')}
            return api(dict(changes=change,payment=payment,version=version or api()['version']),status)
        before=api()
        bind(a,3123,422)
        bind(c,3122,422)
        assert api()==before
        bind(c,3123,200)
        paired=api()
        assert paired['bankLinks'][c['id']]==dict(payment=1,kind='exact',share=3123)
        bind(c,3123,409,before['version'])
        bind(c,3123,422,payment=2)
        assert api()==paired
        assert api(statement_pdf(usd,usd,inline=True),200,'/api/bank',paired['version'])=={'added':0}
        assert api()==paired
    print('PASS: explicit choice for ambiguous USD, store, sum, reuse and revision checks.')

# A manual parcel is one physical unit with independent prices, people and weights.
with tempfile.TemporaryDirectory() as tmp:
    path=Path(tmp)/'manual.sqlite3'
    with sqlite3.connect(path) as db:
        db.executescript((root/'schema.sql').read_text())
        db.execute("INSERT INTO shipment(id,gross,tare,charge,sample) VALUES(1,1000,0,500,'')")
        # Existing installations have the previous view, including on an empty workspace.
        db.execute("CREATE VIEW parcel_keys AS SELECT id AS order_id,tracking AS parcel FROM orders WHERE cny IS NOT NULL")
    db.close()
    with serve(path) as api:
        item=dict(id='',title='Товар A',variant='Белый',who='Тест',qty=3,unit=501,cost=721,grams=120,
                  photo='https://images.example/item.png',product='https://shop.example/goods/10')
        later=dict(item,title='Товар Б',qty=1,unit=None,cost=None,grams=None,who='',photo='',product='')
        post=dict(batch='',attach='',load=0,receiptId=0,tracking='',carrier='',date='2026-03-10 12:00:00',
                  shop='Магазин',reference='EX-15',status='waiting',items=[item,later])
        def manual(expected=200,**changes):
            return api({**post,'version':api()['version'],**changes},expected,'/api/manual')
        before=api()
        for bad in [dict(qty=0),dict(unit=-1),dict(grams=0),dict(cost=0),dict(title=''),
                    dict(photo='http://images.example/x.png'),dict(product='https://a:b@shop.example/'),
                    dict(id='not-a-manual-item')]:
            manual(422,items=[item,dict(later,**bad)])
            assert api()==before
        manual(422,load=999)
        manual(422,items=[])
        manual(422,date='2026-02-29 12:00:00')
        manual(422,status='arrived')
        result=manual()
        batch=result['batch']
        manual(409,version=before['version'])
        state=api()
        a,b=[row[1] for row in state['orders']]
        assert a!=b and state['orders'][0][7]==1503 and state['orders'][1][7] is None
        assert state['saved']=={a:dict(who='Тест',grams=120,cost=721,currency='BYN'),b:dict(who='')}
        assert state['manual'][a]==dict(batch=batch,shop=post['shop'],reference='EX-15',product=item['product'])
        assert state['manual'][b]['batch']==batch and state['parcelStatuses']=={'@'+batch:'waiting'}
        assert not api(path='/api/pdd')
        load=api(dict(version=state['version'],action='create',name='Тест',orders=[b]),200,'/api/loads')['loadId']
        assert api()['membership']=={a:load,b:load}
        key='TEST000101'
        items=[dict(item,id=a),dict(later,id=b,grams=35)]
        change=dict(batch=batch,tracking=key,load=load,carrier='Test Carrier',status='transit',items=items)
        manual(422,**{**change,'items':items[:1]})
        manual(422,**{**change,'items':[items[0],items[0]]})
        manual(**change)
        assert api()['parcelStatuses']=={key:'transit'}
        scan=api(dict(tracking=key,action='arrive'),path='/api/arrivals')
        receipt=scan['receipt']
        manual(409,**change)
        assert api()['arrivals']=={key:receipt}
        key='TEST000102'
        change.update(receiptId=receipt['id'],tracking=key,status='arrived')
        manual(**change)
        state=api()
        assert state['arrivals']=={key:receipt} and state['parcelStatuses']=={key:'arrived'}
        more=dict(tracking=key,carrier='Test Carrier',load=load,items=[later])
        manual(422,**more)
        manual(422,attach='wrong',**more)
        manual(422,attach=a,**{**more,'load':0})
        assert api()==state
        manual(attach=a,**more)
        manual(422,**{**change,'tracking':'TEST000103'})
        state=api()
        assert len(state['orders'])==3 and set(state['membership'].values())=={load}
        assert state['arrivals']=={key:receipt} and state['parcelStatuses']=={key:'arrived'}
        api(dict(version=state['version'],changes={b:dict(who='Второй',grams=90,cost=234,currency='BYN')}))
        assert api()['saved'][b]['grams']==90
        api(dict(version=api()['version'],action='close',id=load),path='/api/loads')
        manual(422,attach=a,**more)
        manual(422,**change)

        # Two distinct tracking numbers can share a bank debit across saves.
        slip=statement_pdf('10.03.2026 10:15:00 Retail CHN Test Shop -100.00 CNY 11.03.2026 0.00 -45.01',
                           '10.03.2026 10:16:00 Retail CHN Test Shop +20.00 CNY 11.03.2026 0.00 +9.00',
                           '11.03.2026 10:15:00 Retail CHN Test Shop -10.00 CNY 12.03.2026 0.00 -4.50',inline=True)
        assert api(slip,200,'/api/bank',api()['version'])=={'added':3}
        before=api()
        charges={r['byn']:r['id'] for r in before['ledger']}
        debit=charges[-4501]
        for invalid in [dict(payment=debit,portion=0),dict(payment=debit,portion=4502),
                        dict(payment=charges[900],portion=1),dict(payment=99999,portion=1),
                        dict(payment=debit,portion=10),dict(payment=debit,portion=1,items=[item,item])]:
            manual(422,**invalid)
            assert api()==before
        first=dict(tracking='SPLIT001',items=[dict(later,qty=2,unit=1000),dict(later,unit=2000)],
                   payment=debit,portion=1801)
        paid=manual(**first)
        state=api()
        x,y=[r[1] for r in state['orders'][-2:]]
        for oid,share in [(x,901),(y,900)]:
            assert state['saved'][oid]==dict(who='',cost=share,currency='BYN')
            assert state['bankLinks'][oid]==dict(payment=debit,share=share,kind='split')
        api(dict(version=state['version'],changes={x:dict(who='',cost=700,currency='BYN')}),422)
        assert api(slip,200,'/api/bank',state['version'])=={'added':0}
        second=dict(tracking='SPLIT002',items=[later],payment=debit,portion=2700)
        manual(422,**{**second,'portion':2701})
        assert api()==state
        manual(**second)
        manual(409,version=state['version'],**second)
        manual(422,payment=debit,portion=1,items=[later])
        settled=api()
        z=settled['orders'][-1][1]
        assert settled['saved'][z]['cost']==2700
        assert sum(t['share'] for t in settled['bankLinks'].values() if t['payment']==debit)==4501
        edit=dict(batch=paid['batch'],tracking=first['tracking'],
                  items=[dict(r,id=oid) for r,oid in zip(first['items'],(x,y))])
        manual(422,**edit)
        manual(422,**edit,payment=debit,portion=1802)
        assert api()==settled
        manual(**edit,payment=debit,portion=1700)
        assert api()['saved'][x]['cost']==850
        manual(**edit,payment=0)
        detached=api()
        assert detached['saved'][x]==dict(who='') and detached['bankLinks']=={z:settled['bankLinks'][z]}
        manual(**edit,payment=charges[-450],portion=450)
        assert api()['bankLinks'][x]['share']==225
        final=api()
    with serve(path) as api:
        assert api()==final
    print('PASS: manual parcels, bank portions, rounding, reimport, rollback, grouping, receipt identity, closed loads and restart.')
    with serve(path) as api:
        def remove(kind,ident,expected=200,**opts):
            before=api()
            payload=dict(kind=kind,id=ident,version=before['version'],confirm=True)
            result=api({**payload,**opts},expected,'/api/remove')
            after=api()
            if expected==200:assert after['version']==result['version']==before['version']+1
            else:assert after==before
            return after
        remove('load',load,422,confirm=False)
        remove('load',load,409,version=final['version']-1)
        remove('load',str(load),422)
        remove('unknown',load,422)
        # Delete a nonempty closed shipment, keeping the goods, scans and cost.
        loose=remove('load',load)
        assert loose['membership']==loose['loads']=={} and loose['saved']==final['saved']
        assert loose['arrivals']==final['arrivals'] and loose['orders']==final['orders']
        replacement=api(dict(action='create',name='Другой',version=loose['version'],orders=[]),path='/api/loads')
        assert replacement['loadId']>load
        for amount in (300,-120):
            api(dict(action='payment',amount=amount,name='Тест',day='2026-03-11',note='',version=api()['version']),path='/api/people')
        refund,deposit=api()['payments']
        remove('payment',deposit['id'],422)
        remove('payment',refund['id'])
        assert api()['payments']==[deposit]
        remove('person','Тест',422)
        after=remove('person','Тест',removePayments=True)
        assert 'Тест' not in after['profiles'] and after['payments']==[]
        assert after['saved'][a]==dict(final['saved'][a],who='') and after['saved'][b]==final['saved'][b]
        # Confirmed selection controls the exact set. No effects leak past rollback.
        remove('parcel',a,409,receiptId=0,count=3)
        remove('parcel',a,409,receiptId=receipt['id'],count=1)
        kept=remove('item',a,receiptId=receipt['id'],count=1)
        assert a not in kept['manual'] and kept['arrivals'][key]==receipt and b in kept['saved']
        rest=remove('parcel',b,receiptId=receipt['id'],count=2)
        assert key not in rest['arrivals'] and key not in rest['parcelStatuses']
        assert set(rest['saved'])=={x,y,z}
        kept=remove('item',x,receiptId=0,count=1)
        assert x not in kept['bankLinks'] and kept['ledger']==final['ledger']
        assert kept['bankLinks'][y]==final['bankLinks'][y] and kept['saved'][y]==final['saved'][y]
        after=remove('bank',charges[-450])
        assert after['saved'][y]==dict(who='') and after['saved'][z]==final['saved'][z]
        assert after['bankLinks']=={z:final['bankLinks'][z]}
        assert all(r['id']!=charges[-450] for r in after['ledger'])
        remove('bank',charges[-450],422)
        with sqlite3.connect(path) as check:assert not check.execute('PRAGMA foreign_key_check').fetchall()
    with serve(path) as api:assert api()==after
    print('PASS: confirmed, revision-checked removal, shared parcels, protected refunds, bank shares and load IDs.')

with tempfile.TemporaryDirectory() as tmp:
    path=Path(tmp)/'returns.sqlite3'
    with sqlite3.connect(path) as db:
        db.executescript((root/'schema.sql').read_text())
        db.executescript((root/'src/bank.sql').read_text())
        db.execute("INSERT INTO shipment(id,gross,tare,charge,sample) VALUES(1,1000,0,500,'')")
        db.executemany("INSERT INTO orders(ordered_at,id,title,variant,original,sku,qty,cny,carrier,tracking,image_path,cost,currency) "
                       "VALUES('2026-03-01',?,'Example','','Demo','',1,?,'',?,'',?,'BYN')",
                       [('a',1000,'ONE',500),('b',2000,'ONE',1000),('c',4000,'TWO',2000)])
        db.executemany("INSERT INTO bank_operations VALUES(?,'2026-03-01','2026-03-02',?,?,0,?,?,1)",
                       [(1,-3000,-1500,1,1),(2,2500,1200,0,2),(3,50,150,0,4),(4,-4000,-2000,1,1),(5,4000,1900,0,1)])
        db.executemany("INSERT INTO bank_links VALUES(?,?,?,?)",[('a',1,'split',500),('b',1,'split',1000),('c',4,'exact',2000)])
    db.close()
    with serve(path) as api:
        before=api()
        def allocate(credit,items,status=200,rev=None):
            return api(dict(credit=credit,items=items,version=rev or api()['version']),status,'/api/refund')
        a=dict(id='a',share=520,full=True)
        b=dict(id='b',share=300,full=False)
        allocate(2,[a,b])
        split=api()
        assert split['version']==before['version']+1
        assert split['creditLinks']=={'a':[dict(credit=2,share=520,full=True)],'b':[dict(credit=2,share=300,full=False)]}
        assert all(split[k]==before[k] for k in ('orders','payments','ledger','bankLinks','saved','parcelStatuses'))
        allocate(2,[],409,before['version'])
        for credit,parts in [(1,[a]),(99,[]),(2,{}),(2,[a,a]),(2,[b,b]),(2,[a,dict(b,share=681)]),
                             (2,[dict(b,id='missing')]),(2,[dict(b,share=0)]),(2,[dict(b,share=-1)]),
                             (2,[dict(b,share=10.4)]),(2,[dict(b,full=1)]),(2,[dict(b,share=1001)]),
                             (3,[dict(a,share=10,full=False)]),(3,[dict(a,share=10)])]:
            allocate(credit,parts,422)
            assert api()==split
        api(dict(version=split['version'],order='a',receiptId=0,status='waiting'),422,'/api/parcels')
        # One credit, two parcels, three purchases, and a second credit in USD.
        allocate(2,[a,b,dict(b,id='c',share=380)])
        allocate(3,[dict(b,share=150)])
        after=api()
        assert after['creditLinks']['b']==[dict(credit=2,share=300,full=False),dict(credit=3,share=150,full=False)]
        allocate(2,[dict(b,share=851)],422)
        assert api()==after
    with serve(path) as api:
        assert api()==after
        # A later final credit must not freeze the whole earlier operation.
        allocate(2,[a,dict(b,share=680,full=True)])
        allocate(3,[dict(b,share=121)])
        assert api()['creditLinks']['b']==[dict(credit=2,share=680,full=True),dict(credit=3,share=121,full=False)]
        allocate(3,[dict(b,share=150,full=True)],422)
        allocate(3,[dict(b,share=150)])
        allocate(2,[])
        cleared=api()
        assert cleared['creditLinks']=={'b':[dict(credit=3,share=150,full=False)]}
        assert cleared['bankLinks']==before['bankLinks'] and cleared['ledger']==before['ledger']
        allocate(2,[a,b])
        api(dict(version=api()['version'],kind='item',id='a',receiptId=0,count=1,confirm=True),200,'/api/remove')
        assert api()['creditLinks']=={'b':after['creditLinks']['b']}
        api(dict(version=api()['version'],kind='bank',id=2,confirm=True),200,'/api/remove')
        assert api()['creditLinks']==cleared['creditLinks']
        assert api()['saved']['b']==before['saved']['b']
        allocate(5,[dict(id='c',share=1900,full=True)])
    # If the shop later confirms a manually assigned refund it must not be counted twice.
    with sqlite3.connect(path) as db:
        db.execute("INSERT INTO pdd_refunds VALUES('c')")
    db.close()
    with serve(path) as api:
        assert not any('refundOf' in r for r in api()['ledger'])
        allocate(5,[dict(id='c',share=1899,full=True)])
        allocate(5,[])
        assert [(r['id'],r['refundOf']) for r in api()['ledger'] if 'refundOf' in r]==[(5,4)]
        allocate(3,[dict(id='c',share=25,full=False)],422)
    print('PASS: statement returns, split debits, independent shares, partial credit, replay, rollback, undo and automatic link precedence.')
