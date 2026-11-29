'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { VideoBudget, Conference, videoFrameTarget, videoProfile, defaults } = require('../public/media.js');

test('video ceiling leaves headroom and cuts quickly at the overnight congestion readings', () => {
    const budget = new VideoBudget();
    assert.equal(budget.ceiling(25_000_000, true), 8_000_000);
    budget.update({ rttMs: 35, availableMbps: 14 }, 25_000_000, 0);
    const limited = budget.update({ rttMs: 1006, availableMbps: .39 }, 25_000_000, 2000);
    assert.equal(limited, 343200);
    assert.equal(budget.reason, 'delay');
    assert.equal(budget.ceiling(4_000_000, false), 4_000_000);
});

test('brief good samples cannot immediately restore a high video rate', () => {
    const budget = new VideoBudget();
    budget.update({ rttMs: 35, availableMbps: 20 }, 12_000_000, 0);
    budget.update({ rttMs: 800, availableMbps: 20 }, 12_000_000, 2000);
    const cut = budget.bps;
    for (let time = 4000; time <= 10000; time += 2000) {
        assert.equal(budget.update({ rttMs: 35, availableMbps: 20 }, 12_000_000, time), cut);
    }
    const restored = budget.update({ rttMs: 35, availableMbps: 20 }, 12_000_000, 12000);
    assert(restored > cut && restored <= cut * 1.5 + 1);
    assert.equal(budget.ceiling(100000, true), 100000);
});

test('sustained low bandwidth reduces video despite stable RTT and no fresh loss', () => {
    const budget = new VideoBudget();
    const maximum = 25_000_000;
    const narrow = { rttMs: 76, availableMbps: .39, audioReserve: 192_000 };
    for (let time = 0; time <= 20000; time += 2000) budget.update(narrow, maximum, time);
    assert.equal(budget.bps, 151200);
    assert.deepEqual(videoProfile(defaults, budget.bps), { width:480, height:270, fps:20, scale:4, degradation:'maintain-framerate' });

    budget.update({ ...narrow, availableMbps: 6.64 }, maximum, 22000);
    budget.update(narrow, maximum, 24000);
    assert.equal(budget.bps, 151200, 'one estimate spike must not raise the profile');
    for (let time = 26000; time <= 64000; time += 2000) budget.update({ ...narrow, availableMbps: 8 }, maximum, time);
    assert.equal(videoProfile(defaults, budget.bps).fps, 60);
});

test('adaptive frame targets use 30 under a limited video budget and 60 when it fits', () => {
    assert.equal(videoFrameTarget(defaults, 4_000_000), 30);
    assert.equal(videoFrameTarget(defaults, 8_000_000), 60);
    assert.equal(videoFrameTarget({ ...defaults, adaptive: false }, 1_000_000), 60);
    assert.equal(videoFrameTarget({ ...defaults, fps: 30 }, 8_000_000), 30);
});

test('stable low-rate video can probe above the estimate without raising its resolution target', () => {
    const budget = new VideoBudget();
    const maximum = 25_000_000;
    const sample = { rttMs: 40, availableMbps: 1.21, audioReserve: 320_000, sentVideoBps: 88_000 };
    for (let now = 0; now <= 10000; now += 2000) budget.update(sample, maximum, now);
    assert.equal(budget.bps, 744800);
    assert.equal(videoProfile(defaults, budget.bps).height, 360);
    assert.equal(budget.probeBps, 1132000);
    assert.equal(budget.reason, 'probing');
    budget.update(sample, maximum, 16000);
    assert.equal(budget.probeBps, 0);
    budget.update(sample, maximum, 20000);
    assert.equal(budget.probeBps, 0);
    budget.update(sample, maximum, 36000);
    assert.equal(budget.reason, 'probing');
    budget.update({ ...sample, remoteLoss: 8 }, maximum, 38000);
    assert.equal(budget.probeBps, 0);
    assert.equal(budget.reason, 'loss');
});

test('stable low-traffic screens do not cause repeated cuts from quality-limitation flags', () => {
    const budget = new VideoBudget();
    for (let time = 0; time < 60000; time += 2000) {
        budget.update({ rttMs: 31, availableMbps: 20, limitation: 'bandwidth' }, 6_000_000, time);
        assert.equal(budget.bps, 6_000_000);
    }
});

test('detail mode preserves more pixels at lower fps under pressure and respects configured limits', () => {
    assert.equal(videoProfile({ ...defaults, mode:'detail' }, 7_000_000).degradation, 'maintain-resolution');
    assert.deepEqual(videoProfile({ ...defaults, mode:'detail' }, 450_000),
        { width:960, height:540, fps:20, scale:2, degradation:'maintain-resolution' });
    assert.equal(videoProfile({ ...defaults, adaptive:false }, 100_000).width, 1920);
    const portrait = videoProfile(defaults, 900_000, { width:1080, height:1920, frameRate:25 });
    assert.deepEqual(portrait, { width:540, height:960, fps:25, scale:2, degradation:'maintain-framerate' });
});

test('motion recovery waits for receiver fps before raising resolution and then frame rate', () => {
    const call = new Conference({socketFactory:()=>{}});
    call.tracks.screen = {getSettings:()=>({width:1920,height:1080,frameRate:60})};
    const p = {screenFeedback:true,videoBudget:new VideoBudget()};
    const sent = {width:1920,height:1080,fps:60,captureFps:60};
    p.videoBudget.goodSince=10000;
    p.videoBudget.bps=400000;
    const tick=(fps,height,now)=>{
        p.delivered={fps,height,at:now};
        call.updateVideoRecovery(p,sent,0,now);
        return call.encodingQuality(p);
    };
    tick(6,360,10000);
    p.videoBudget.bps=9000000;
    let profile=tick(6,360,12000);
    assert.deepEqual([profile.height,profile.fps],[360,30]);
    for(let i=0;i<3;i++) profile=tick(29,360,14000+i*2000);
    assert.deepEqual([profile.height,profile.fps],[720,30]);
    for(let i=0;i<3;i++) profile=tick(29,720,22000+i*2000);
    assert.deepEqual([profile.height,profile.fps],[1080,30]);
    for(let i=0;i<3;i++) profile=tick(29,1080,30000+i*2000);
    assert.deepEqual([profile.height,profile.fps],[1080,60]);
});

test('pausing a share ends the assessment and still rolls back an expired route offer', async () => {
    const call = new Conference({ socketFactory: () => {} });
    const pc = {
        connectionState: 'connected', signalingState: 'have-local-offer', localDescription: { sdp: 'route-offer' },
        async setLocalDescription({ type }) {
            assert.equal(type, 'rollback');
            this.signalingState = 'stable';
        },
    };
    const peer = {
        id: 'peer', pc, queue: Promise.resolve(),
        routeReview: { before: { fps: 6, loss: 10, freezeMs: 500 }, started: 1000, rows: [] },
        routeOffer: { sdp: 'route-offer', expires: 16000 },
        nextRouteCheck: 180000,
    };
    call.peers.set(peer.id, peer);
    call.socket = { connected: true };
    await call.checkScreenRoute(peer, { media: [] }, 16000, false);
    assert.equal(peer.routeResult.status, 'insufficient');
    assert.equal(peer.routeReview, null);
    assert.equal(peer.routeOffer, null);
    assert.equal(pc.signalingState, 'stable');
});

test('recovery restarts only the failed peer and stops retrying after removal', async t => {
    const call = new Conference({ socketFactory: () => {} });
    let restarts = 0;
    const p = { id: 'failed-peer', polite: false, recoveryAttempts: 0, allIce: [], pc: {
        connectionState: 'failed', signalingState: 'stable',
        getConfiguration: () => ({}), setConfiguration() {}, restartIce() { restarts++; },
    } };
    call.peers.set(p.id, p);
    call.peers.set('healthy-peer', { pc: { connectionState: 'connected' } });
    call.socket = { connected: true };
    call.negotiate = async () => {};
    t.after(() => clearTimeout(p.recoveryTimer));
    await call.recoverPeer(p);
    assert.equal(restarts, 1);
    assert.equal(call.peers.get('healthy-peer').pc.connectionState, 'connected');
    clearTimeout(p.recoveryTimer);
    p.recoveryTimer = null;
    call.peers.delete(p.id);
    await call.recoverPeer(p);
    assert.equal(restarts, 1);
});

test('recovery waits for signaling and backs off without giving up', async () => {
    const call = new Conference({ socketFactory: () => {} });
    let restarts = 0;
    const p = { id: 'peer', polite: false, recoveryAttempts: 0, allIce: [], pc: {
        connectionState: 'failed', signalingState: 'stable',
        getConfiguration: () => ({}), setConfiguration() {}, restartIce() { restarts++; },
    } };
    call.peers.set(p.id, p);
    call.socket = { connected: false };
    const delays = [];
    call.scheduleRecovery = (_, delay) => delays.push(delay);
    call.negotiate = async () => {};
    await call.recoverPeer(p);
    assert.equal(restarts, 0);
    call.socket.connected = true;
    for (let i = 0; i < 6; i++) await call.recoverPeer(p);
    assert.equal(restarts, 6);
    assert.deepEqual(delays, [2000, 4000, 8000, 12000, 16000, 20000, 20000]);
});

test('recovery replaces an unanswered ICE restart offer', async () => {
    const call = new Conference({ socketFactory: () => {} });
    const actions = [];
    const pc = {
        connectionState: 'failed', signalingState: 'have-local-offer',
        getConfiguration: () => ({}), setConfiguration() {},
        async setLocalDescription({ type }) {
            actions.push(type);
            this.signalingState = 'stable';
        },
        restartIce() { actions.push('restart'); },
    };
    const p = { id: 'peer', polite: false, recoveryAttempts: 0, allIce: [], pc,
        queue: Promise.resolve(), localOfferAt: Date.now() - 11000 };
    call.peers.set(p.id, p);
    call.socket = { connected: true };
    call.negotiate = async () => actions.push('offer');
    call.scheduleRecovery = () => {};
    await call.recoverPeer(p);
    assert.deepEqual(actions, ['rollback', 'restart', 'offer']);
    assert.equal(p.localOfferAt, null);
});

test('signaling reconnect keeps the room and media during the peer grace period', async t => {
    const handlers = new Map();
    const messages = [];
    const socket = {
        id: 'before', connected: true,
        on: (event, handler) => handlers.set(event, handler),
        emit: (event, data) => messages.push([event, data]),
        removeAllListeners: () => handlers.clear(),
        disconnect() {},
    };
    const call = new Conference({ socketFactory: () => socket, peerGraceMs: 50 });
    t.after(() => call.leave());
    await call.join('test-room');
    handlers.get('connect')();
    handlers.get('serverInfo')();
    let closes = 0;
    const p = { id: 'peer', pc: { connectionState: 'connected', iceConnectionState: 'connected', close() { closes++; } } };
    call.peers.set(p.id, p);
    call.applySenderQuality = async () => {};
    handlers.get('removePeer')({ peer_id: p.id });
    socket.connected = false;
    handlers.get('disconnect')('transport close');
    assert.equal(call.signalState, 'disconnected');
    assert.equal(call.peers.get(p.id), p);
    assert.equal(closes, 0);

    socket.connected = true;
    socket.id = 'after';
    handlers.get('connect')();
    handlers.get('serverInfo')();
    assert.equal(call.signalState, 'connected');
    assert.deepEqual(messages.map(([event, data]) => [event, data.channel]), [['join', 'test-room'], ['join', 'test-room']]);
    assert.equal(call.peers.get(p.id), p);
    await new Promise(resolve => setTimeout(resolve, 65));
    assert.equal(call.peers.get(p.id), p, 'an active media path outlasts the grace period');
    assert.equal(closes, 0);
    p.pc.connectionState = 'failed';
    p.pc.iceConnectionState = 'failed';
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(closes, 1);
    assert.equal(call.peers.size, 0);
});
