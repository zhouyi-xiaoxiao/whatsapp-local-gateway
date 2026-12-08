#!/usr/bin/env node
// Read-only command-line client for the local gateway.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultHome } from '../src/config.mjs';
// The API key is only ever sent to this computer: WHATSAPP_GATEWAY_URL must be a loopback http address.
export function gatewayBaseUrl(value) {
 if(!value)return 'http://127.0.0.1:3210';
 let url=null;
 try{url=new URL(value);}catch{/* reported below */}
 if(!url||url.protocol!=='http:'||!['127.0.0.1','localhost','[::1]'].includes(url.hostname)||url.username||url.password){
  throw new Error('WHATSAPP_GATEWAY_URL must be http:// to 127.0.0.1, localhost or [::1]. No request was sent.');
 }
 return url.origin;
}
const [command='status',value,extra]=process.argv.slice(2);
const routes={status:'/v1/status',capabilities:'/v1/capabilities',groups:'/v1/groups',chats:'/v1/chats',contacts:'/v1/contacts',coverage:'/v1/coverage',standing:'/v1/account/standing'};
async function main(){
 if(command==='help'||command==='--help'){
  console.log('Read-only: status | capabilities | groups | group GROUP_JID | member-groups PARTICIPANT_JID | chats | contacts | coverage | standing | operation IDEMPOTENCY_KEY | messages JSON_QUERY | events JSON_QUERY\nWrites use the MCP server (src/mcp-server.mjs); this CLI never sends or modifies WhatsApp.');return;
 }
 if(extra)throw new Error('Unexpected argument. Use help.');
 let route=routes[command];
 if(command==='group'){
  if(!/^\d+(?:-\d+)?@g\.us$/.test(value||''))throw new Error('Exact group JID required.');
  route='/v1/groups/'+encodeURIComponent(value);
 }else if(command==='member-groups'){
  if(!/^[1-9]\d{5,19}@(s\.whatsapp\.net|lid)$/.test(value||''))throw new Error('Exact personal PN or LID JID required.');
  route='/v1/groups/member-groups?'+new URLSearchParams({participantJid:value});
 }else if(command==='operation'){
  if(!/^[A-Za-z0-9][A-Za-z0-9._:-]{7,199}$/.test(value||''))throw new Error('Exact idempotency key required.');
  route='/v1/operations/'+encodeURIComponent(value);
 }else if(command==='messages'||command==='events'){
  const q=JSON.parse(value||'{}'); if(!q||typeof q!=='object'||Array.isArray(q))throw new Error('Query must be a JSON object.');
  const allowed=command==='events'?['chatId','messageId','limit']:['chatId','messageId','q','before','after','limit'];
  if(Object.keys(q).some(k=>!allowed.includes(k)))throw new Error('Unsupported query field.');
  route=(command==='events'?'/v1/message-events':'/v1/messages')+'?'+new URLSearchParams(q);
 }else if(value)throw new Error('This command takes no arguments.');
 if(!route)throw new Error('Unknown read command; use help. No request was sent.');
 const base=gatewayBaseUrl(process.env.WHATSAPP_GATEWAY_URL);
 const home=path.resolve(defaultHome());
 const headers={accept:'application/json'};
 if(command!=='status')headers['x-api-key']=fs.readFileSync(path.join(home,'api-key.txt'),'utf8').trim();
 const res=await fetch(base+route,{headers,redirect:'error',signal:AbortSignal.timeout(30000)});
 const result=await res.json();console.log(JSON.stringify(result,null,2));if(!res.ok)process.exitCode=1;
}
function isMain(){try{return fs.realpathSync(process.argv[1])===fs.realpathSync(fileURLToPath(import.meta.url));}catch{return false;}}
if(isMain())main().catch(e=>{console.error(String(e.message).slice(0,1000));process.exitCode=1;});
