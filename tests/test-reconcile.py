"""Run the exact SQL programs embedded in the C server, using synthetic data."""
from pathlib import Path
import sqlite3,json

root=Path(__file__).resolve().parents[1]
def script(name):return (root/'src'/name).read_text()
def debit(amount=1720,byn=712,day='2026-03-31',**kw):
    return dict(dict(cny=-amount,byn=-byn,date=day,posted='2026-04-02',fee=0,pdd=True,retail=True),**kw)
def order(amount=1720,ts='2026-03-31 13:15:12',tracking='T1',cost=None):
    return ts,amount,tracking,cost,'BYN' if cost else None
def check(orders,rows,expected):
    db=sqlite3.connect(':memory:')
    db.executescript((root/'schema.sql').read_text())
    db.executescript(''.join(script(name+'.sql')+'\n' for name in ('recipients','bank','arrivals','workspace')))
    db.executemany("""INSERT INTO orders(id,ordered_at,cny,tracking,cost,currency,title,variant,original,sku,qty,carrier,image_path)
                       VALUES(?,?,?,?,?,?,'a','','a','',1,'','demo.jpg')""",[(str(i),*o) for i,o in enumerate(orders)])
    for batch in (rows,rows,rows[:1]):
        db.execute(script('import-bank.sql'),[json.dumps(batch)])
        db.executescript(script('reconcile.sql'))
        links=db.execute('SELECT order_id,kind,share FROM bank_links ORDER BY order_id').fetchall()
        assert links==expected,(links,expected)
        assert db.execute('SELECT count(*) FROM bank_operations').fetchone()[0]==len(rows)
        assert not db.execute('SELECT payment FROM bank_links JOIN bank_operations ON payment=id GROUP BY payment HAVING sum(share)<>-byn').fetchall()
        for i,o in enumerate(orders):
            expected_cost=next((share for oid,kind,share in expected if oid==str(i)),o[3])
            assert db.execute('SELECT cost FROM orders WHERE id=?',(str(i),)).fetchone()[0]==expected_cost
    db.close()

exact=[('0','exact',712)]
check([order()],[debit()],exact)
check([order()],[debit(),debit(-1720,-712)],exact)
for bad in [debit(1719),debit(-1720,-712),debit(pdd=False),debit(fee=1),debit(retail=False),
            debit(day='2026-03-30'),debit(day='2026-04-02')]:
    check([order()],[bad],[])
check([order(cost=312)],[debit()],[])
check([order(None)],[debit()],[])
check([order(),order()],[debit()],[])
check([order()],[debit(),debit()],[])
check([order(),order()],[debit(),debit(byn=700)],[])
check([order(),order()],[debit(),debit()],[('0','repeat',712),('1','repeat',712)])
check([order(ts='2026-04-01 04:59:59')],[debit()],[('0','previous',712)])
check([order(ts='2026-04-01 05:00:00')],[debit()],[])
check([order(ts='2026-04-01 03:00:00'),order(ts='2026-04-01 02:00:00')],[debit()],[])
check([order(),order(ts='2026-04-01 01:00:00')],[debit()],exact)
check([order(1000),order(1000)],[debit(2000,901)],[('0','split',451),('1','split',450)])
check([order(300),order(600)],[debit(900,400)],[('0','split',133),('1','split',267)])
split=[('0','split',133),('1','split',267)]
multi=[order(300),order(600,tracking='T2')]
check(multi,[debit(900,400)],split)
check([order(300,tracking=''),order(600,tracking='')],[debit(900,400)],split)
check([order(300,tracking=''),order(600)],[debit(900,400)],split)
check(multi,[debit(927,400)],split)
check([order(550),order(550,tracking='B')],[debit(1134,500)],[('0','split',250),('1','split',250)])
check(multi,[debit(900,400),debit(900,420)],[])
check(multi,[debit(900,400),debit(600,300)],[('1','exact',300)])
check(multi,[debit(900,400),debit(309,120)],[('0','exact',120)])
check([order(300,cost=99),order(600,tracking='T2')],[debit(900,400)],[])
check(multi+[order(100,tracking='T3')],[debit(900,400)],[])
check(multi+[order(100,tracking='T3')],[debit(1000,411)],[('0','split',123),('1','split',247),('2','split',41)])
check(multi+[order(350,ts='2026-03-31 13:15:13'),order(550,ts='2026-03-31 13:15:13',tracking='T2')],[debit(900,400)],[])
check([order(300),order(600),order(250,tracking='T2')],[debit(900,400),debit(1150,501)],[])
check([order(300,ts='2026-03-31'),order(600,ts='2026-03-31',tracking='T2')],[debit(900,400)],[])
check([order(300),order(600,ts='2026-03-31 13:15:13')],[debit(900,400)],[])
check([order(300),order(600)],[debit(900,400),debit(300,150)],[('0','exact',150)])
check([order(300),order(600),order(900,tracking='X')],[debit(900,400)],[('2','exact',400)])
check([order(300),order(600),order(400,tracking='X'),order(500,tracking='X')],[debit(900,400)],[])
# Combined checkouts can cross midnight as well. A competing transaction or
# another eligible order with the full price must block the inferred split.
early=[order(300,ts='2026-04-01 02:29:00'),order(600,ts='2026-04-01 02:29:00')]
early_multi=[early[0],order(600,ts='2026-04-01 02:29:00',tracking='T2')]
check(early_multi,[debit(900,400)],split)
check(early_multi,[debit(900,400,day='2026-04-01')],split)
check(early_multi,[debit(900,400),debit(900,411,day='2026-04-01')],[])
check(early,[debit(900,400)],[('0','split',133),('1','split',267)])
check(early,[debit(900,400,fee=15)],[])
check([order(300),order(600)],[debit(900,400,retail=False)],[])
check([order(ts='2026-04-01 01:00:00')],[debit(fee=1)],[])
check(early,[debit(900,400),debit(900,400)],[])
check(early,[debit(900,400),debit(300,150)],[('0','previous',150)])
check(early+[order(900,tracking='X')],[debit(900,400)],[('2','exact',400)])
check(early+[order(900,ts='2026-04-01 02:31:00',tracking='X')],[debit(900,400)],[('2','previous',400)])
check(early,[debit(900,400),debit(900,411,day='2026-04-01')],[('0','split',137),('1','split',274)])
check([order(ts='2027-01-01 00:01:00')],[debit(day='2026-12-31')],[('0','previous',712)])
# A 3% surcharge is an exact alternative in hundredths, never a tolerance.
check([order(1500)],[debit(1545)],exact)
check([order(1550)],[debit(1597)],exact)
check([order(1500,ts='2026-04-01 02:05:00')],[debit(1545)],[('0','previous',712)])
for bad in [debit(1544),debit(1546),debit(1545,fee=7),debit(1545,pdd=False),debit(1545,retail=False),
            debit(-1545,-700),debit(1545,day='2026-03-30')]:
    check([order(1500)],[bad],[])
check([order(1500,cost=450)],[debit(1545)],[])
check([order(1500)],[debit(1545),debit(1500,680)],[('0','exact',680)])
check([order(1500),order(1545)],[debit(1545)],[('1','exact',712)])
check([order(1500),order(1545,cost=712)],[debit(1545)],[])
check([order(1500),order(1500)],[debit(1545)],[])
check([order(1500)],[debit(1545),debit(1545)],[])
check([order(1500,ts='2026-04-01 02:05:00')],[debit(1545),debit(1545,day='2026-04-01')],[])
check([order(300),order(600)],[debit(927,400)],[('0','split',133),('1','split',267)])
check(early,[debit(927,400)],[('0','split',133),('1','split',267)])
check([order(550),order(550)],[debit(1134,500)],[('0','split',250),('1','split',250)])
check([order(550),order(550)],[debit(1133,500)],[('0','split',250),('1','split',250)])
check([order(550),order(550)],[debit(1133,500),debit(1134,500)],[])
check([order(300),order(600),order(900,tracking='X')],[debit(927,400)],[])
check([order(300),order(600)],[debit(927,400),debit(300,150)],[('0','exact',150)])
check([order(300),order(600),order(927,tracking='X')],[debit(927,400)],[('2','exact',400)])
# Later imports can extend an already matched set of identical charges.
db=sqlite3.connect(':memory:')
db.executescript((root/'schema.sql').read_text())
db.executescript(''.join(script(name+'.sql')+'\n' for name in ('recipients','bank','arrivals','workspace')))
for i in range(1,4):
    db.execute("""INSERT INTO orders(id,ordered_at,cny,tracking,title,variant,original,sku,qty,carrier,image_path)
                  VALUES(?, '2026-03-31 13:15:12',1720,?,'a','','a','',1,'','demo.jpg')""",(str(i),str(i)))
    db.execute(script('import-bank.sql'),[json.dumps([debit()]*i)])
    db.executescript(script('reconcile.sql'))
    assert db.execute('SELECT count(DISTINCT payment),sum(share) FROM bank_links').fetchone()==(i,712*i)
db.close()
def refund_case(rows,expected,charge=None):
    with sqlite3.connect(':memory:') as db:
        db.executescript((root/'schema.sql').read_text())
        db.executescript(''.join(script(name+'.sql')+'\n' for name in ('recipients','bank','arrivals','workspace')))
        db.execute("""INSERT INTO orders(id,ordered_at,cny,tracking,title,variant,original,sku,qty,carrier,image_path)
                      VALUES('1','2026-03-31 13:15:12',1720,'','a','','a','',1,'','demo.jpg')""")
        db.execute("INSERT INTO pdd_refunds VALUES('1')")
        db.execute(script('import-bank.sql'),[json.dumps([charge or debit(),*rows])])
        db.executescript(script('reconcile.sql'))
        assert db.execute('SELECT payment,credit FROM bank_refunds').fetchall()==expected
    db.close()
credit=debit(-1720,-697,day='2026-04-04',retail=False)
refund_case([credit],[(1,2)])
refund_case([dict(credit,cny=1772)],[(1,2)],debit(1772))
refund_case([credit],[],debit(1772))
refund_case([credit,debit(day='2026-04-08')],[(1,2)])
for rows in [[],[credit,credit],[dict(credit,fee=1)],[dict(credit,pdd=False)],[dict(credit,cny=400)],
             [dict(credit,date='2026-03-30')],[credit,debit(day='2026-04-03')]]:
    refund_case(rows,[])
print('PASS: CNY matching, replays, ambiguity, manual edits, credits, UTC+8 to UTC+3 and split-payment rounding.')
