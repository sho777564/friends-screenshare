'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { VoiceRoutes, improved } = require('../public/voice-route.js');

const baseline = { loss:15, rtt:49 };
const sample = (loss, rttMs = 49) => ({ state:'connected', rttMs, media:[
    { kind:'voice', direction:'receive', bitrate:32000, loss, lossMeasured:true },
] });

test('alternate audio wins only with clearly lower loss and a usable delay on both ends', () => {
    assert.equal(improved(baseline, { loss:1, rtt:76 }, { loss:2, rtt:88 }), true);
    assert.equal(improved(baseline, { loss:0, rtt:500 }, { loss:0, rtt:501 }), false);
    assert.equal(improved(baseline, { loss:1, rtt:70 }, { loss:11, rtt:70 }), false);
    assert.equal(improved({ loss:3, rtt:49 }, { loss:0, rtt:76 }, { loss:0, rtt:88 }), false);
    assert.equal(improved(baseline, { loss:0, rtt:49 }, null), false);
});

test('old clients, intermittent loss, high RTT alone and gaps do not restart voice', () => {
    const peers = new Map();
    const routes = new VoiceRoutes({ peers }, () => []);
    const starts = [];
    routes.start = async (peer, mode) => starts.push([peer.id, mode]);
    const peer = { id:'p', voiceRouteCapable:false, channel:{readyState:'open'} };
    peers.set(peer.id, peer);
    let now = 50000;
    const tick = value => routes.observe(peer, value, now += 2000);
    for (let i=0;i<8;i++) tick(sample(15));
    peer.voiceRouteCapable = true;
    for (let i=0;i<12;i++) tick(sample(0, 525));
    for (let i=0;i<12;i++) tick(sample(i % 3 === 0 ? 15 : 0));
    for (let i=0;i<6;i++) { now += 5500; tick(sample(15)); }
    assert.deepEqual(starts, []);
    for (let i=0;i<18;i++) tick(sample(15));
    assert.deepEqual(starts, [['p','direct']]);
});

test('a worse alternate route rolls back after sustained degradation and keeps the primary alive', () => {
    const peers = new Map(), statuses = [], notifications = [], restored = [];
    const call = {
        peers, sendPeerData: (id, data) => (notifications.push({id,data}), true),
        emit: (type, data) => statuses.push({type,data}), emitVoiceTrack: (peer, stream) => restored.push(stream),
    };
    const routes = new VoiceRoutes(call, () => []);
    const peer = { id:'p', incoming:{voice:{}}, pc:{close(){throw new Error('must not close the primary');}} };
    const job = { id:'id', active:true, activatedAt:10000, pc:{close(){this.closed=true;}} };
    peer.voiceRoute = job;
    peers.set(peer.id, peer);
    for (let i=0;i<4;i++) assert.equal(routes.reviewActive(peer, job, sample(14), sample(7), 18000 + i * 2000), true);
    assert.equal(routes.reviewActive(peer, job, sample(15), sample(7), 26000), false);
    assert.equal(peer.voiceRoute, null);
    assert.equal(job.pc.closed, true);
    assert.equal(notifications.at(-1).data.action, 'end');
    assert.equal(restored.at(-1), peer.incoming.voice);
    assert.equal(statuses.at(-1).data.phase, 'returned');
});
