import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { createServer, validateHomeConfiguration } from '../src/server.mjs';
import { createNotifications } from '../src/notifications.mjs';

const publicOrigin='https://observatory.example.test', homeActionOrigin='https://home.example.test';
const proxyKey='synthetic_proxy_secret_12345678901234567890', homeToken='synthetic_home_secret_123456789012345678901';
const at='2026-06-20T12:00:00.000Z';
async function fixture(t,{enabled=true}={}) {
 const root=await mkdtemp(join(tmpdir(),'home-actions-'));let time=Date.parse(at),network=0;
 const service={dashboard:()=>({repos:[],dates:[],collecting:false}),
 notificationContext:async()=>({viewer:'viewer',repositories:[{id:'1',owner:'viewer',name:'repo'}],status:'ready'}),
 activity:q=>q?.type==='commits'?{events:[],total:0,hasMore:false,status:'ready',updatedAt:at}:{events:Array.from({length:2},(_,i)=>({id:`github:${i}`,repositoryId:'1',repository:'viewer/repo',type:'issue_comment',metadata:{action:'created',number:i+1},source:'github_events',date:at,actor:{login:'other'},url:`https://github.com/viewer/repo/issues/${i+1}`})),total:2,hasMore:false},
 sync:()=>{network++;throw Error('No provider work allowed');}};
 const dbPath=join(root,'notifications.sqlite');
 const inbox=createNotifications({dbPath,service,now:()=>new Date(time)});await inbox.refresh();
 const server=createServer({service,notifications:inbox,publicDir:root,unlockKey:'synthetic-local-key',publicOrigin,proxyKey,homeToken,homeActionOrigin:enabled?homeActionOrigin:undefined,now:()=>time});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 t.after(async()=>{await new Promise(r=>server.close(r));await inbox.close();await rm(root,{recursive:true,force:true});});
 const call=(path='/api/home-preview',{method='GET',headers={},body}={})=>new Promise((resolve,reject)=>{
  const req=request({hostname:'127.0.0.1',port:server.address().port,path,method,headers:{Host:new URL(publicOrigin).host,...headers}},res=>{let text='';res.on('data',c=>text+=c);res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:text?JSON.parse(text):null,text}));});req.on('error',reject);req.end(body);
 });
 const preview=()=>call(undefined,{headers:{Authorization:`Bearer ${homeToken}`}});
 const mark=(item,overrides={})=>call('/api/home-notifications/read',{method:'POST',headers:{Origin:homeActionOrigin,'Content-Type':'application/json','Sec-Fetch-Site':'same-origin',...overrides.headers},body:JSON.stringify({id:item.id,readToken:item.readToken}),...Object.fromEntries(Object.entries(overrides).filter(([k])=>k!=='headers'))});
 return{inbox,preview,call,mark,advance:ms=>{time+=ms;},network:()=>network,dbPath,service};
}

test('Home read actions are opt-in and require a canonical HTTPS home origin plus dedicated token',()=>{
 for(const value of ['http://home.example.test','https://home.example.test/','https://x@y.test','https://home.example.test/path','null','*',''])assert.throws(()=>validateHomeConfiguration({publicOrigin,proxyKey,homeToken,homeActionOrigin:value}));
 assert.throws(()=>validateHomeConfiguration({publicOrigin,proxyKey,homeActionOrigin}));
 assert.equal(validateHomeConfiguration({publicOrigin,proxyKey,homeToken,homeActionOrigin}).origin,publicOrigin);
});

test('signed one-item read action updates durable local state only, with exact readback and idempotent replay',async t=>{
 const f=await fixture(t),before=f.inbox.list(),p=await f.preview(),item=p.body.notifications.items[0];
 assert.equal(typeof item.readToken,'string');assert.equal(item.readToken.includes(homeToken),false);
 assert.deepEqual(f.inbox.list(),before,'GET must never mark read');
 const result=await f.mark(item);assert.equal(result.status,200);assert.deepEqual(result.body,{ok:true,id:item.id,readAt:at});
 const after=await f.preview();assert.equal(after.body.notifications.unreadCount,1);assert.equal(after.body.notifications.items.find(i=>i.id===item.id).readAt,at);
 assert.equal(after.body.notifications.items.find(i=>i.id===item.id).readToken,undefined);
 f.advance(1000);assert.deepEqual((await f.mark(item)).body,result.body,'replay cannot change original read timestamp');
 assert.equal(f.network(),0);assert.equal(result.headers['set-cookie'],undefined);assert.equal(result.headers['access-control-allow-origin'],undefined);
 await f.inbox.close();const reopened=createNotifications({dbPath:f.dbPath,service:f.service,now:()=>new Date(at)});t.after(()=>reopened.close());await reopened.refresh();assert.equal(reopened.list({unread:false}).items.find(i=>i.id===item.id).readAt,at);await reopened.close();
});

test('missing, substituted, forged, expired, oversized capabilities and cross-site requests cannot mark read',async t=>{
 const f=await fixture(t),p=await f.preview(),[a,b]=p.body.notifications.items,before=f.inbox.list();
 assert.equal((await f.mark({...a,readToken:undefined})).status,400);
 for(const item of [{...b,readToken:a.readToken},{...a,readToken:'x'.repeat(10000)},{...a,readToken:a.readToken+'x'},{...a,id:'0'.repeat(64)}])assert.equal((await f.mark(item)).status,403);
 for(const headers of [{Origin:'https://evil.test'},{Origin:'null'},{Origin:''},{Host:'evil.test'},{'Sec-Fetch-Site':'cross-site'},{'Sec-Fetch-Site':'same-site'},{'Sec-Fetch-Site':''}])assert.equal((await f.mark(a,{headers})).status,403);
 assert.equal((await f.mark(a,{body:JSON.stringify({id:a.id,readToken:a.readToken,through:999})})).status,400);
 assert.equal((await f.mark(a,{headers:{'Content-Type':'text/plain'}})).status,415);
 f.advance(601000);assert.equal((await f.mark(a)).status,403);assert.deepEqual(f.inbox.list(),before);
});

test('actions are exact target POST only; read credential cannot mutate and capabilities grant no broader access',async t=>{
 const f=await fixture(t),p=await f.preview(),a=p.body.notifications.items[0],before=f.inbox.list();
 for(const path of ['/api/home-notifications/read?','/api/home-notifications/read/','/api/home-notifications/%72ead','/api/x/../home-notifications/read','//api/home-notifications/read','/api/notifications/read','/api/notifications/read-all','/api/sync'])assert.equal((await f.call(path,{method:'POST',headers:{Origin:homeActionOrigin,'Content-Type':'application/json'},body:JSON.stringify({id:a.id,readToken:a.readToken})})).status,403,path);
 for(const method of ['GET','HEAD','OPTIONS','PUT','DELETE'])assert.equal((await f.call('/api/home-notifications/read',{method,headers:{Origin:homeActionOrigin}})).status,403,method);
 assert.equal((await f.call('/api/home-notifications/read',{method:'POST',headers:{Authorization:`Bearer ${homeToken}`,Origin:homeActionOrigin,'Content-Type':'application/json'},body:JSON.stringify({id:a.id})})).status,400);
 f.inbox.hideRepository('1');assert.equal((await f.mark(a)).status,404,'capability cannot revive paused scope');
 assert.equal(before.unreadCount,2);
});

test('disabled integration neither emits actions nor accepts them',async t=>{
 const f=await fixture(t,{enabled:false}),p=await f.preview(),a=p.body.notifications.items[0];
 assert.equal(a.readToken,undefined);assert.equal((await f.mark({...a,readToken:'invalid'})).status,403);
});
