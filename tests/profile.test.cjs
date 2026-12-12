'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {Phone}=require('../public/phone.js');
const {capture,restore}=require('../public/profile.js');

function storage(values={}){
    const data=new Map(Object.entries(values));
    return {getItem:key=>data.get(key)??null,setItem:(key,value)=>data.set(key,value),removeItem:key=>data.delete(key)};
}
async function makePhone(saved,name){
    const id=crypto.randomUUID();
    saved.setItem('friendsClientIdentity',id);
    return Phone.create({storage:saved,identity:id,getName:()=>name});
}

test('a portable backup merges friends and volume without exposing a private key or changing the new PC identity',async()=>{
    const old=storage(), next=storage(), friendData=storage();
    const original=await makePhone(old,'同学'), replacement=await makePhone(next,'新设备'), friend=await makePhone(friendData,'北京同学');
    await original.add(friend.code(),'好友备注');
    old.setItem('friendsPeerAudio',JSON.stringify({[friend.self.id]:{voice:{volume:165,muted:false},sound:{volume:62,muted:true}}}));
    old.setItem('friendsV2Settings',JSON.stringify({master:90,micGain:130,input:'old-device'}));
    next.setItem('friendsV2Settings',JSON.stringify({input:'current-device'}));
    const portable=capture(old);
    assert.ok(!JSON.stringify(portable).includes('privateKey'));
    assert.equal(restore(next,portable),1);
    const reopened=await Phone.create({storage:next,identity:replacement.self.id,getName:()=> '新设备'});
    assert.equal(reopened.code(),replacement.code());
    assert.equal(reopened.contacts.get(friend.self.id).name,'好友备注');
    assert.deepEqual(capture(next).peerAudio[friend.self.id].sound,{volume:62,muted:true});
    assert.deepEqual(JSON.parse(next.getItem('friendsV2Settings')),{input:'current-device',master:90,micGain:130});
});

test('upgrade recovery restores the old signed identity and saved volume from a validated snapshot',async()=>{
    const saved=storage(), cleared=storage(), friendData=storage();
    const original=await makePhone(saved,'同学'), friend=await makePhone(friendData,'深圳同学');
    await original.add(friend.code(),'旧备注');
    const before=capture(saved,true);
    await makePhone(cleared,'同学');
    cleared.setItem('friendsPhoneContacts','[null]');
    cleared.setItem('friendsPhoneIdentity','{');
    assert.equal(restore(cleared,before,true),1);
    const reopened=await Phone.create({storage:cleared,identity:cleared.getItem('friendsClientIdentity'),getName:()=> '同学'});
    assert.equal(reopened.code(),original.code());
    assert.equal(reopened.contacts.get(friend.self.id).name,'旧备注');
    const message=new TextEncoder().encode('upgrade');
    const publicKey=await reopened.publicKey(original.self);
    const signature=await crypto.subtle.sign({name:'ECDSA',hash:'SHA-256'},reopened.privateKey,message);
    assert.ok(await crypto.subtle.verify({name:'ECDSA',hash:'SHA-256'},publicKey,signature,message));
    const tampered=structuredClone(before);
    tampered.identity.privateKey.x='wrong';
    assert.throws(()=>restore(cleared,tampered,true),/身份无效/);
    assert.equal(cleared.getItem('friendsClientIdentity'),original.self.id);
});

test('a malformed import changes none of the current profile',async()=>{
    const saved=storage();
    await makePhone(saved,'同学');
    const before=capture(saved,true);
    const bad=structuredClone(before);
    bad.contacts.push({name:'invalid'});
    assert.throws(()=>restore(saved,bad),/好友码/);
    assert.deepEqual(capture(saved,true),before);
});
