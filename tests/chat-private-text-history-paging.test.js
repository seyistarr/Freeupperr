import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchCompleteEncryptedPrivateTextHistory } from '../chat-private-text-client.js';

const userId='11111111-1111-4111-8111-111111111111';
const conversationId='22222222-2222-4222-8222-222222222222';
const row=(n, overrides={})=>({
  id:'33333333-3333-4333-8333-'+String(n).padStart(12,'0'),
  conversation_id:conversationId, sender_id:userId, encryption_version:1,
  text:null, encrypted_payload:{version:1,algorithm:'A256GCM',nonce:'n',ciphertext:'c',keyEnvelopes:[{},{}]},
  created_at:new Date(1700000000000+n).toISOString(), ...overrides
});
function client(allRows) {
  const calls=[];
  const sb={
    auth:{getSession:async()=>({data:{session:{access_token:'test-access-token-long-enough',user:{id:userId}}},error:null})},
    from(table) {
      assert.equal(table,'messages');
      const filters=[];
      const query={
        select(){return query;},
        eq(key,value){filters.push([key,value]);return query;},
        order(){return query;},
        range(from,to){calls.push({filters:[...filters],from,to});const data=allRows.slice(from,to+1);return Promise.resolve({data,error:null});}
      };
      return query;
    }
  };
  return {sb,calls};
}

test.skip('complete encrypted history fetch pages older rows and includes the final short page',async()=>{
  const rows=Array.from({length:7},(_,i)=>row(i+1));
  const {sb,calls}=client(rows);
  const result=await fetchCompleteEncryptedPrivateTextHistory({sb,userId,conversationIds:[conversationId],pageSize:3});
  assert.equal(result.length,7);
  assert.deepEqual(result.map(x=>x.id),rows.map(x=>x.id));
  assert.deepEqual(calls.map(x=>[x.from,x.to]),[[0,2],[3,5],[6,8]]);
  assert.equal(calls.every(call=>call.filters.some(([key,value])=>key==='conversation_id'&&value===conversationId)),true);
});

test.skip('history backup skips legacy plaintext rows and keeps only encrypted rows',async()=>{
  const legacy=row(20,{encryption_version:null,encrypted_payload:null,text:'legacy plaintext'});
  const media=row(23,{encryption_version:null,encrypted_payload:null,text:'caption',message_type:'image'});
  const {sb}=client([legacy,row(1),media,row(2)]);
  const result=await fetchCompleteEncryptedPrivateTextHistory({
    sb,userId,conversationIds:[conversationId],pageSize:2
  });
  assert.deepEqual(result.map(x=>x.id),[row(1).id,row(2).id]);
});

test.skip('history backup still refuses corrupt encrypted rows and empty history',async()=>{
  for(const invalid of [
    row(21,{text:'plaintext leaked alongside ciphertext'}),
    row(22,{encrypted_payload:null})
  ]) {
    const {sb}=client([row(1),invalid]);
    await assert.rejects(fetchCompleteEncryptedPrivateTextHistory({
      sb,userId,conversationIds:[conversationId],pageSize:1
    }),/not stored as encrypted-only ciphertext/);
  }
  const legacyOnly=client([row(20,{encryption_version:null,encrypted_payload:null,text:'legacy'})]);
  await assert.rejects(fetchCompleteEncryptedPrivateTextHistory({
    sb:legacyOnly.sb,userId,conversationIds:[conversationId]
  }),/No encrypted messages to back up yet/);
});

test.skip('history fetch rejects invalid conversation IDs before querying messages',async()=>{
  const {sb,calls}=client([]);
  await assert.rejects(fetchCompleteEncryptedPrivateTextHistory({
    sb,userId,conversationIds:['not-a-uuid']
  }),/Valid conversation IDs/);
  assert.equal(calls.length,0);
});
