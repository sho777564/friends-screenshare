'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {Phone,inboxRoom}=require('../public/phone.js');
const {Messages}=require('../public/direct-messages.js');

async function fixture(){
    const users=[];
    const frames=[];
    const routing={dropAck:false};
    for(const name of ['甲','乙','丙']){
        const values=new Map();
        const storage={getItem:key=>values.get(key),setItem:(key,value)=>values.set(key,value)};
        users.push(await Phone.create({storage,identity:crypto.randomUUID(),getName:()=>name}));
    }
    for(const phone of users){
        for(const friend of users)if(friend!==phone)await phone.add(friend.code());
        phone.connected=true;
        phone.rooms.add(inboxRoom(phone.self));
        phone.socket={id:phone.self.id,connected:true,emit(event,frame){
            assert.equal(event,'cmd');
            frames.push(structuredClone(frame));
            if(routing.dropAck&&frame.data.packet.body.kind==='dm-ack')return;
            const target=users.find(other=>other.self.id===frame.data.to_peer_id);
            if(target)void target.receive(frame);
        }};
        for(const friend of users)if(friend!==phone)phone.peers.set(friend.self.id,{id:friend.self.id});
    }
    const messages=users.map(phone=>new Messages(phone,phone.storage,{timeout:350}));
    return {users,messages,frames,routing};
}

test('private chat uses signed encrypted frames and persists unread state only for the target',async()=>{
    const {users:[alice,bob,carol],messages:[a,b,c],frames}=await fixture();
    const text='私信：'+ '好'.repeat(997);
    await a.send(bob.self.id,text);
    assert.equal(a.rows(bob.self.id)[0].status,'sent');
    assert.equal(b.rows(alice.self.id)[0].text,text);
    assert.equal(b.unread(alice.self.id),1);
    assert.equal(c.rows(alice.self.id).length,0);
    const frame=frames.find(f=>f.data.packet.body.kind==='dm');
    assert.equal(frame.send_to_all,false);
    assert.equal(frame.data.to_peer_id,bob.self.id);
    assert.ok(!JSON.stringify(frame).includes('私信'));
    const altered=structuredClone(frame);
    altered.data.packet.body.id=crypto.randomUUID();
    await bob.receive(altered);
    const redirected=structuredClone(frame);
    redirected.data.room_id=inboxRoom(carol.self);
    await carol.receive(redirected);
    assert.equal(b.rows(alice.self.id).length,1);
    assert.equal(c.rows(alice.self.id).length,0);
    const reopened=new Messages(bob,bob.storage);
    assert.equal(reopened.unread(alice.self.id),1);
    reopened.markRead(alice.self.id);
    assert.equal(new Messages(bob,bob.storage).unread(alice.self.id),0);
});

test('an unacknowledged send can be retried without duplicating the received message',async()=>{
    const {users:[alice,bob],messages:[a,b],routing}=await fixture();
    routing.dropAck=true;
    await assert.rejects(a.send(bob.self.id,'示例'),/未确认/);
    const failed=a.rows(bob.self.id)[0];
    assert.equal(failed.status,'failed');
    routing.dropAck=false;
    await a.send(bob.self.id,failed.text,failed.id);
    assert.equal(a.rows(bob.self.id).length,1);
    assert.equal(a.rows(bob.self.id)[0].status,'sent');
    assert.equal(b.rows(alice.self.id).length,1);
    bob.contacts.delete(alice.self.id);
    await assert.rejects(a.send(bob.self.id,'尝试给已删除联系人发信'),/没有响应/);
    assert.equal(b.rows(alice.self.id).length,1);
});
