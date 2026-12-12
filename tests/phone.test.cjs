'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {Phone,readContact}=require('../public/phone.js');
function storage(){const data=new Map();return {getItem:key=>data.get(key),setItem:(key,value)=>data.set(key,value)};}
test('contact identity, key and alias survive restarts while copied codes contain no private key',async()=>{
    const saved=storage(),identity=crypto.randomUUID();const options={storage:saved,identity};
    const first=await Phone.create(options),friend=await Phone.create({storage:storage(),identity:crypto.randomUUID()});
    await first.add(friend.code(),'北京同学');
    const copy=readContact(first.code());assert.equal(copy.id,identity);assert.equal(copy.key.d,undefined);
    const second=await Phone.create(options);
    assert.deepEqual(readContact(second.code()),copy);assert.equal(second.contacts.get(friend.self.id).name,'北京同学');
    const packet=new TextEncoder().encode('restart');const signature=await crypto.subtle.sign({name:'ECDSA',hash:'SHA-256'},second.privateKey,packet);
    const key=await crypto.subtle.importKey('jwk',copy.key,{name:'ECDSA',namedCurve:'P-256'},false,['verify']);
    assert.equal(await crypto.subtle.verify({name:'ECDSA',hash:'SHA-256'},key,signature,packet),true);
    assert.throws(()=>readContact('friends-contact:'+Buffer.from(JSON.stringify({...copy,key:{...copy.key,d:'private'}})).toString('base64url')),/格式/);
});

test('removing a room contact remark restores the original name and preserves their callback identity', async () => {
    const saved = storage();
    const options = { storage: saved, identity: crypto.randomUUID() };
    const phone = await Phone.create(options);
    const friend = await Phone.create({ storage: storage(), identity: crypto.randomUUID(), getName: () => '小林' });
    await assert.rejects(phone.addRoomContact(friend.code(), crypto.randomUUID()), /不一致/);
    await phone.addRoomContact(friend.code(), friend.self.id);
    phone.rename(friend.self.id, '北京同学');
    const forged = { ...friend.self, inbox: crypto.randomUUID() };
    const forgedCode = 'friends-contact:' + Buffer.from(JSON.stringify(forged)).toString('base64url');
    await assert.rejects(phone.addRoomContact(forgedCode, friend.self.id), /好友码已变化/);
    await phone.addRoomContact(friend.code(), friend.self.id);
    const restarted = await Phone.create(options);
    assert.equal(restarted.contacts.get(friend.self.id).name, '北京同学');
    assert.equal(restarted.rename(friend.self.id, '').name, '小林');
    const contact = restarted.contacts.get(friend.self.id);
    assert.deepEqual(contact.key, friend.self.key);
    assert.equal(contact.inbox, friend.self.inbox);
});

test('a corrupt contact does not hide later contacts and is backed up before repair',async()=>{
    const saved=storage(),options={storage:saved,identity:crypto.randomUUID()};
    const phone=await Phone.create(options);
    const alice=await Phone.create({storage:storage(),identity:crypto.randomUUID()});
    const bob=await Phone.create({storage:storage(),identity:crypto.randomUUID()});
    await phone.add(alice.code(),'A');
    await phone.add(bob.code(),'B');
    const rows=JSON.parse(saved.getItem('friendsPhoneContacts'));
    const raw=JSON.stringify([rows[0],null,{...rows[0],id:crypto.randomUUID(),key:{}},rows[1]]);
    saved.setItem('friendsPhoneContacts',raw);
    const repaired=await Phone.create(options);
    assert.ok(repaired.recoveredContacts);
    assert.equal(saved.getItem('friendsPhoneContactsRecovery'),raw);
    assert.deepEqual([...repaired.contacts.keys()],[alice.self.id,bob.self.id]);
    repaired.rename(bob.self.id,'B2');
    const reload=await Phone.create(options);
    assert.equal(reload.recoveredContacts,false);
    assert.equal(reload.contacts.get(bob.self.id).name,'B2');
    assert.equal(saved.getItem('friendsPhoneContactsRecovery'),raw);
});

test('unreadable identity and failed snapshots cannot silently replace local data',async()=>{
    const saved=storage(),options={storage:saved,identity:crypto.randomUUID()};
    await Phone.create(options);
    const original=saved.getItem('friendsPhoneIdentity');
    saved.setItem('friendsPhoneIdentity','{');
    await assert.rejects(Phone.create(options),/好友身份/);
    assert.equal(saved.getItem('friendsPhoneIdentity'),'{');
    saved.setItem('friendsPhoneIdentity',original);
    saved.setItem('friendsPhoneContacts','[');
    saved.setItem=()=>{throw Error('quota');};
    await assert.rejects(Phone.create(options),/quota/);
    assert.equal(saved.getItem('friendsPhoneContacts'),'[');
});
