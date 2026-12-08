import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import crypto from 'node:crypto';
import {GatewayHttpServer} from '../src/http.mjs';
import {GatewayDatabase} from '../src/db.mjs';
const SELF='441111111111@s.whatsapp.net',PN='442222222222@s.whatsapp.net',G='120363000000001@g.us';
async function fixture(t){
 const db=new GatewayDatabase(':memory:');const wa=new EventEmitter();wa.ensureConnected=()=>{};wa.publicStatus=()=>({connection:'fixture'});
 let metadataCalls=0,mutations=0;const meta={id:G,subject:'Fixture',desc:'before',owner:SELF,participants:[{id:SELF,admin:'superadmin'},{id:PN,admin:null}]};
 wa.socket={user:{id:SELF.replace('@',':1@')},groupMetadata:async()=>{metadataCalls++;return structuredClone(meta);},
 groupParticipantsUpdate:async(g,ids,action)=>{mutations++;if(action==='remove')meta.participants=meta.participants.filter(p=>!ids.includes(p.id));return ids.map(jid=>({jid,status:'200'}));},
 groupUpdateSubject:async(g,value)=>{mutations++;meta.subject=value;},groupUpdateDescription:async(g,value)=>{mutations++;meta.desc=value;}};
 wa.readGroupMetadata=async()=>structuredClone(meta);wa.readMemberGroups=async participantJid=>({data:[],count:0,participantJid,complete:false});
 const config={host:'127.0.0.1',port:0,apiKeyHash:crypto.createHash('sha256').update('offline-key').digest('hex'),sendRateLimitPerMinute:50};
 const logger={child(){return this;},info(){},warn(){}};const server=new GatewayHttpServer({config,db,whatsapp:wa,logger});await server.start();config.port=server.server.address().port;
 t.after(async()=>{await server.stop();db.close();});
 const req=async(route,body,headers={})=>{const r=await fetch(`http://127.0.0.1:${config.port}${route}`,{method:body===undefined?'GET':'POST',headers:{'x-api-key':'offline-key','content-type':'application/json','idempotency-key':'http-group-fixture',...headers},body:body===undefined?undefined:JSON.stringify(body)});return{status:r.status,body:await r.json()};};
 return{req,db,meta,calls:()=>({metadataCalls,mutations})};
}
const member={groupId:G,expectedSubject:'Fixture',expectedSelfJid:SELF,participantJid:PN,action:'remove',confirm:true};
test('group HTTP preview and execute routes dispatch with exact same fixture and replay',async t=>{
 const f=await fixture(t);assert.equal((await f.req('/v1/groups/participants/preview',member)).status,200);assert.equal(f.calls().mutations,0);
 const r=await f.req('/v1/groups/participants',member);assert.equal(r.status,200);assert.equal(r.body.state,'verified');
 assert.equal((await f.req('/v1/groups/participants',member)).body.idempotentReplay,true);assert.equal(f.calls().mutations,1);
});
test('group HTTP auth, missing confirmation and key are rejected before metadata',async t=>{
 const f=await fixture(t);
 assert.equal((await f.req('/v1/groups/participants',member,{'x-api-key':'bad'})).status,401);
 assert.equal((await f.req('/v1/groups/participants',{...member,confirm:false})).status,400);
 assert.equal((await f.req('/v1/groups/participants',member,{'idempotency-key':''})).status,400);
 assert.equal((await f.req('/v1/groups/profile',{groupId:G,expectedSubject:'Fixture',expectedSelfJid:SELF,field:'description',value:'new',confirm:false})).status,400);
 assert.deepEqual(f.calls(),{metadataCalls:0,mutations:0});
});
test('profile preview and execution require fresh readback without participant mutation',async t=>{
 const f=await fixture(t);const body={groupId:G,expectedSubject:'Fixture',expectedSelfJid:SELF,field:'description',value:'after',confirm:true};
 assert.equal((await f.req('/v1/groups/profile/preview',body)).status,200);assert.equal(f.calls().mutations,0);
 const r=await f.req('/v1/groups/profile',body);assert.equal(r.status,200);assert.equal(r.body.state,'verified');assert.equal(f.meta.desc,'after');assert.equal(f.meta.participants.length,2);
});
test('member lookup route is not swallowed by dynamic groupId route',async t=>{
 const f=await fixture(t);const r=await f.req('/v1/groups/member-groups?'+new URLSearchParams({participantJid:PN}));assert.equal(r.status,200);assert.equal(r.body.participantJid,PN);assert.equal(r.body.complete,false);assert.equal(f.calls().metadataCalls,0);
});
test('OpenAPI declares all group routes and execute confirmation/key schema',async t=>{
 const f=await fixture(t);const {body:s}=await f.req('/openapi.json');for(const kind of ['participants','profile']){
 assert.ok(s.paths[`/v1/groups/${kind}/preview`]);const post=s.paths[`/v1/groups/${kind}`].post;
 assert.equal(post.parameters[0].required,true);assert.equal(post.requestBody.content['application/json'].schema.properties.confirm.const,true);
 }assert.ok(s.paths['/v1/groups/member-groups']);
});
