import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {history} from '../src/services/club-redemptions.ts';

// Pre-existing, fictitious receipts. Supply only SELECT over in-memory rows to the real
// history reader. No migration, D1 file, account, redemption or review API is used.
const fixtures = (onlyPending?:number) => `
WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<28),
salesmen(id,code) AS (VALUES ('first','DEMO1'),('second','DEMO2')),
club_redemptions AS (
  SELECT printf('demo-%03d',n) id, printf('INV-%04d',n) sale_reference,
    'EXAMPLE' member_code, CASE WHEN n=28 THEN 'second' ELSE 'first' END salesman_id,
    1 purchase_quantity, 5100 amount_cents, CASE WHEN n=27 THEN 50 ELSE 200 END discount_cents,
    0 stacked, 1800000000 created_at,
    ${onlyPending ? "'PENDING'" : "CASE WHEN n=27 THEN 'MATCHED' WHEN n=28 THEN 'FLAGGED' ELSE 'PENDING' END"} review,
    CASE WHEN n>26 THEN 1 ELSE 0 END review_version, CASE WHEN n>26 THEN 1800000010 END reviewed_at
  FROM seq ${onlyPending ? 'WHERE n='+onlyPending : ''}
)
`;

function memoryReader(sql:DatabaseSync, snapshot=fixtures) {
  return {
    prepare(query:string) {
      assert.match(query,/^SELECT /);
      return {bind(...values:(string|number)[]){
        return {
          all:async()=>({results:sql.prepare(snapshot()+query).all(...values)}),
          first:async()=>sql.prepare(snapshot()+query).get(...values),
        };
      }};
    },
  } as unknown as D1Database;
}

test('one history response cannot mix equal-sized pending snapshots with different discounts',async t=>{
  const sql=new DatabaseSync(':memory:');
  t.after(()=>sql.close());
  let reads=0;
  // A concurrent review swaps which receipt is pending. Each statement sees one snapshot.
  const db=memoryReader(sql,()=>fixtures(++reads===1?1:27));
  const page=await history(db,'first',{review:'PENDING'});
  assert.equal(page.total,1);
  assert.equal(page.rows[0]?.sale_reference,'INV-0001');
  assert.equal(page.discount,page.rows[0]?.discount_cents);
  assert.equal(page.discount,200);
  assert.equal(reads,1);
  assert.equal(sql.prepare('SELECT total_changes() n').get()?.n,0);
});

test('same-member invoices reconcile by exact reference, seller, state and cents across tied timestamps',async t=>{
  const sql=new DatabaseSync(':memory:');
  t.after(()=>sql.close());
  const db=memoryReader(sql);
  const first=await history(db,'first',{review:'PENDING'});
  const last=await history(db,'first',{review:'PENDING',offset:'25'});
  assert.equal(first.total,26);
  assert.equal(first.discount,5200);
  assert.equal(last.discount,5200); // filtered total repeats on each page, never sum it twice
  assert.equal(first.rows.length,25);
  assert.equal(last.rows.length,1);
  assert.equal(new Set([...first.rows,...last.rows].map(r=>r.id)).size,26);
  assert.equal(last.rows[0]?.sale_reference,'INV-0026');
  const one=await history(db,'first',{invoice:' inv-0027 '});
  assert.equal(one.total,1);
  assert.equal(one.discount,50);
  assert.equal(one.rows[0]?.review,'MATCHED');
  assert.equal((await history(db,'first',{invoice:'INV-27'})).total,0);
  assert.equal((await history(db,'first',{invoice:'INV-0028'})).total,0);
  assert.equal((await history(db,undefined,{review:'FLAGGED'})).rows[0]?.sale_reference,'INV-0028');
  assert.equal((await history(db,undefined,{})).discount,5450);
  const beyond=await history(db,'first',{review:'PENDING',offset:'50'});
  assert.deepEqual(beyond,{rows:[],total:26,discount:5200});
  assert.deepEqual(await history(db,'first',{review:'FLAGGED'}),{rows:[],total:0,discount:0});
  assert.ok(!('total' in first.rows[0]!) && !('discount' in first.rows[0]!));
  assert.equal((await history(db,'first',{invoice:'INV-0027',review:'PENDING'})).total,0);
  assert.equal(sql.prepare('SELECT total_changes() n').get()?.n,0);
});
