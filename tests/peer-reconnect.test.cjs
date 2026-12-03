'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Conference } = require('../public/media.js');

class Connection {
    constructor() { this.connectionState = 'new'; }
    createDataChannel() { return { label: 'friends-chat' }; }
    addTransceiver() { return {}; }
    close() { this.connectionState = 'closed'; }
}
globalThis.RTCPeerConnection = Connection;

function setup(t) {
    const call = new Conference({ socketFactory: () => {} });
    call.setCodecs = () => {};
    t.after(() => call.resetPeers());
    return call;
}
const peerInfo = identity => ({peer_name:'同名朋友', extras:identity ? {friends_room_identity:identity} : undefined});
function add(call, id, identity) {
    return call.addPeer({peer_id:id, peers:{[id]:peerInfo(identity)}, should_create_offer:false});
}
function hello(call, id, identity) {
    const peer = call.peers.get(id);
    const channel = {label:'friends-chat'};
    call.attachData(peer, channel);
    channel.onmessage({data:JSON.stringify({type:'hello', version:'2.5.0', identity})});
    return channel;
}
test('reconnect with a known identity replaces the old live socket before emitting the new member', async t => {
    const call = setup(t);
    const identity = crypto.randomUUID();
    await add(call, 'old', identity);
    await add(call, 'another', crypto.randomUUID());
    const old = call.peers.get('old');
    old.pc.connectionState = 'connected';
    const other = call.peers.get('another');
    const events = [];
    call.addEventListener('peerleft', e => events.push('left:' + e.detail.id));
    call.addEventListener('peer', e => events.push('joined:' + e.detail.id));
    await add(call, 'new', identity);
    assert.deepEqual(events, ['left:old', 'joined:new']);
    assert.equal(call.peers.size, 2);
    assert.equal(old.pc.connectionState, 'closed');
    assert.equal(call.peers.get('new').identity, identity);
    assert.equal(call.peers.get('another'), other, 'another user with the same name remains connected');
    call.retirePeer('old');
    assert.ok(call.peers.has('new'), 'late removal must not touch the new connection');
});

test('a full-room snapshot counts the returning participant only once', async t => {
    const call = setup(t);
    const identity = crypto.randomUUID();
    call.socket = {id:'self', connected:false};
    await add(call, 'old', identity);
    await add(call, 'a', crypto.randomUUID());
    await add(call, 'b', crypto.randomUUID());
    const peers = {self:peerInfo(call.uuid), old:peerInfo(), new:peerInfo(identity), a:peerInfo(), b:peerInfo()};
    await call.addPeer({peer_id:'new', peers, should_create_offer:true});
    assert.deepEqual([...call.peers.keys()], ['a', 'b', 'new']);
});

test('legacy identity received late cannot resurrect an old socket or its events', async t => {
    const call = setup(t);
    const identity = crypto.randomUUID();
    await add(call, 'old');
    await add(call, 'new');
    const old = call.peers.get('old');
    const oldTrack = old.pc.ontrack;
    const oldChannel = {label:'friends-chat'};
    call.attachData(old,oldChannel);
    let late = 0;
    for (const name of ['track','data']) call.addEventListener(name, () => late++);
    hello(call, 'new', identity);
    oldChannel.onmessage({data:JSON.stringify({type:'hello', version:'2.5.0', identity})});
    assert.deepEqual([...call.peers.keys()], ['new']);
    oldTrack({transceiver:{mid:'0'}});
    oldChannel.onmessage({data:JSON.stringify({type:'chat', text:'old'})});
    assert.equal(late, 0);
});
