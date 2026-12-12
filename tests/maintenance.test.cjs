'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {RoomChat}=require('../public/room-chat.js');
const prefs=require('../public/preferences.js');
const {Preferences}=require('../public/peer-audio.js');
const {ShareLogs}=require('../desktop/share-logs.cjs');
const fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os');
const uuid=()=>crypto.randomUUID();
const storage=()=>{
    const map=new Map();
    return {getItem:k=>map.get(k)??null,setItem:(k,v)=>map.set(k,v),removeItem:k=>map.delete(k)};
};
function room(){
    const call=new EventTarget(),out=[],incoming=[],states=[];
    let now=0;
    call.peers=new Map();
    call.sendPeerData=(id,data)=>{out.push([id,data]);return true;};
    const chat=new RoomChat(call,(...args)=>incoming.push(args),{now:()=>now});
    const add=(id,identity=uuid(),chatSession=uuid())=>{
        const peer={id,identity,chatSession};
        call.peers.set(id,peer);
        return peer;
    };
    return {call,add,out,incoming,states,chat,advance:ms=>{now+=ms;chat.flush();}};
}
test('room delivery follows only the same identity and visit across reconnect, never new arrivals',()=>{
    const {call,add,out,chat,advance,states}=room();
    const a=add('a'),b=add('b'),c=add('c');
    chat.send('probe',0,status=>states.push(status));
    const id=out[0][1].id;
    chat.data({id:a.id,data:{type:'chat-ack',id}});
    call.peers.delete('b');call.peers.delete('c');
    add('new-b',b.identity,b.chatSession);add('new-c',c.identity);add('guest');
    advance(2000);
    assert.deepEqual(out.map(([id])=>id),['a','b','c','new-b']);
    chat.data({id:'guest',data:{type:'chat-ack',id}});
    chat.data({id:'new-b',data:{type:'chat-ack',id}});
    advance(60000);
    assert.deepEqual(states.at(-1),{total:3,waiting:0,legacy:0,delivered:2});
    assert.equal(chat.timer,null);
});
test('legacy sends are unconfirmed, duplicate packets are acknowledged and not shown twice',()=>{
    const {chat,add,out,states,incoming}=room();
    add('old',uuid(),null);
    chat.send('hello',0,state=>states.push(state));
    assert.equal(states[0].legacy,1);assert.equal(chat.timer,null);
    add('new');
    const data=out[0][1];
    for(let i=0;i<2;i++)chat.data({id:'new',data});
    assert.equal(incoming.length,1);assert.equal(out.length,3);
});
test('simulated 24 hours of repeated outages bound receiver cache and clear all queued sends',()=>{
    const {call,add,advance,chat}=room();
    add('a');
    for(let i=0;i<8640;i++){
        chat.send('short',0,()=>{});
        chat.data({id:'a',data:{type:'chat',id:uuid(),text:'message'}});
        advance(10000);
        assert.ok(chat.pending.size<=6 && chat.seen.size<=2048);
    }
    call.dispatchEvent(new Event('left'));
    assert.equal(chat.timer,null);assert.equal(chat.pending.size+chat.seen.size,0);
});
test('legacy settings migrate exactly once, preserve custom gain and avoid modifying phone or direct history',()=>{
    const s=storage(), old={mode:'motion',noiseMode:'rnnoise',master:53,quality:'2560,1440,60,20'};
    s.setItem('friendsV2Settings',JSON.stringify(old));
    for(const k of ['friendsPhoneContacts','friendsDirectMessages-test','friendsPhoneIdentity'])s.setItem(k,'preserve');
    const state=prefs.load(s,{});
    assert.deepEqual(state.settings,{mode:'balanced',noiseMode:'auto',master:53,quality:'1920,1080,60,12'});
    assert.deepEqual(JSON.parse(s.getItem('friendsPreferencesBeforeMigration')).settings,old);
    state.settings.mode='motion';prefs.save(s,state);
    assert.equal(prefs.load(s,{}).settings.mode,'motion');
    for(const k of ['friendsPhoneContacts','friendsDirectMessages-test','friendsPhoneIdentity'])assert.equal(s.getItem(k),'preserve');
});
test('malformed settings and partial peer audio keep their original copy on edits',()=>{
    const s=storage(),id=uuid();
    s.setItem('friendsV2Settings','{');
    const state=prefs.load(s,{master:90});
    assert.equal(s.getItem('friendsV2Settings'),'{');
    prefs.save(s,state);assert.equal(s.getItem('friendsPreferencesRecovery'),'{');
    const raw=JSON.stringify({[uuid()]:null,[id]:{voice:{volume:205}}});
    s.setItem('friendsPeerAudio',raw);
    const p=new Preferences(s);p.bind('a',id);assert.equal(p.get('a','voice').volume,205);
    p.set('a','sound',{volume:25});assert.equal(s.getItem('friendsPeerAudioRecovery'),raw);
});
test('storage failure rolls migration flags and the original settings back together',()=>{
    const s=storage(),raw='{"mode":"motion"}';
    s.setItem('friendsV2Settings',raw);
    const write=s.setItem;
    s.setItem=(k,v)=>{if(k==='friends25VideoPreset')throw Error('full');write(k,v);};
    assert.ok(prefs.load(s,{}).deferred);
    assert.equal(s.getItem('friendsV2Settings'),raw);
    assert.equal(s.getItem('friendsVoiceNoiseProfile'),null);
});
test('share log retention protects active, marked and unrelated files and limits sample bytes',async t=>{
    const dir=await fs.mkdtemp(path.join(os.tmpdir(),'share-limits-'));
    t.after(()=>fs.rm(dir,{recursive:true,force:true}));
    const logs=new ShareLogs(dir,'test',{maxBytes:1,sessionBytes:1});
    const a=uuid(),b=uuid(),c=uuid();
    await fs.writeFile(path.join(dir,'manual.jsonl'),'user');
    for(const id of [a,b,c])await logs.write([{id,type:'start',direction:'send'}]);
    await logs.write([{id:b,type:'mark'},{id:b,type:'end',reason:'app-quit'},{id:c,type:'end',reason:'app-quit'}]);
    await logs.write(Array.from({length:4},()=>({id:a,type:'signal',state:'connected'})));
    const names=await fs.readdir(dir);
    assert.equal(names.length,3);assert.ok(names.some(n=>n.includes(b))&&!names.some(n=>n.includes(c)));
    const raw=await fs.readFile(logs.active.get(a).file,'utf8');
    assert.equal(raw.trim().split('\n').length,2);
    await logs.finishAll('app-quit');
    assert.equal((await fs.readdir(dir)).length,2);
});
