import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {GatewayDatabase} from '../src/db.mjs';
import {GatewayHttpServer} from '../src/http.mjs';
async function fixture(t, send) {
 const temp=fs.mkdtempSync(path.join(os.tmpdir(),'wa-contract-')); const dbFile=path.join(temp,'fixture.sqlite');
 const db=new GatewayDatabase(dbFile); const wa=new EventEmitter(); let calls=0;
 wa.publicStatus=()=>({connection:'offline_fixture'});wa.ensureConnected=()=>{};
 const action=async()=>{calls++;return send?send():{messageId:'FAKE',chatId:'441111111111@s.whatsapp.net'};};
 for(const name of ['sendText','sendMedia','sendReaction','markRead','editText','revokeMessage'])wa[name]=action;
 const config={host:'127.0.0.1',port:0,apiKeyHash:crypto.createHash('sha256').update('test-key').digest('hex'),sendRateLimitPerMinute:50};
 const logger={child(){return this;},info(){},warn(){}};
 const server=new GatewayHttpServer({config,db,whatsapp:wa,logger}); await server.start();config.port=server.server.address().port;
 t.after(async()=>{await server.stop();db.close();});
 const req=async(route,method='GET',body=undefined,key=undefined,auth='test-key')=>{
 const headers={'x-api-key':auth,'content-type':'application/json'};if(key!==undefined)headers['idempotency-key']=key;
 const r=await fetch(`http://127.0.0.1:${config.port}${route}`,{method,headers,body:body===undefined?undefined:JSON.stringify(body)});
 return {status:r.status,body:await r.json()};};
 return {db,dbFile,wa,req,calls:()=>calls};
}
const msg={to:'441111111111@s.whatsapp.net',text:'synthetic offline fixture'};
test('all message writes reject missing and malformed idempotency keys before action',async t=>{
 const f=await fixture(t);for(const name of ['text','media','reaction','read','edit','revoke']){
 for(const key of [undefined,'','short','bad key has spaces','/invalid-key'])assert.equal((await f.req('/v1/messages/'+name,'POST',msg,key)).status,400);
 }assert.equal(f.calls(),0);
});
test('authenticated capability inventory and unknown operation readback stay read-only',async t=>{
 const f=await fixture(t);assert.equal((await f.req('/v1/capabilities','GET',undefined,undefined,'wrong')).status,401);
 const caps=await f.req('/v1/capabilities');assert.equal(caps.status,200);assert.equal(caps.body.safeguards.messageIdempotencyRequired,true);
 assert.equal((await f.req('/v1/operations/not-found-key')).status,404);assert.equal(f.calls(),0);
});
test('durable completed replay and conflict never send twice, operation contains no request body',async t=>{
 const f=await fixture(t);const key='offline-send-key';
 assert.equal((await f.req('/v1/messages/text','POST',msg,key)).status,200);
 const reopened=new GatewayDatabase(f.dbFile);assert.equal(reopened.getOutboundOperation(key).status,'completed');reopened.close();
 f.wa.ensureConnected=()=>{throw new Error('offline');};
 const repeat=await f.req('/v1/messages/text','POST',msg,key);assert.equal(repeat.body.idempotentReplay,true);
 assert.equal((await f.req('/v1/messages/text','POST',{...msg,text:'changed'},key)).status,409);
 const op=await f.req('/v1/operations/'+key);assert.equal(op.body.status,'completed');assert.equal(op.body.result.messageId,'FAKE');assert.equal(JSON.stringify(op.body).includes(msg.text),false);assert.equal(f.calls(),1);
});
test('uncertain operation survives reopen and blocks automatic replay',async t=>{
 const f=await fixture(t,()=>{throw new Error('fixture timeout');});
 assert.equal((await f.req('/v1/messages/text','POST',msg,'uncertain-key')).status,400);
 const other=new GatewayDatabase(f.dbFile);assert.equal(other.getOutboundOperation('uncertain-key').status,'uncertain');other.close();
 assert.equal((await f.req('/v1/messages/text','POST',msg,'uncertain-key')).status,409);assert.equal(f.calls(),1);
});
test('concurrent identical key invokes action at most once',async t=>{
 let release,started;const ready=new Promise(r=>started=r);const f=await fixture(t,()=>{started();return new Promise(r=>release=r);});
 const pending=f.req('/v1/messages/text','POST',msg,'concurrent-key');await ready;
 assert.equal((await f.req('/v1/messages/text','POST',msg,'concurrent-key')).status,409);
 release({messageId:'FAKE'});assert.equal((await pending).status,200);assert.equal(f.calls(),1);
});
test('persistence failure after upstream return stays pending and blocks retry',async t=>{
 const f=await fixture(t);f.db.completeOutboundRequest=()=>{throw new Error('fixture disk failure');};
 assert.equal((await f.req('/v1/messages/text','POST',msg,'disk-failure-key')).status,400);
 assert.equal((await f.req('/v1/messages/text','POST',msg,'disk-failure-key')).status,409);assert.equal(f.calls(),1);
});
test('event lookup requires exact identity and strips protocol/media secrets',async t=>{
 const f=await fixture(t);f.db.addEvent('message.receipt','fixture@g.us','EXACT',{readTimestamp:123,mediaKey:'DO-NOT-EXPOSE',message:{text:'private'}});
 assert.equal((await f.req('/v1/message-events')).status,400);
 const out=await f.req('/v1/message-events?chatId=fixture%40g.us&messageId=EXACT');assert.equal(out.body.count,1);
 assert.deepEqual(out.body.data[0].details,{readTimestamp:123});assert.equal(JSON.stringify(out).includes('DO-NOT-EXPOSE'),false);
 assert.equal((await f.req('/v1/message-events?chatId=other%40g.us&messageId=EXACT')).body.count,0);
});
test('new action dispatch preserves accepted versus confirmed semantics',async t=>{
 const f=await fixture(t,()=>({messageId:'ORIGINAL',accepted:true,remoteVerified:false,state:'accepted_not_confirmed'}));
 for(const route of ['edit','revoke']){const r=await f.req('/v1/messages/'+route,'POST',{chatId:'fixture@g.us',messageId:'ORIGINAL',confirm:true,expectedSelfJid:'441111111111@s.whatsapp.net',text:'edited'},'fixture-'+route+'-key');
 assert.equal(r.status,200);assert.equal(r.body.remoteVerified,false);assert.equal(r.body.state,'accepted_not_confirmed');}
});
