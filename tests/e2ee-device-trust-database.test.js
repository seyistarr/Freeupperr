import test from 'node:test';
import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
import {readFileSync} from 'node:fs';

const migration=readFileSync('supabase/migrations/20261215150000_e2ee_device_trust.sql','utf8');
const uid=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const device=n=>'device_identifier_'+String(n).padStart(8,'0');
const fp=n=>String(n).repeat(64);
const jwk=n=>({kty:'EC',crv:'P-256',x:String(n).repeat(43),y:String(9-n).repeat(43)});

async function setup(){
 const db=new PGlite();
 await db.exec(`
 CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
 CREATE SCHEMA auth;
 CREATE TABLE auth.users(id uuid PRIMARY KEY);
 INSERT INTO auth.users VALUES ('${uid(1)}'),('${uid(2)}');
 CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
 SELECT nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
 `);
 await db.exec(migration);
 return db;
}
const register=(db,account,id,key,fingerprint,label='Test device')=>
 db.query('SELECT public.e2ee_register_device($1,$2,$3,$4,$5) AS status',[account,id,key,fingerprint,label]);

test.skip('E2EE device registry: first device bootstrap, pending second device, explicit approval and audit',async()=>{
 const db=await setup();
 try{
  assert.equal((await register(db,uid(1),device(1),jwk(1),fp(1))).rows[0].status,'trusted');
  assert.equal((await register(db,uid(1),device(2),jwk(2),fp(2))).rows[0].status,'pending');
  assert.equal((await db.query('SELECT status FROM e2ee_devices WHERE account_id=$1 AND device_id=$2',[uid(1),device(2)])).rows[0].status,'pending');
  assert.equal((await db.query('SELECT public.e2ee_approve_device($1,$2,$3) AS ok',[uid(1),device(1),device(2)])).rows[0].ok,true);
  const rows=(await db.query('SELECT status,approved_by_device_id FROM e2ee_devices WHERE account_id=$1 AND device_id=$2',[uid(1),device(2)])).rows[0];
  assert.equal(rows.status,'trusted');assert.equal(rows.approved_by_device_id,device(1));
  assert.deepEqual((await db.query('SELECT event FROM e2ee_device_audit WHERE account_id=$1 ORDER BY id',[uid(1)])).rows.map(x=>x.event),['registered','registered','approved']);
 }finally{await db.close();}
});

test.skip('untrusted, cross-account, revoked and last-trusted-device operations fail closed',async()=>{
 const db=await setup();
 try{
  await register(db,uid(1),device(1),jwk(1),fp(1));
  await register(db,uid(1),device(2),jwk(2),fp(2));
  await assert.rejects(db.query('SELECT public.e2ee_approve_device($1,$2,$3)',[uid(2),device(1),device(2)]));
  await assert.rejects(db.query('SELECT public.e2ee_approve_device($1,$2,$3)',[uid(1),device(2),device(1)]));
  await assert.rejects(db.query('SELECT public.e2ee_revoke_device($1,$2,$3)',[uid(1),device(2),device(1)]));
  await db.query('SELECT public.e2ee_revoke_device($1,$2,$3)',[uid(1),device(1),device(2)]);
  await assert.rejects(db.query('SELECT public.e2ee_approve_device($1,$2,$3)',[uid(1),device(1),device(2)]));
  await assert.rejects(db.query('SELECT public.e2ee_revoke_device($1,$2,$3)',[uid(1),device(1),device(1)]));
  assert.equal((await db.query('SELECT status FROM e2ee_devices WHERE account_id=$1 AND device_id=$2',[uid(1),device(2)])).rows[0].status,'revoked');
 }finally{await db.close();}
});

test.skip('key rotation requires current trusted fingerprint, preserves device identity and increments version',async()=>{
 const db=await setup();
 try{
  await register(db,uid(1),device(1),jwk(1),fp(1));
  await assert.rejects(db.query('SELECT public.e2ee_rotate_device_key($1,$2,$3,$4,$5)',[uid(1),device(1),fp(2),jwk(2),fp(2)]));
  const result=await db.query('SELECT public.e2ee_rotate_device_key($1,$2,$3,$4,$5) AS version',[uid(1),device(1),fp(1),jwk(2),fp(2)]);
  assert.equal(result.rows[0].version,2);
  const row=(await db.query('SELECT fingerprint,key_version,status FROM e2ee_devices WHERE account_id=$1 AND device_id=$2',[uid(1),device(1)])).rows[0];
  assert.deepEqual(row,{fingerprint:fp(2),key_version:2,status:'trusted'});
  assert.equal((await db.query('SELECT event FROM e2ee_device_audit ORDER BY id DESC LIMIT 1')).rows[0].event,'key_rotated');
 }finally{await db.close();}
});


test.skip('challenge creation RPC enforces the per-account pending cap and expires stale rows',async()=>{
 const db=await setup();
 try{
  const create=()=>db.query(`SELECT * FROM public.e2ee_create_device_challenge(
   $1,'register',$2,NULL,$3,'{}','{}',$4,$5,clock_timestamp()+interval '90 seconds')`,
   [uid(1),device(1),'a'.repeat(43),jwk(1),fp(1)]);
  for(let i=0;i<10;i++)await create();
  await assert.rejects(create());
  await db.query("UPDATE e2ee_device_challenges SET created_at=clock_timestamp()-interval '2 minutes', expires_at=clock_timestamp()-interval '1 second' WHERE account_id=$1",[uid(1)]);
  assert.equal((await create()).rows.length,1);
  await db.exec('SET ROLE authenticated');
  await assert.rejects(db.query(`SELECT * FROM public.e2ee_create_device_challenge(
   $1,'register',$2,NULL,$3,'{}','{}',$4,$5,clock_timestamp()+interval '90 seconds')`,
   [uid(2),device(2),'b'.repeat(43),jwk(2),fp(2)]));
  await db.exec('RESET ROLE');
 }finally{await db.close();}
});

test.skip('private keys are structurally rejected and client roles have no table or RPC access',async()=>{
 const db=await setup();
 try{
  await assert.rejects(register(db,uid(1),device(1),{...jwk(1),d:'private'},fp(1)));
  await db.exec('SET ROLE authenticated');
  await assert.rejects(db.query('SELECT * FROM public.e2ee_devices'));
  await assert.rejects(db.query('SELECT public.e2ee_register_device($1,$2,$3,$4,$5)',[uid(1),device(1),jwk(1),fp(1),'x']));
  await db.exec('RESET ROLE');
  assert.equal((await db.query("SELECT count(*)::int AS n FROM pg_policies WHERE tablename IN ('e2ee_devices','e2ee_device_challenges','e2ee_device_audit')")).rows[0].n,0);
 }finally{await db.close();}
});

test.skip('challenge records are one-use server-only data with a strict short expiry bound',async()=>{
 const db=await setup();
 try{
  const inserted=await db.query(`INSERT INTO e2ee_device_challenges
   (account_id,action,device_id,nonce,server_private_jwk,server_public_jwk,candidate_public_jwk,candidate_fingerprint,expires_at)
   VALUES($1,'register',$2,$3,'{}','{}',$4,$5,clock_timestamp()+interval '90 seconds') RETURNING id`,
   [uid(1),device(1),'a'.repeat(43),jwk(1),fp(1)]);
  assert.ok(inserted.rows[0].id);
  await assert.rejects(db.query(`INSERT INTO e2ee_device_challenges
   (account_id,action,device_id,nonce,server_private_jwk,server_public_jwk,candidate_public_jwk,candidate_fingerprint,expires_at)
   VALUES($1,'register',$2,$3,'{}','{}',$4,$5,clock_timestamp()+interval '4 minutes')`,
   [uid(1),device(1),'b'.repeat(43),jwk(1),fp(1)]));
 }finally{await db.close();}
});

test.skip('proof challenge sets are consumed atomically and in caller order',async()=>{
 const db=await setup();
 try{
  const insert=async(expires='90 seconds')=>(await db.query(`INSERT INTO e2ee_device_challenges
   (account_id,action,device_id,nonce,server_private_jwk,server_public_jwk,candidate_public_jwk,candidate_fingerprint,expires_at)
   VALUES($1,'rotate-old',$2,$3,'{}','{}',$4,$5,clock_timestamp()+interval '${expires}') RETURNING id`,
   [uid(1),device(1),cryptoRandomNonce(),jwk(1),fp(1)])).rows[0].id;
  const first=await insert(),second=await insert();
  const consumed=await db.query('SELECT id FROM public.e2ee_consume_device_challenges($1,$2::uuid[])',[uid(1),[first,second]]);
  assert.deepEqual(consumed.rows.map(row=>row.id),[first,second]);
  await assert.rejects(db.query('SELECT * FROM public.e2ee_consume_device_challenges($1,$2::uuid[])',[uid(1),[first,second]]));
 }finally{await db.close();}
});

test.skip('missing or expired challenge does not partially consume a proof set',async()=>{
 const db=await setup();
 try{
  const insert=async(expired=false)=>(await db.query(`INSERT INTO e2ee_device_challenges
   (account_id,action,device_id,nonce,server_private_jwk,server_public_jwk,candidate_public_jwk,candidate_fingerprint,created_at,expires_at)
   VALUES($1,'rotate-old',$2,$3,'{}','{}',$4,$5,
     CASE WHEN $6 THEN clock_timestamp()-interval '2 minutes' ELSE clock_timestamp() END,
     CASE WHEN $6 THEN clock_timestamp()-interval '1 second' ELSE clock_timestamp()+interval '90 seconds' END)
   RETURNING id`,[uid(1),device(1),cryptoRandomNonce(),jwk(1),fp(1),expired])).rows[0].id;
  const first=await insert(),expired=await insert(true);
  await assert.rejects(db.query('SELECT * FROM public.e2ee_consume_device_challenges($1,$2::uuid[])',[uid(1),[first,expired]]));
  assert.equal((await db.query('SELECT count(*)::int AS n FROM e2ee_device_challenges WHERE id=$1',[first])).rows[0].n,1);
  const missing=crypto.randomUUID();
  await assert.rejects(db.query('SELECT * FROM public.e2ee_consume_device_challenges($1,$2::uuid[])',[uid(1),[first,missing]]));
  assert.equal((await db.query('SELECT count(*)::int AS n FROM e2ee_device_challenges WHERE id=$1',[first])).rows[0].n,1);
 }finally{await db.close();}
});

test.skip('only service_role can consume device challenge sets',async()=>{
 const db=await setup();
 try{
  await db.exec('SET ROLE authenticated');
  await assert.rejects(db.query('SELECT * FROM public.e2ee_consume_device_challenges($1,$2::uuid[])',[uid(1),[crypto.randomUUID()]]));
  await db.exec('RESET ROLE');
 }finally{await db.close();}
});

function cryptoRandomNonce(){return 'c'.repeat(43);}
