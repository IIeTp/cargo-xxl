"""Only fresh, disposable databases and an explicit loopback model stub."""
import concurrent.futures,http.client,http.server,json,os,secrets,socket,sqlite3,subprocess,tempfile,threading,time
from pathlib import Path
root=Path(__file__).resolve().parents[1]
calls=[]
lookups=[]
cf_url_path='/client/v4/accounts/'+'1'*32+'/ai'
qwen_id='@cf/qwen/qwen3.8-27b'
class Model(http.server.BaseHTTPRequestHandler):
    def log_message(self,*a):pass
    def do_GET(self):
        lookups.append((self.path,self.headers.get('Authorization')))
        if self.headers.get('Authorization')!='Bearer '+secret:
            self.send_response(403);self.end_headers();return
        if self.path=='/v1/models':
            data=dict(data=[dict(id='second-model'),dict(id='first-model'),dict(id='first-model'),dict(id=secret),dict(id='bad name')])
        elif self.path.startswith(cf_url_path+'/models/search?task=Text%20Generation&per_page=100&page='):
            items=[dict(id='uuid',name=qwen_id,task=dict(name='Text Generation'),description='a'*69000),
                   dict(name='@cf/mock/audio',task=dict(name='Speech Recognition'))] if self.path.endswith('=1') else [
                   dict(name='@cf/mock/text'),dict(name=qwen_id),dict(name='@cf/'+secret)]
            data=dict(success=True,result=items,result_info=dict(total_pages=2))
        else:
            self.send_response(404);self.end_headers();return
        self.send_response(200);self.end_headers();self.wfile.write(json.dumps(data).encode())
    def do_POST(self):
        body=json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        calls.append((self.headers.get('Authorization'),body))
        data=json.loads(body['messages'][1]['content'])
        if data.get('sku','').startswith('http-'):
            _,status,code=data['sku'].split('-')
            self.send_response(int(status));self.end_headers()
            self.wfile.write(json.dumps({'errors':[dict(code=int(code),message=secret)]}).encode())
            return
        translated=dict(title='Лампа',variant='Белая')
        finish='stop'
        if 'items' in data:
            # Reordered output must not swap the products. Ignore any unrequested data.
            translated={k:dict(title='Товар '+k,variant=v['sku'],type='old') for k,v in reversed(list(data['items'].items()))}
            translated['p999']=dict(title='Unknown',variant='')
            if data['items']['p1']['sku']=='partial':del translated['p1']['variant']
            if data['items']['p1']['sku']=='cut':finish='length'
        output=json.dumps(translated,ensure_ascii=False)
        self.send_response(200);self.end_headers()
        self.wfile.write(json.dumps({'choices':[{'message':{'content':output},'finish_reason':finish}]}).encode())
model=http.server.HTTPServer(('127.0.0.1',0),Model)
threading.Thread(target=model.serve_forever,daemon=True).start()
url=f'http://127.0.0.1:{model.server_port}/v1/chat/completions'
password=secrets.token_urlsafe(24)
secret=secrets.token_urlsafe(32)
class Client:
    def __init__(self):
        self.headers={'Content-Type':'application/json','X-Cargo':'8777'}
    def send(self,path,data=None,status=200,verb=None):
        c=http.client.HTTPConnection('127.0.0.1',port,timeout=6)
        c.request(verb or ('POST' if data is not None else 'GET'),'/api/'+path,None if data is None else json.dumps(data),self.headers)
        res=c.getresponse();raw=res.read();c.close()
        assert res.status==status,(path,res.status,status)
        assert secret.encode() not in raw and password.encode() not in raw
        cookie=res.getheader('Set-Cookie')
        if cookie:
            assert 'HttpOnly' in cookie and 'SameSite=Strict' in cookie
            self.headers['Cookie']=cookie.split(';')[0]
        j=json.loads(raw)
        if path=='state' and status==200 and data is None:self.headers['X-Cargo-Space']=j['account']['space']
        return j
    def update(self,path,**data):
        version=self.send('state')['version']
        return self.send(path,dict(data,version=version))
    def translate(self,order):
        return self.job('ai/translate',dict(id=order))
    def job(self,path,data):
        job=self.send(path,data)['job']
        for _ in range(60):
            result=self.send('ai/result',dict(job=job))
            if not result.get('pending'):return result
            time.sleep(.05)
        raise AssertionError('AI timeout')
def start():
    global port
    with socket.socket() as sock:
        sock.bind(('127.0.0.1',0));port=sock.getsockname()[1]
    p=subprocess.Popen([root/'build/cargo',db,root/'public/index.html',str(port)],stdout=subprocess.PIPE,env=dict(os.environ,CARGO_LOCAL_AI=url))
    assert b'http://127' in p.stdout.readline()
    return p
with tempfile.TemporaryDirectory() as work:
    db=Path(work)/'cargo.sqlite3'
    with sqlite3.connect(db) as cx:
        cx.executescript((root/'schema.sql').read_text())
        cx.execute("INSERT INTO shipment(id,gross,tare,charge,sample) VALUES(1,1,0,0,'')")
    cx.close()
    proc=start()
    try:
        anon=Client()
        assert anon.send('state',status=401)['setup']
        for path in ['pdd','orders','people','bank','statement','loads','ai/settings','ai/models','ai/preview','translation','parcels','arrivals','manual','refund','link']:
            anon.send(path,{},401)
        anon.send('register',dict(login='second',password=password),409)
        def signup(n):
            client=Client()
            try:
                client.send('setup',dict(login='first'+str(n),password=password))
                return client
            except AssertionError as e:
                if e.args[0]==('setup',409,200):return None
                raise
        with concurrent.futures.ThreadPoolExecutor(2) as pool:
            clients=list(pool.map(signup,[1,2]))
        assert clients.count(None)==1
        admin=next(c for c in clients if c)
        info=admin.send('state')['account'];assert info['super']
        anon.send('register',dict(login='user',password=password,super=True),403)
        anon.send('setup',dict(login='third',password=password),409)
        user=Client();user.send('register',dict(login='user',password=password))
        u=user.send('state')['account'];assert not u['super'] and info['space']!=u['space']
        tenant=sqlite3.connect(str(db)+'.'+u['space']+'.sqlite3')
        try:
            assert tenant.execute('PRAGMA journal_mode').fetchone()==('wal',)
            tenant.execute('BEGIN EXCLUSIVE')
            tenant.execute('UPDATE shipment SET version=version+1')
            assert user.send('state')['version']==1
        finally:
            tenant.rollback()
            tenant.close()
        user.send('ai/grant',dict(login='user',granted=True),403)
        defaults=user.send('ai/settings',{})
        assert 'admins' not in defaults and not defaults['shared'] and not defaults['aiReady']
        assert not admin.send('ai/settings',{})['grantAll']
        user.send('ai/grant',dict(grantAll=True),403)
        admin.send('ai/grant',dict(grantAll='yes'),422)
        admin.send('ai/grant',dict(grantAll=True,login='user',granted=True),422)
        assert not admin.send('state')['account']['aiReady']
        row=dict(id='260101-12345678901234',date='2026-01-01 06:12:34',title='灯',sku='白',original='灯',qty=1,paid=True,
                 carrier='',tracking='',who='Internal',cny=780,path='photos/demo.png',stage='waiting',goodsId='873',skuId='12')
        other=dict(row,id='260101-12345678901235',who='Unknown',original='hidden',title='hidden',stage='signed',goodsId='998877665544332211')
        admin.update('orders',rows=[row,other])
        admin.update('loads',action='create',name='Freight',orders=[])
        assert not any(user.send('state')[k] for k in ['orders','loads','payments','recipients','bankLinks'])
        user.update('orders',rows=[dict(row,who='Other tenant',stage='transit')])
        user.headers['X-Cargo-Space']=info['space']
        user.send('people',dict(action='create',version=2,name='Bypass'),403)
        user.send('manual',dict(version=2),403)
        user.send('refund',dict(credit=1,items=[],version=2),403)
        user.send('remove',dict(kind='item',id=row['id'],count=1,receiptId=0,confirm=True,version=2),403)
        user.headers['X-Cargo-Space']=u['space']
        first=row['id'];assert admin.send('pdd')[first]['refresh']
        assert not admin.send('pdd')[other['id']]['refresh']
        assert admin.update('orders',rows=[dict(row,action='update',stage='transit',tracking='ABC199991')])['updated']==1
        assert admin.update('orders',rows=[dict(row,action='update',stage='signed')])['updated']==1
        assert not admin.send('pdd')[first]['refresh'] and user.send('pdd')[first]['refresh']
        before=admin.send('state')
        assert before['pdd'][first]['goodsId']=='873' and not before['arrivals']
        assert before['orders'][0][9]=='ABC199991'
        admin.send('state',dict(version=before['version'],changes={first:dict(who='Internal',grams=100,cost=320,currency='BYN')}),verb='PUT')
        admin.update('people',action='payment',name='Internal',day='2026-03-01',amount=230,note='Secret note')
        link=admin.send('link',{'name':'Internal'})['token']
        assert len(link)==88
        admin.update('people',action='rename',name='Internal',newName='Alias',display='Мария')
        assert anon.send('report',dict(token=link))['name']=='Мария'
        admin.update('people',action='rename',name='Alias',newName='Alias',display='Маша')
        assert admin.send('state')['profiles']['Alias']=='Маша'
        assert link==admin.send('link',{'name':'Alias'})['token']
        data=anon.send('report',dict(token=link,name='Unknown'))
        assert data['loads']=={} and 'load' not in data['items'][0]
        assert data['paid']==230 and data['name']=='Маша' and len(data['items'])==1 and data['items'][0]['cost']==320
        assert data['items'][0]['goodsId']=='873' and 'skuId' not in data['items'][0]
        assert other['goodsId'] not in json.dumps(data)
        assert data['items'][0]['grams']==100 and data['items'][0]['delivery'] is None
        assert 'estimatedGrams' not in data['items'][0]
        assert all(w not in json.dumps(data) for w in ['Internal','Alias','Unknown','hidden','ABC199991',first,'Secret note','Freight'])
        # A credit can span recipients. A personal link only discloses its own share.
        with sqlite3.connect(db) as cx:
            cx.execute("INSERT INTO bank_operations VALUES(88,'2026-03-19','2026-03-20',1950,900,0,0,2,1)")
        # A connection context only ends the transaction. Don't let a test
        # connection keep the WAL open across the migration restarts below.
        cx.close()
        admin.update('refund',credit=88,items=[dict(id=first,share=120,full=False),dict(id=other['id'],share=630,full=True)])
        limited=anon.send('report',dict(token=link))
        assert limited['paid']==230 and limited['items']==[dict(data['items'][0],refund=120)]
        assert not user.send('state')['creditLinks']
        admin.update('refund',credit=88,items=[dict(id=first,share=325,full=True)])
        closed=anon.send('report',dict(token=link))
        assert closed['items']==[dict(data['items'][0],status='returned',refund=325,fullRefund=True)]
        admin.update('refund',credit=88,items=[])
        assert anon.send('report',dict(token=link))==data
        admin.update('loads',action='assign',id=1,orders=[first,other['id']])
        admin.send('state',dict(version=admin.send('state')['version'],changes={first:dict(who='Alias',cost=320,currency='BYN')},
            shipment=dict(id=1,gross=50000,tare=5000,charge=50000)),verb='PUT')
        data=anon.send('report',dict(token=link))
        assert data['items'][0]['load']==1
        assert data['loads']=={'1':dict(id=1,name='Freight',status='open',closed=None)}
        assert len(data['items'])==1 and data['items'][0]['grams'] is None and data['items'][0]['delivery'] is None
        assert 'estimatedGrams' not in data['items'][0]
        assert admin.send('state')['estimatedGrams'][first]==22500
        assert admin.send('state')['delivery'][first]==25000
        assert 'grams' not in admin.send('state')['saved'][first]
        assert 'hidden' not in json.dumps(data) and 'Alias' not in json.dumps(data)
        def packing(weight):
            admin.send('state',dict(version=admin.send('state')['version'],changes={},
                shipment=dict(id=1,gross=50800,tare=weight,cargoCharge=65001,localCharge=235)),verb='PUT')
            return anon.send('report',dict(token=link))['items'][0]
        waiting=packing(None)
        assert waiting['cost']==320 and waiting['delivery'] is None and waiting['grams'] is None
        assert packing(0)['delivery'] is None
        assert packing(5000)['delivery'] is None
        def weigh(**fields):
            change=dict(who='Alias',cost=320,currency='BYN',**fields)
            admin.send('state',dict(version=admin.send('state')['version'],changes={first:change}),verb='PUT')
            return anon.send('report',dict(token=link))['items'][0]
        assert weigh(grams=11450)['delivery']==16309
        # A third purchase switches between estimated and fully measured
        # billing. The link must always agree with the workspace, including
        # ties and excluded (returned or cancelled) unweighed parcels.
        with sqlite3.connect(db) as cx:
            cx.execute("UPDATE orders SET grams=11450 WHERE id=?",(other['id'],))
            cx.execute("""INSERT INTO orders(id,ordered_at,title,variant,original,sku,qty,cny,carrier,tracking,image_path,who)
                VALUES('tmp-report','2026-03-01','extra','','','',1,500,'','TMP12345','','Unknown')""")
            cx.execute("INSERT INTO load_items VALUES('tmp-report',1)")
            cx.execute("UPDATE loads SET charge=5,local_charge=0 WHERE id=1")
        cx.close()
        for action,expected in [('',2),("INSERT INTO parcel_statuses VALUES('TMP12345','cancelled')",1),
                                ("UPDATE parcel_statuses SET status='transit' WHERE tracking='TMP12345'",2),
                                ("INSERT INTO pdd_refunds VALUES('tmp-report')",1)]:
            with sqlite3.connect(db) as cx:
                if action:cx.execute(action)
            cx.close()
            limited=anon.send('report',dict(token=link))
            assert len(limited['items'])==1 and limited['items'][0]['delivery']==admin.send('state')['delivery'][first]==expected
        with sqlite3.connect(db) as cx:
            cx.execute("PRAGMA foreign_keys=ON")
            cx.execute("DELETE FROM orders WHERE id='tmp-report'")
            cx.execute("DELETE FROM parcel_statuses WHERE tracking='TMP12345'")
            cx.execute("UPDATE orders SET grams=NULL WHERE id=?",(other['id'],))
            cx.execute("UPDATE loads SET charge=65236,local_charge=235 WHERE id=1")
        cx.close()
        assert packing(None)['delivery'] is None
        assert packing(5000)['delivery']==16309
        assert weigh()['delivery'] is None
        data=anon.send('report',dict(token=link))
        second=admin.send('link',dict(name='Alias',rotate=True))['token']
        anon.send('report',dict(token=link),404);assert second!=link
        anon.send('report',dict(token=u['space']+second[24:]),404)
        cfg=dict(endpoint=url,prompt='Use concise words',model='local-test',key=secret)
        cf='https://api.cloudflare.com/client/v4/accounts/{}/ai/v1/chat/completions'
        account_id='af12'*8
        for bad_id in ['ACCOUNT_ID',secret,'X'*32,'a'*31,'b'*33]:
            admin.send('ai/save',dict(cfg,endpoint=cf.format(bad_id)),422)
            admin.send('ai/models',dict(endpoint=cf.format(bad_id),key=secret),422)
        admin.send('ai/save',dict(cfg,endpoint=cf.format(account_id),key=account_id),422)
        admin.send('ai/models',dict(endpoint=cf.format(account_id),key=account_id),422)
        admin.send('ai/save',dict(cfg,endpoint=cf.format(account_id),key=''),409)
        cf_cfg=dict(cfg,endpoint=cf.format(account_id),model=qwen_id)
        assert admin.send('ai/save',cf_cfg)['hasKey']
        assert admin.send('ai/save',dict(cf_cfg,key=''))['endpoint']==cf_cfg['endpoint']
        assert not admin.send('ai/save',dict(cf_cfg,key='',clear=True))['hasKey']
        admin.send('ai/models',dict(endpoint=url),403)
        admin.send('ai/models',dict(endpoint='http://127.0.0.1:99/v1/chat/completions',key=secret),422)
        admin.send('ai/models',dict(endpoint=url,key='invalid token'),422)
        assert not lookups
        assert admin.job('ai/models',dict(endpoint=url,key=secret))['models']==['second-model','first-model']
        assert not admin.send('ai/settings',{})['hasKey']
        assert admin.job('ai/models',dict(endpoint=url,key='rejected'))['error']=='access'
        assert admin.send('ai/save',cfg)['hasKey']
        assert admin.job('ai/models',dict(endpoint=url))['models']==['second-model','first-model']
        admin.send('ai/models',dict(endpoint='https://invalid.example/v1/chat/completions'),403)
        assert not calls and len(lookups)==3
        admin.send('ai/save',dict(cfg,key='',endpoint='https://invalid.example/test'),409)
        admin.send('ai/save',dict(cfg,endpoint='http://127.0.0.1:99/'),422)
        admin.send('ai/save',dict(cfg,key='',prompt='  exact\nnext line  '))
        assert admin.translate(first)['title']=='Лампа'
        assert calls[-1][1]['messages'][0]['content']=='  exact\nnext line  '
        assert calls[-1][0]=='Bearer '+secret
        assert 'Alias' not in str(calls) and 'ABC199991' not in str(calls)
        assert 'reasoning_effort' not in calls[-1][1] and 'chat_template_kwargs' not in calls[-1][1]
        admin.send('ai/save',dict(cfg,key='',reasoning='off'),422)
        qwen=dict(cfg,model='@cf/qwen/qwen3.8-27b',key='')
        assert admin.send('ai/save',qwen)['reasoning']==''
        for invalid in ['none','minimal','high',True,None]:
            admin.send('ai/save',dict(qwen,reasoning=invalid),422)
        for level in ['xhigh','medium','low']:
            saved=admin.send('ai/save',dict(qwen,reasoning=level))
            assert saved['hasKey'] and saved['reasoning']==level
            assert admin.translate(first)['title']=='Лампа'
            assert calls[-1][1]['reasoning_effort']==level and 'chat_template_kwargs' not in calls[-1][1]
        assert admin.send('ai/save',dict(qwen,reasoning='off'))['reasoning']=='off'
        assert admin.send('ai/save',qwen)['reasoning']=='off'  # Older client editing the prompt.
        assert admin.translate(first)['title']=='Лампа'
        assert calls[-1][1]['chat_template_kwargs']=={'enable_thinking':False}
        assert 'reasoning_effort' not in calls[-1][1]
        assert admin.send('ai/save',dict(cfg,key=''))['reasoning']==''
        assert admin.translate(first)['title']=='Лампа'
        assert set(calls[-1][1])=={'model','messages'}
        admin.send('ai/save',dict(qwen,reasoning='off'))
        shared=dict(endpoint='https://example.com/v1/chat/completions',model='ignored',shared=True,prompt='Translate')
        admin.send('ai/save',dict(qwen,prompt=''),422)
        user.send('ai/save',shared,403)
        user.send('ai/translate',dict(id=first),403)
        # A grant must work before the administrator has ever saved AI settings.
        def check_default(client):
            account=client.send('state')['account']
            assert account['granted'] and account['aiReady'] and account['aiBatchSize']==50
            settings=client.send('ai/settings',{})
            assert settings['shared'] and settings['aiReady'] and not settings['hasKey']
            assert settings['endpoint']==defaults['endpoint'] and settings['model']==settings['reasoning']==''
            assert settings['prompt']=='' and settings['defaultPrompt']==defaults['prompt']
            assert qwen['prompt'] not in str(settings) and qwen['prompt'] not in str(account)
            assert client.translate(first)['title']=='Лампа'
            auth,request=calls[-1]
            assert auth=='Bearer '+secret and request['model']==qwen_id
            assert request['messages'][0]['content']==qwen['prompt']
            assert request['chat_template_kwargs']=={'enable_thinking':False}
        assert admin.send('ai/grant',dict(grantAll=True))['grantAll']
        assert not admin.send('state')['account']['granted']
        check_default(user)
        later=Client()
        later.send('register',dict(login='later',password=password))
        later.update('orders',rows=[dict(row,who='Independent')])
        check_default(later)
        with sqlite3.connect(db) as cx:
            assert cx.execute('SELECT count(*) FROM ai_settings').fetchone()==(1,)
        cx.close()
        # Translate a new draft in the recipient's own workspace with the
        # shared model. No order or revision is written until the final import.
        pending=later.send('state')
        assert pending['account']['aiReady'] and admin.send('state')['account']['aiReady']
        draft=dict(id='260101-20000000001112',original='蓝色台灯',sku='白',version=pending['version'])
        sent=len(calls)
        later.send('ai/preview',dict(draft,id=first),409)
        later.send('ai/preview',dict(draft,version=pending['version']-1),409)
        later.send('ai/preview',dict(draft,id='invalid'),422)
        later.send('ai/preview',dict(draft,original='a'*513),422)
        later.send('ai/preview',dict(draft,sku='control\ncharacter'),422)
        assert len(calls)==sent
        translation=later.job('ai/preview',dict(draft,who='Do not share',tracking='ABC199991'))
        assert later.send('state')==pending
        body=calls[-1][1]
        assert body['messages'][0]['content']==qwen['prompt'] and body['model']==qwen_id
        assert body['chat_template_kwargs']=={'enable_thinking':False}
        content=json.loads(body['messages'][1]['content'])
        assert set(content)=={'original','sku','output_format'}
        assert content['original']==draft['original'] and content['sku']==draft['sku']
        assert set(json.loads(content['output_format'][5:]))=={'title','variant'}
        assert translation==dict(title='Лампа',variant='Белая')
        def batch(rows):
            return dict(version=pending['version'],items=rows)
        another=dict(draft,id='260101-20000000001113',sku='蓝',who='Test',tracking='ABC199991')
        for rows,code in [([],422),([draft,draft],422),([draft,dict(another,id=first)],409),([draft,dict(another,sku=None)],422),([draft]*129,422)]:
            later.send('ai/preview',batch(rows),code)
        assert len(calls)==sent+1
        many=later.job('ai/preview',batch([draft,another]))
        assert len(calls)==sent+2 and later.send('state')==pending
        assert many==dict(items=dict(p1=dict(title='Товар p1',variant='白'),p2=dict(title='Товар p2',variant='蓝')))
        packet=json.loads(calls[-1][1]['messages'][1]['content'])
        assert set(packet)=={'output_format','items'} and 'type' not in packet['output_format']
        assert packet['items']==dict(p1=dict(original=draft['original'],sku='白'),p2=dict(original=draft['original'],sku='蓝'))
        partial=later.job('ai/preview',batch([dict(draft,sku='partial'),another]))
        assert partial=={'items':{'p2':many['items']['p2']}}
        assert later.job('ai/preview',batch([dict(draft,sku='cut'),another]))=={'error':'size'}
        all_rows=[dict(draft,id='260101-'+str(30000000000000+i),sku=str(i)) for i in range(128)]
        # An older tab may still send the whole list. Reject it locally before
        # calling the model, including when its settings belong to another account.
        assert pending['account']['aiBatchSize']==50
        assert later.send('ai/settings',{})['aiBatchSize']==50
        # A completed local result must be retrievable while the primary
        # account waits for a SQLite lock, and consumed exactly once.
        job=later.send('ai/preview',batch(all_rows[:51]))
        stale=dict(version=admin.send('state')['version']+1,changes={})
        with concurrent.futures.ThreadPoolExecutor(1) as pool:
            with sqlite3.connect(db) as lock:
                lock.execute('BEGIN IMMEDIATE')
                blocked=pool.submit(admin.send,'state',stale,409,'PUT')
                time.sleep(.025)
                assert later.send('ai/result',job)==dict(error='size',maxItems=50)
                assert not blocked.done(),'AI result waited for the pending write'
            lock.close()
            blocked.result()
        later.send('ai/result',job,404)
        for count in (90,95):
            assert later.job('ai/preview',batch(all_rows[:count]))==dict(error='size',maxItems=50)
        assert len(calls)==sent+4
        group=later.job('ai/preview',batch(all_rows[:50]))['items']
        assert len(group)==50 and group['p50']['variant']=='49' and len(calls)==sent+5
        assert calls[-1][1]['max_completion_tokens']==1024+50*96
        assert admin.send('ai/save',dict(cfg,key=''))['aiBatchSize']==128
        full=later.job('ai/preview',batch(all_rows))['items']
        assert len(full)==128 and full['p128']['variant']=='127' and len(calls)==sent+6
        admin.send('ai/save',dict(qwen,reasoning='off'))
        for http_status,code,reason in [(400,3003,'parameters'),(413,3006,'size'),(408,3007,'timeout'),
                                 (429,3036,'quota'),(429,3040,'capacity'),(429,0,'limit'),
                                 (403,5018,'access'),(404,3042,'model'),(524,0,'timeout'),
                                 (502,0,'service'),(500,0,'service')]:
            problem=later.job('ai/preview',dict(draft,sku=f'http-{http_status}-{code}'))
            assert problem==dict(error=reason,providerStatus=http_status),problem
        assert later.send('state')==pending
        sent=len(calls)
        translated=dict(row,id=draft['id'],original=draft['original'],title='Ночник',who='Test',
            translation=dict(variant=translation['variant']))
        invalid=dict(translated,id='260101-20000000001113',translation=dict(variant=None))
        later.send('orders',dict(version=pending['version'],rows=[translated,invalid]),422)
        assert later.send('state')==pending
        assert later.update('orders',rows=[translated])['added']==1
        saved=later.send('state')
        assert saved['version']==pending['version']+1
        assert saved['orders'][-1][2:6]==['Ночник','Белая','蓝色台灯','白']
        assert saved['saved'][draft['id']]['who']=='Test'
        desc=saved['pdd'][draft['id']]
        assert 'type' not in desc and desc['goodsId']=='873' and desc['stage']=='waiting'
        assert desc['titleRu'] and desc['variantRu'] and 'typeRu' not in desc
        assert later.update('orders',rows=[dict(translated,title='Duplicate')])['skipped']==1
        later.send('orders',dict(version=saved['version'],rows=[dict(translated,action='force')]),422)
        assert later.send('state')==saved
        later.update('orders',rows=[dict(row,id=draft['id'],action='force',sku='红',original='灯具')])
        assert later.send('state')['orders'][-1][2:6]==['Ночник','Белая','灯具','红']
        assert len(calls)==sent
        saved_group=later.job('ai/translate',dict(items=[dict(id=first),dict(id=draft['id'])]))
        assert saved_group['items']['p2']['variant']=='红'
        # A selection may span multiple model requests. Save it atomically, once,
        # and preserve individual fields that were localized before this request.
        more=[dict(row,id='260101-'+str(50000000000000+i)) for i in range(129)]
        later.update('orders',rows=more)
        later.update('translation',id=first,title='Своё название',variant='白',manual=True)
        before=later.send('state')
        revision=before['version']
        changes=[dict(id=o['id'],title='Светильник '+str(i),variant='Белый') for i,o in enumerate(more)]
        changes.extend([dict(id=first,title='Перезапись',variant='Новый вариант'),
                        dict(id=draft['id'],title='Перезапись',variant='Перезапись')])
        for invalid_rows in ([],{},[changes[0],None],[changes[0],changes[0]],
                             [changes[0],dict(changes[1],title='')],
                             [changes[0],dict(changes[1],id=other['id'])],
                             [changes[0],dict(changes[1],manual=True)],
                             [changes[0],dict(changes[1],replaceLocalized=True)]):
            later.send('translation',dict(version=revision,items=invalid_rows),422)
        later.send('translation',dict(version=revision,items=changes,id=first),422)
        later.send('translation',dict(version=revision-1,items=changes),409)
        assert later.send('state')==before
        assert later.send('translation',dict(version=revision,items=changes))['version']==revision+1
        later.send('translation',dict(version=revision,items=changes),409)
        after=later.send('state')
        result_by_id={o[1]:o[2:6] for o in after['orders']}
        assert after['version']==revision+1
        for change in changes[:-2]:
            assert result_by_id[change['id']]==[change['title'],'Белый','灯','白']
            flags=after['pdd'][change['id']]
            assert flags['titleRu'] and flags['variantRu']
        assert result_by_id[first]==['Своё название','Новый вариант','灯','白']
        assert result_by_id[draft['id']]==['Ночник','Белая','灯具','红']
        assert user.send('state')['orders'][0][2]=='灯'
        assert len(calls)==sent+1
        assert admin.send('ai/settings',{})['grantAll']
        admin.send('ai/grant',dict(grantAll=False))
        revoked=user.send('ai/settings',{})
        assert not revoked['granted'] and not revoked['shared'] and not revoked['aiReady']
        later.send('ai/translate',dict(id=first),403)
        assert not later.send('state')['account']['aiReady']
        later.send('ai/preview',dict(draft,id='260101-20000000009998',version=later.send('state')['version']),403)
        user.send('ai/translate',dict(id=first),403)
        admin.send('ai/grant',dict(login='user',granted=True))
        check_default(user)
        user.send('ai/save',shared)
        user.send('ai/models',dict(endpoint=url),403)
        result=user.translate(first)
        assert calls[-1][1]['model']==qwen['model'] and calls[-1][1]['messages'][0]['content']=='Translate'
        assert calls[-1][1]['chat_template_kwargs']=={'enable_thinking':False}
        assert 'reasoning_effort' not in calls[-1][1]
        # A custom prompt is local. Clearing it resumes live inheritance without copying text.
        admin.send('ai/save',dict(qwen,prompt='Updated owner instructions'))
        assert user.translate(first)['title']=='Лампа'
        assert calls[-1][1]['messages'][0]['content']=='Translate'
        inherited=user.send('ai/save',dict(shared,prompt=''))
        assert inherited['prompt']=='' and 'Updated owner instructions' not in str(inherited)
        assert user.translate(first)['title']=='Лампа'
        assert calls[-1][1]['messages'][0]['content']=='Updated owner instructions'
        admin.send('ai/save',qwen)
        assert user.translate(first)['title']=='Лампа'
        assert calls[-1][1]['messages'][0]['content']==qwen['prompt']
        user.update('translation',id=first,**result)
        assert user.send('state')['orders'][0][2]=='Лампа' and admin.send('state')['orders'][0][2]=='灯'
        def marks(client,id):
            item=client.send('state')['pdd'][id]
            return tuple(item[k] for k in ('titleRu','variantRu'))
        assert marks(user,first)==(True,True) and marks(admin,first)==(False,False)
        assert set(user.send('pdd')[first])=={'day','refresh'}
        # A source temporarily matching the translation must not unlock that field.
        user.update('orders',rows=[dict(row,action='update',original='Лампа',sku='Белая')])
        user.update('orders',rows=[dict(row,action='force',original='新灯',sku='红',tracking='CDF123456')])
        state=user.send('state')
        assert state['orders'][0][2:6]==['Лампа','Белая','新灯','红'] and state['orders'][0][9]=='CDF123456'
        user.update('translation',id=first,title='Другая',variant='Чёрная',type='Новый тип')
        assert user.send('state')['orders'][0][2:4]==['Лампа','Белая']
        assert 'type' not in user.send('state')['pdd'][first]
        manual=dict(row,id='260101-12345678901239',title='Моя лампа',sku='')
        user.update('orders',rows=[manual])
        assert marks(user,manual['id'])==(True,False)
        user.update('translation',id=manual['id'],title='Чужой текст',variant='')
        assert marks(user,manual['id'])==(True,False)
        # Editing just the name must leave the source SKU free to change.
        user.update('translation',id=manual['id'],title='Lamp',variant='',manual=True)
        assert marks(user,manual['id'])==(True,False)
        user.update('orders',rows=[dict(manual,action='force',sku='XL',original='新款')])
        assert user.send('state')['orders'][1][2:4]==['Lamp','XL']
        user.update('translation',id=manual['id'],title='Ночник',variant='XL',replaceLocalized=True)
        assert marks(user,manual['id'])==(True,True)
        user.update('orders',rows=[dict(manual,action='update',sku='XXL')])
        assert user.send('state')['orders'][1][2:4]==['Ночник','XL']
        assert 'type' not in user.send('state')['pdd'][manual['id']]
        # A deliberate clear must survive both translation and forced import.
        user.update('translation',id=manual['id'],title='Ночник',variant='',manual=True)
        user.update('translation',id=manual['id'],title='Другая',variant='Белая')
        user.update('orders',rows=[dict(manual,action='force',sku='L',original='改款')])
        assert user.send('state')['orders'][1][2:6]==['Ночник','','改款','L']
        assert marks(user,manual['id'])==(True,True)
        user.update('translation',id=manual['id'],title='Ночник',variant='XL',manual=True)
        admin.send('ai/grant',dict(grantAll=True))
        restored=admin.send('ai/grant',dict(grantAll=False))
        assert {a['login']:a['granted'] for a in restored['admins']}=={'user':True,'later':False}
        assert user.send('ai/settings',{})['shared']
        assert not later.send('ai/settings',{})['granted']
        admin.send('ai/grant',dict(login='user',granted=False))
        user.send('ai/translate',dict(id=first),403)
        # A manual URL belongs only to the assigned person's report.
        product='https://shop.example/goods/21'
        entry=dict(id='',title='Ручная позиция',variant='',who='Manual person',qty=1,unit=None,
                   cost=401,grams=None,photo='https://images.example/example.jpg',product=product)
        parcel=dict(batch='',attach='',load=0,receiptId=0,tracking='',carrier='',date='2026-03-10 12:00:00',
                    shop='Manual shop',reference='PRIVATE-ID',status='waiting',items=[entry])
        batch=user.update('manual',**parcel)['batch']
        manual_id=user.send('state')['orders'][-1][1]
        assert manual_id not in admin.send('state')['manual']
        admin.send('manual',dict(parcel,batch=batch,version=admin.send('state')['version']),422)
        report_token=user.send('link',{'name':'Manual person'})['token']
        report=anon.send('report',dict(token=report_token))
        assert len(report['items'])==1 and report['items'][0]['product']==product
        assert report['items'][0]['status']=='waiting' and report['items'][0]['delivery'] is None
        assert report['items'][0]['cny'] is None and report['items'][0]['cost']==401
        assert all(w not in json.dumps(report) for w in [manual_id,batch,'Manual shop','PRIVATE-ID'])
        target=dict(kind='person',id='Manual person',confirm=True)
        # A public link cannot perform an admin action. A different workspace
        # cannot target the recipient even when its operator is the superuser.
        anon.send('remove',dict(target,version=1),401)
        admin.send('remove',dict(target,version=admin.send('state')['version']),422)
        assert anon.send('report',dict(token=report_token))==report
        user.update('remove',**target)
        anon.send('report',dict(token=report_token),404)
        assert user.send('state')['saved'][manual_id]==dict(who='',cost=401,currency='BYN')
        user.update('remove',kind='parcel',id=manual_id,count=1,receiptId=0,confirm=True)
        assert manual_id not in user.send('state')['manual']
        assert password.encode() not in db.read_bytes() and secret.encode() not in db.read_bytes()
        with sqlite3.connect(db) as cx:
            assert cx.execute('SELECT count(*) FROM accounts WHERE super=1').fetchone()==(1,)
            try:cx.execute("UPDATE accounts SET super=1 WHERE login='user'")
            except sqlite3.IntegrityError:pass
            else:raise AssertionError('duplicate super')
        cx.close()
        # A saved personal connection still wins when global access is restored.
        later.send('ai/save',dict(cfg,prompt='Personal prompt'))
        admin.send('ai/grant',dict(grantAll=True))
        proc.terminate();proc.wait()
        proc=start()
        assert admin.send('ai/settings',{})['grantAll'] and later.send('ai/settings',{})['granted']
        personal=later.send('ai/settings',{})
        assert not personal['shared'] and personal['hasKey'] and personal['aiBatchSize']==128
        assert later.translate(first)['title']=='Лампа'
        assert calls[-1][1]['model']==cfg['model'] and calls[-1][1]['messages'][0]['content']=='Personal prompt'
        admin.send('ai/grant',dict(grantAll=False))
        assert not later.send('ai/settings',{})['granted']
        assert anon.send('report',dict(token=second))==data
        assert 'type' not in user.send('state')['pdd'][first]
        admin.send('logout',{});admin.send('state',status=401)
        admin.send('login',dict(login=info['login'],password=password));admin.send('state')
        assert admin.translate(first)['title']=='Лампа'
        assert admin.send('ai/settings',{})['reasoning']=='off'
        assert calls[-1][1]['chat_template_kwargs']=={'enable_thinking':False}
        assert admin.send('ai/save',dict(qwen,reasoning=''))['reasoning']==''
        assert admin.translate(first)['title']=='Лампа'
        assert set(calls[-1][1])=={'model','messages'}
        # Migrate legacy orders with only a hand-edited title or an accepted translation.
        admin.update('translation',id=first,title='灯',variant='白')
        admin.update('orders',rows=[dict(manual,who='Legacy')])
        # Simulate the old settings table on a disposable DB with an encrypted token.
        proc.terminate();proc.wait()
        with sqlite3.connect(db) as cx:
            assert 'product_type' not in {r[1] for r in cx.execute('PRAGMA table_info(pdd_details)')}
            assert 'type_ru' not in {r[1] for r in cx.execute('PRAGMA table_info(order_localization)')}
            cx.execute("ALTER TABLE pdd_details ADD COLUMN product_type TEXT NOT NULL DEFAULT ''")
            cx.execute("UPDATE pdd_details SET product_type='Свет' WHERE order_id=?",(first,))
            cx.execute("PRAGMA user_version=11")
            cx.execute('ALTER TABLE ai_settings DROP COLUMN reasoning')
            cx.executescript('DROP TRIGGER localize_new_order; DROP TRIGGER localize_imported_text; DROP TABLE order_localization;')
        cx.close()
        proc=start()
        assert marks(admin,first)==(True,True)
        assert marks(admin,manual['id'])==(True,False)
        assert marks(user,manual['id'])==(True,True)
        admin.update('orders',rows=[dict(row,action='force',original='新',sku='红')])
        assert admin.send('state')['orders'][0][2:4]==['灯','白']
        migrated=admin.send('ai/settings',{})
        assert migrated['reasoning']=='' and migrated['hasKey'] and migrated['model']==qwen['model']
        assert admin.translate(first)['title']=='Лампа' and calls[-1][0]=='Bearer '+secret
        # Upgrade the previous schema without erasing any existing translation.
        proc.terminate();proc.wait()
        with sqlite3.connect(db) as cx:
            cx.executescript('''DROP TRIGGER localize_new_order;
               ALTER TABLE order_localization ADD COLUMN type_ru INTEGER NOT NULL DEFAULT 0 CHECK(type_ru IN(0,1));
               CREATE TRIGGER localize_new_order AFTER INSERT ON orders BEGIN
                 INSERT INTO order_localization(order_id,title_ru,variant_ru,type_ru) VALUES(new.id,0,0,0);
               END;''')
        cx.close()
        proc=start()
        assert marks(admin,first)==(True,True)
        assert 'type' not in admin.send('state')['pdd'][first]
        fresh=dict(manual,id='260101-12345678901240')
        admin.update('orders',rows=[fresh])
        assert marks(admin,fresh['id'])==(True,False)
        with sqlite3.connect(db) as cx:
            assert 'type_ru' not in {r[1] for r in cx.execute('PRAGMA table_info(order_localization)')}
            assert cx.execute("SELECT product_type FROM pdd_details WHERE order_id=?",(first,)).fetchone()==('Свет',)
        cx.close()
        assert admin.send('ai/save',dict(cfg,clear=True,key=''))['hasKey']==False
        admin.send('ai/models',dict(endpoint=url),403)
        proc.terminate();proc.wait()
        url=f'http://127.0.0.1:{model.server_port}'+cf_url_path+'/v1/chat/completions'
        proc=start()
        assert admin.job('ai/models',dict(endpoint=url,key=secret))['models']==[qwen_id,'@cf/mock/text']
        assert lookups[-2][0].endswith('page=1') and lookups[-1][0].endswith('page=2')
        print('PASS: setup race, login, isolation, sharing, link rotation, aliases, PDD refresh, encrypted AI, Cloudflare account validation, model search, Qwen modes, preview before import, protected translations, permissions, migration and restart.')
    finally:
        proc.terminate();proc.wait();model.shutdown()
