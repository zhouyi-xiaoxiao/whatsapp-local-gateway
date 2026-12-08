import test from 'node:test';
import assert from 'node:assert/strict';
import {WhatsAppGateway} from '../src/whatsapp.mjs';
const SELF='441111111111@s.whatsapp.net',PN='442222222222@s.whatsapp.net',LID='999999999999@lid',G='120363000000001@g.us';
function fixture(groups,mapping={}){
 const logger={child(){return this;},info(){},warn(){},error(){}};
 const wa=new WhatsAppGateway({config:{},db:{},logger});wa.state.connection='connected';let list=0,metadata=0;
 wa.socket={user:{id:SELF.replace('@',':1@')},signalRepository:{lidMapping:mapping},groupFetchAllParticipating:async()=>{list++;return groups;},groupMetadata:async()=>{metadata++;throw new Error('Per-group calls forbidden');}};
 return {wa,calls:()=>({list,metadata})};
}
const members=[{id:SELF,admin:'admin'},{id:LID,phoneNumber:PN,admin:null}];
test('member lookup matches one exact alias from one snapshot, no per-group sweep',async()=>{
 const f=fixture({[G]:{id:G,subject:'Fixture',participants:members}});
 const r=await f.wa.readMemberGroups(PN);assert.equal(r.count,1);assert.equal(r.data[0].id,G);assert.equal(r.data[0].selfIsAdmin,true);assert.equal(r.complete,true);assert.deepEqual(f.calls(),{list:1,metadata:0});
});
test('member lookup rejects names, arrays, groups and device IDs without a query',async()=>{
 const f=fixture({});for(const v of ['Willa',G,PN.replace('@',':2@'),[PN],null])await assert.rejects(f.wa.readMemberGroups(v));assert.equal(f.calls().list,0);
});
test('unmapped LID-only identities make absence explicitly incomplete',async()=>{
 const f=fixture({[G]:{id:G,participants:[{id:SELF,admin:'admin'},{id:LID}]}});const r=await f.wa.readMemberGroups(PN);
 assert.equal(r.count,0);assert.equal(r.complete,false);assert.deepEqual(r.unresolvedIdentityGroups,[G]);
});
test('verified reverse local alias mapping resolves LID-only target without registration requests',async()=>{
 const f=fixture({[G]:{id:G,participants:[{id:SELF},{id:LID}]}},{getLIDForPN:async()=>LID,getPNForLID:async()=>PN});
 const r=await f.wa.readMemberGroups(PN);assert.equal(r.count,1);assert.equal(r.complete,true);assert.equal(f.calls().list,1);
});
test('conflicting alias maps refuse before upstream fetch',async()=>{
 const f=fixture({},{getLIDForPN:async()=>LID,getPNForLID:async()=>'443333333333@s.whatsapp.net'});
 await assert.rejects(f.wa.readMemberGroups(PN),/Conflicting/);assert.equal(f.calls().list,0);
});
test('duplicate and contradictory members are not guessed into a match',async()=>{
 const f=fixture({[G]:{id:G,participants:[{id:LID,phoneNumber:PN},{id:PN}]}});const r=await f.wa.readMemberGroups(PN);
 assert.equal(r.count,0);assert.equal(r.complete,false);assert.deepEqual(r.ambiguousIdentityGroups,[G]);
});
test('failed metadata snapshots propagate once; no hidden retries',async()=>{
 const f=fixture({});let n=0;f.wa.socket.groupFetchAllParticipating=async()=>{n++;throw new Error('rate limit');};
 await assert.rejects(f.wa.readMemberGroups(PN),/rate limit/);assert.equal(n,1);
});

test('empty and known truncated snapshots never claim complete absence',async()=>{
 for(const group of [{id:G,participants:[]},{id:G,size:2,participants:[{id:SELF}]}]){
  const f=fixture({[G]:group});const r=await f.wa.readMemberGroups(PN);
  assert.equal(r.count,0);assert.equal(r.complete,false);assert.deepEqual(r.unresolvedIdentityGroups,[G]);assert.deepEqual(f.calls(),{list:1,metadata:0});
 }
});
test('a positive match in a truncated snapshot is retained without claiming complete coverage',async()=>{
 const f=fixture({[G]:{id:G,size:3,participants:members}});const r=await f.wa.readMemberGroups(PN);
 assert.equal(r.count,1);assert.equal(r.data[0].participant.phoneNumber,PN);assert.equal(r.complete,false);assert.deepEqual(r.unresolvedIdentityGroups,[G]);assert.deepEqual(f.calls(),{list:1,metadata:0});
});
