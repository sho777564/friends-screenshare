'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { VoiceRoutes, improved, preferRed } = require('../public/voice-route.js');

test('voice prefers compatible RED without changing browser defaults or removing Opus', () => {
    const opus = { mimeType:'audio/opus', clockRate:48000, channels:2 };
    const red = { ...opus, mimeType:'audio/RED' };
    const dtmf = { ...opus, mimeType:'audio/telephone-event' };
    const codecs = Object.freeze([opus, dtmf, red]);
    const caps = { getCapabilities:kind => kind === 'audio' ? { codecs } : null };
    let selected;
    assert.equal(preferRed({ setCodecPreferences(list) { selected = list; } }, caps), true);
    assert.deepEqual(selected, [red, opus, dtmf]);
    assert.deepEqual(codecs, [opus, dtmf, red]);
    assert.equal(preferRed({ setCodecPreferences() { throw Error('unsupported'); } }, caps), false);
    for (const list of [[opus], [red], [opus, { ...red, channels:1 }], [opus, { ...red, clockRate:8000 }]]) {
        let touched = false;
        assert.equal(preferRed({ setCodecPreferences() { touched = true; } }, { getCapabilities:() => ({ codecs:list }) }), false);
        assert.equal(touched, false);
    }
});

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

test('severe loss starts with TURN over signaling even while the primary data channel is unavailable', () => {
    const peer = { id:'p', voiceRouteSignal:true, allIce:[{urls:'turn:relay.example.test'}] };
    const routes = new VoiceRoutes({ peers:new Map([['p',peer]]), canSignal:() => true }, () => []);
    const starts = [];
    routes.start = (p, mode, retry) => starts.push([p.id, mode, retry]);
    for (let i = 0; i < 6; i++) {
        routes.observe(peer, { ...sample(53, 286), path:'P2P 直连' }, 30000 + i * 2000);
    }
    assert.deepEqual(starts, [['p','relay','direct']]);
});

test('measured high-loss calls accept a clean moderate-delay route within the emergency limit', () => {
    const primary = { loss:53, rtt:286 };
    const local = { loss:0, rtt:413 }, remote = { loss:1, rtt:414 };
    assert.equal(improved(primary, local, remote), false);
    assert.equal(improved(primary, local, remote, true), true);
    assert.equal(improved(baseline, local, remote, true), false);
    assert.equal(improved(primary, local, { loss:6, rtt:320 }, true), false);
    assert.equal(improved(primary, local, { loss:0, rtt:451 }, true), false);
});

test('voice negotiation bypasses the primary media queue and retains the old data fallback', async () => {
    const { Conference } = require('../public/media.js');
    const call = new Conference({ socketFactory() {} });
    const outgoing = [], incoming = [];
    const id = crypto.randomUUID();
    const peer = { id:'p', voiceRouteSignal:true, voiceRouteCapable:true,
        channel:{ readyState:'open', send:data => outgoing.push(JSON.parse(data)) } };
    call.peers.set(peer.id, peer);
    call.socket = { connected:true, emit:(event, data) => outgoing.push({event,data}) };
    call.voiceRoutes.receive = async (p, payload) => incoming.push({p,payload});
    const job = { id };
    assert.equal(call.voiceRoutes.send(peer, job, 'end'), true);
    assert.equal(job.transport, 'signal');
    assert.equal(outgoing[0].event, 'relaySDP');
    await call.receiveDescription({ ...outgoing[0].data });
    assert.deepEqual(incoming, [{ p:peer, payload:{id, action:'end', type:'voice-route'} }]);
    assert.equal(peer.queue, undefined);

    call.socket.connected = false;
    assert.equal(call.voiceRoutes.send(peer, job, 'end'), true);
    assert.equal(job.transport, 'data');
    assert.deepEqual(outgoing.at(-1), { id, action:'end', type:'voice-route' });

    peer.voiceRouteSignal = false;
    call.socket.connected = true;
    assert.equal(call.voiceRoutes.send(peer, job, 'end'), true);
    assert.equal(job.transport, 'data');
    await call.receiveDescription({ ...outgoing[0].data });
    assert.equal(incoming.length, 1);
});

test('long-distance voice relief halves one-way loss, validates both sides and rolls back a bad trial',async()=>{
    const id='12345678-1234-4234-8234-123456789abc';
    function side(initiator,localResult,remoteResult,capable=true,loss=16){
        const sent=[],played=[];
        const job={id,initiator,localResult,remoteResult,input:{},pc:{connectionState:'connected',close(){}}};
        const peer={id:'p',voiceRouteCapable:true,voiceRouteSignal:true,voiceRouteRelief:capable,
            incoming:{voice:{}},voiceRoute:job,voiceLossWindows:[4000,2000,0].map(ms=>({at:Date.now()-ms,loss,rtt:299}))};
        const routes=new VoiceRoutes({peers:new Map([[peer.id,peer]]),emit(){},
            sendPeerData(_,msg){sent.push(msg);return true;},emitVoiceTrack(_,track){played.push(track);}},()=>[]);
        routes.sendVoice=async()=>{};
        return {routes,peer,job,sent,played};
    }
    const weak={loss:6.25,rtt:274}, clean={loss:0,rtt:274};
    for(const args of [[weak,clean,false],[weak,clean,true,12],[{loss:8.75,rtt:262},clean],
            [{loss:10,rtt:235},clean,true,24],[weak,{loss:4,rtt:274}],[{loss:4,rtt:320},clean]]){
        const t=side(true,...args);
        await t.routes.decide(t.peer,t.job);
        assert.equal(t.sent.at(-1).action,'end');
        assert.equal(t.played.length,0);
    }
    const a=side(true,weak,clean), b=side(false,clean,weak);
    await a.routes.decide(a.peer,a.job);
    const request=a.sent.at(-1);
    assert.deepEqual(request.relief,{loss:16,rtt:299});
    await b.routes.receive(b.peer,{...request,relief:{loss:4,rtt:299}});
    assert.equal(b.played.length,0);
    await b.routes.receive(b.peer,request);
    assert.equal(b.sent.at(-1).action,'activated');
    await a.routes.receive(a.peer,b.sent.at(-1));
    assert.ok(a.job.active && b.job.active);
    for(const t of [a,b]){
        assert.equal(t.played[0],t.job.input);
        const start=t.job.activatedAt+5000;
        for(let i=0;i<5;i++)t.routes.reviewActive(t.peer,t.job,sample(t===a?13:5,274),sample(t===a?16:0,299),start+i*2000);
        assert.equal(t.peer.voiceRoute,null);
        assert.equal(t.played.at(-1),t.peer.incoming.voice);
    }
});
