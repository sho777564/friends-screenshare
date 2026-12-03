'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {RemoteGate,validInput}=require('../desktop/remote-gate.cjs');
const {Remote,point,keyCode}=require('../public/remote.js');
const {Conference}=require('../public/media.js');
test('control needs a shared full screen, a live token and increasing sequence',()=>{
 let now=0;const g=new RemoteGate(()=>now);assert.throws(()=>g.grant('peer'));g.setShare({id:'window:1:0'});assert.throws(()=>g.grant('peer'));
 g.setShare({id:'screen:0:0'});const token=g.grant('peer');assert(!g.accept('wrong',1,{type:'ping'}));assert(g.accept(token,1,{type:'move',x:.3,y:.6}));assert(!g.accept(token,1,{type:'key',vk:65,action:'down'}));
 assert(!g.accept(token,2,{type:'button',x:-1,y:.3,button:0,action:'down'}));assert(g.accept(token,2,{type:'release'}));g.setShare(null);assert(!g.accept(token,3,{type:'ping'}));
 g.setShare({id:'screen:0:0'});const next=g.grant('peer');now=30*60*1000;assert(!g.accept(next,1,{type:'ping'}));
});
test('input is finite, bounded and limited to supported keyboard and mouse events',()=>{
 for(const m of [{type:'shell',command:'x'},{type:'move',x:NaN,y:0},{type:'wheel',x:0,y:0,delta:99999},{type:'button',x:0,y:0,button:8,action:'down'},{type:'key',vk:91,action:'down'}])assert(!validInput(m));
 assert(validInput({type:'key',vk:65,action:'up'}));assert(validInput({type:'wheel',x:1,y:1,delta:-120}));
 const g=new RemoteGate(()=>0);g.setShare({id:'screen:0:0'});const t=g.grant('p');for(let i=0;i<180;i++)assert(g.accept(t,i,{type:'ping'}));assert(!g.accept(t,180,{type:'ping'}));
});
test('letterbox mapping supports scaled video and ignores black borders',()=>{
 const r={left:10,top:20,width:800,height:800};assert.deepEqual(point(r,1920,1080,410,420),{x:.5,y:.5});assert.equal(point(r,1920,1080,410,30),null);assert.equal(point(r,0,0,410,420),null);
 assert.equal(keyCode('KeyA'),65);assert.equal(keyCode('Digit7'),55);assert.equal(keyCode('F12'),123);assert.equal(keyCode('MetaLeft'),null);
});
class FakeCall extends EventTarget{constructor(){super();this.peers=new Map([['p',{}]]);this.sent=[];}sendControl(peer,payload){this.sent.push({peer,payload});return true;}receive(payload){this.dispatchEvent(new CustomEvent('data',{detail:{id:'p',name:'test',data:{type:'control',payload:{v:2,...payload}}}}));}}
const tick=()=>new Promise(r=>setImmediate(r));
test('unsolicited input or grant never controls native input; approved session stops on disconnect',async()=>{
 const call=new FakeCall(),injected=[];const native={onEvent(){},grant:async()=>({token:'local-only-token'}),input:async(...args)=>{injected.push(args);return true;},stop:async()=>{}};
 const r=new Remote(call,native);call.receive({action:'input',id:'fake',seq:1,input:{type:'key',vk:65,action:'down'}});call.receive({action:'granted',id:'fake'});await tick();assert.equal(injected.length,0);assert.equal(r.control,null);
 const id=crypto.randomUUID();call.receive({action:'request',id});await tick();assert(r.pending);assert.equal(injected.length,0);await r.allow();assert(r.host);assert(!JSON.stringify(call.sent).includes('local-only-token'));
 call.receive({action:'input',id,seq:1,input:{type:'move',x:.1,y:.2}});await tick();assert.equal(injected.length,1);
 call.dispatchEvent(new CustomEvent('peerleft',{detail:{id:'p'}}));await tick();assert.equal(r.host,null);call.receive({action:'input',id,seq:2,input:{type:'key',vk:65,action:'down'}});await tick();assert.equal(injected.length,1);await r.close();
});
test('declining a session never invokes native grant',async()=>{
 const c=new FakeCall();let grants=0;const r=new Remote(c,{onEvent(){},grant:async()=>{grants++;},stop:async()=>{}});c.receive({action:'request',id:crypto.randomUUID()});await tick();r.deny();assert.equal(grants,0);assert.equal(c.sent.at(-1).payload.action,'denied');await r.close();
});
test('control requests, clicks, key releases and stop are queued when pointer updates are throttled',()=>{
 const conference=new Conference({socketFactory:()=>{}});
 const sent=[];
 const channel={readyState:'open',bufferedAmount:17000,send:value=>sent.push(JSON.parse(value).payload)};
 conference.peers.set('p',{channel});
 assert.equal(conference.sendControl('p',{action:'input',input:{type:'move'}}),false);
 assert.equal(conference.sendControl('p',{action:'pointers',cursors:[{id:'host'}]}),false);
 const critical=[{action:'request',id:'call'},{action:'granted',id:'call'},
  {action:'input',input:{type:'button',action:'down',button:0,x:.1,y:.2}},
  {action:'input',input:{type:'button',action:'up',button:0,x:.1,y:.2}},
  {action:'input',input:{type:'key',action:'up',vk:65}},
  {action:'stop',id:'call'},{action:'pointers',cursors:[]}];
 for(const message of critical)assert.equal(conference.sendControl('p',message),true);
 assert.deepEqual(sent,critical);
});
test('a disconnected click ends control and reports the connection failure',async()=>{
 const c=new FakeCall(),r=new Remote(c,{onEvent(){},stop:async()=>{}});
 const errors=[];r.addEventListener('error',e=>errors.push(e.detail.message));
 try{
  r.request('p');c.receive({action:'granted',id:r.requested.id});
  const send=c.sendControl.bind(c);
  c.sendControl=(peer,payload)=>payload.action==='input'?false:send(peer,payload);
  r.sendInput({type:'move',x:.1,y:.2});assert(r.control);
  r.sendInput({type:'button',action:'down',button:0,x:.1,y:.2});
  assert.equal(r.control,null);
  assert.equal(c.sent.at(-1).payload.action,'stop');
  assert.match(errors[0],/控制连接已中断/);
 }finally{await r.close();}
});
test('a detached sharing peer clears spectator cursors immediately',async()=>{
 const c=new FakeCall(),r=new Remote(c,{onEvent(){},stop:async()=>{}});
 const frames=[];r.addEventListener('cursors',e=>frames.push(e.detail.cursors));
 try{
  c.receive({action:'pointers',cursors:[{id:'host',name:'同学',x:.4,y:.5,color:'#31d5e7'}]});
  assert.equal(frames.at(-1).length,1);
  c.peers.get('p').retiring=true;
  c.dispatchEvent(new CustomEvent('peer-detached',{detail:{id:'p'}}));
  await tick();
  assert.deepEqual(frames.at(-1),[]);
  assert.equal(r.pointerUpdates.size,0);
 }finally{await r.close();}
});
test('stopping control ignores a late cursor snapshot until a new grant',async()=>{
 const c=new FakeCall(),r=new Remote(c,{onEvent(){},stop:async()=>{}});
 const frames=[];r.addEventListener('cursors',e=>frames.push(e.detail.cursors));
 const cursors=[{id:'my-pointer',name:'同学',x:.4,y:.5,color:'#31d5e7'}];
 try{
  r.request('p');c.receive({action:'granted',id:r.requested.id,actor:'my-pointer'});
  c.receive({action:'pointers',cursors});assert.equal(frames.at(-1).length,1);
  await r.stopControl();assert.deepEqual(frames.at(-1),[]);
  c.receive({action:'pointers',cursors});assert.deepEqual(frames.at(-1),[]);
  const other=[{...cursors[0],id:'other-pointer'}];
  c.receive({action:'pointers',cursors:other});assert.deepEqual(frames.at(-1),other);
  r.request('p');c.receive({action:'granted',id:r.requested.id,actor:'my-pointer'});
  c.receive({action:'pointers',cursors});assert.equal(frames.at(-1).length,1);
  r.nativeEvent({type:'stopped',reason:'window-hidden'});await tick();
  assert.equal(r.control,null);assert.deepEqual(frames.at(-1),[]);
 }finally{await r.close();}
});
test('a lost grant notification rolls back native input and a retry requires new consent',async()=>{
 const c=new FakeCall(),stopped=[];
 const r=new Remote(c,{onEvent(){},grant:async()=>({token:'token'}),stop:async peer=>stopped.push(peer)});
 const original=c.sendControl.bind(c);
 const errors=[];r.addEventListener('error',e=>errors.push(e.detail.message));
 try{
  c.sendControl=(peer,payload)=>payload.action==='granted'?false:original(peer,payload);
  c.receive({action:'request',id:crypto.randomUUID()});
  await r.allow();
  assert.equal(r.hosts.size,0);
  assert.deepEqual(stopped,['p']);
  assert.match(errors[0],/授权已经撤销/);
  c.sendControl=original;
  c.receive({action:'request',id:crypto.randomUUID()});
  await r.allow();
  assert.equal(r.hosts.size,1);
 }finally{await r.close();}
});
