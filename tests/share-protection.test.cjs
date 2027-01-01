'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {Playback, SendPolicy} = require('../public/share-protection.js');
const {VideoBudget, Conference} = require('../public/media.js');

function receivers() {
    return Object.fromEntries(['screen','sound','voice'].map(k=>[k,{receiver:{jitterBufferTarget:null}}]));
}
const video = {kind:'screen',direction:'receive',lossMeasured:true,intervalPackets:120,loss:6,bitrate:120000};
test('a sustained impairment extends only the media pair, then walks down gradually',()=>{
    const play=new Playback(), tx=receivers();
    let now=0;
    const tick=(data={})=>play.observe(tx,{...video,...data},now+=2000,false);
    assert.equal(tick(),null);
    assert.equal(tick({loss:0}),null);
    assert.equal(tick({intervalPackets:2}),null);
    assert.equal(tick(),null);
    assert.equal(tick(),200);
    assert.equal(tx.sound.receiver.jitterBufferTarget,200);
    assert.equal(tx.voice.receiver.jitterBufferTarget,null);
    for(const target of [400,800]) {
        const jitterMs=target===400?115:200;
        tick({jitterMs,freezeMs:550});
        assert.equal(tick({jitterMs,freezeMs:550}),target);
    }
    for (const target of [400,200,100,null]){
        tick({loss:0});tick({loss:0});assert.equal(tick({loss:0}),target);
    }
    for (let i=0;i<5;i++)assert.equal(tick({loss:0,freezeMs:3500}),null,'still desktop alone cannot add latency');
});
test('shared sound caps extreme buffering and turning it on backs off immediately',()=>{
    const play=new Playback(), tx=receivers(), bad={...video,freezeMs:800,jitterMs:210};
    play.observe(tx,bad,1000,false);
    assert.equal(play.observe(tx,bad,3000,false),800);
    assert.equal(play.observe(tx,bad,5000,true),400);
    assert.equal(play.observe(tx,bad,7000,true),400);
    assert.equal(tx.sound.receiver.jitterBufferTarget,400);
    assert.equal(tx.screen.receiver.jitterBufferTarget,400);
});
test('abandoning a view or operating a remote PC cancels latency without waiting for another good window',()=>{
    const c=new Conference({socketFactory:()=>{}}), peer={tx:receivers()};
    c.peers.set('p',peer);
    const row={state:'connected',media:[video]};
    for (const [watching,control] of [[true,true],[false,false]]) {
        c.updatePlayback(peer,row,true,false,2000);
        c.updatePlayback(peer,row,true,false,4000);
        assert.equal(peer.tx.screen.receiver.jitterBufferTarget,200);
        c.updatePlayback(peer,row,watching,control,4100);
        assert.equal(peer.tx.screen.receiver.jitterBufferTarget,null);
        assert.equal(peer.tx.sound.receiver.jitterBufferTarget,null);
    }
});
test('an unsupported audio buffer API leaves both receivers on native defaults',()=>{
    const tx=receivers(), play=new Playback();
    Object.defineProperty(tx.sound.receiver,'jitterBufferTarget',{set(){throw Error('unsupported');}});
    play.observe(tx,video,1000);
    assert.equal(play.observe(tx,video,3000),null);
    assert.equal(tx.screen.receiver.jitterBufferTarget,null);
});
test('sound limit reacts to sustained pressure and recovers later, with a separate decision per viewer',()=>{
    const p=new SendPolicy(), other=new SendPolicy();
    let now=0;
    const step=mbps=>{p.observe({now:now+=2000,mbps,sound:true,loss:0,rtt:50,outgoing:{}});return p.sound;};
    assert.equal(step(.4),256000);
    assert.equal(step(.4),64000);
    assert.equal(step(.58),64000);
    step(.4);step(.8);step(.8);
    assert.equal(step(.8),96000);
    step(2.6);step(2.6);
    assert.equal(step(2.6),256000);
    assert.equal(other.sound,256000);
});
test('video repair requires sustained fresh video loss and capacity, respects explicit codecs and cools down',()=>{
    const p=new SendPolicy();
    let now=0;
    const step=(extra={})=>p.observe({now:now+=2000,mbps:5,rtt:100,auto:true,loss:8,outgoing:{bitrate:1600000},...extra});
    for (const opt of [{mbps:.6},{auto:false},{loss:undefined},{outgoing:{limitation:'cpu',bitrate:600000}}]){
        step(opt);step(opt);step(opt);assert.equal(p.protect,false);
    }
    step();step();assert.equal(p.protect,false);step();assert.equal(p.protect,true);
    const codecs=['H264','VP8','rtx','red','ulpfec'].map(v=>({mimeType:'video/'+v}));
    assert.equal(p.codec({codecs},'auto'),codecs[1]);
    p.override=true;
    step({mbps:.4});step({mbps:.4});
    assert.equal(p.codec({codecs},'auto'),codecs[0]);
    step();step();step();assert.equal(p.protect,false);
    p.reset();step();step();step();
    assert.equal(p.codec({codecs:codecs.slice(0,3)},'auto'),codecs[0]);
    assert.equal(p.protect,false);
});
test('an unsupported codec switch retries the existing encoding and still applies the requested rate',async()=>{
    const c=new Conference({socketFactory:()=>{}}), policy=new SendPolicy();
    const track={getSettings:()=>({width:1280,height:720,frameRate:30})};
    c.tracks.screen=track;
    const applied=[];
    const sender={track,getParameters:()=>({encodings:[{}],codecs:['H264','rtx','red','VP8','ulpfec'].map(v=>({mimeType:'video/'+v}))}),
        async setParameters(p){applied.push(p);if(p.encodings[0].codec)throw Error('unsupported');}};
    const peer={id:'a',sendPolicy:policy,videoBudget:new VideoBudget(),tx:{screen:{sender}},pc:{signalingState:'stable'}};
    c.peers.set('a',peer);policy.protect=true;
    await c.applySenderQuality(peer,'screen');
    assert.equal(applied.length,2);
    assert.equal(applied[1].encodings[0].maxBitrate,8000000);
    assert.equal(policy.blocked,true);
});
test('a starved screen can recover with fresh receiver progress and jittery RTT, never on freezes or missing estimates',()=>{
    const tick=(b,t,o={})=>b.update({availableMbps:.4,audioReserve:160000,rttMs:96,receiverProgress:true,
        remoteLoss:0,sentVideoBps:33000,...o},12000000,t);
    for(const opt of [{},{receiverProgress:false},{availableMbps:null},{remoteLoss:10},{rttMs:450}]){
        const b=new VideoBudget();b.bps=50000;
        tick(b,0,{rttMs:45,receiverProgress:false});
        for(const t of [2000,4000,6000])tick(b,t,opt);
        assert.equal(b.bps,Object.keys(opt).length?50000:150000);
    }
});

test('small video samples use packet weights and expire, without delaying the microphone',()=>{
    const play=new Playback(), tx=receivers();
    let now=0;
    function tick(intervalPackets,loss,more={}){
        const v={...video,intervalPackets,loss,...more};
        const target=play.observe(tx,v,now+=2000,true,299);
        return [v.windowLoss,target];
    }
    assert.deepEqual(tick(6,50),[undefined,null]);
    assert.deepEqual(tick(24,0),[10,null]);
    assert.deepEqual(tick(10,10),[10,400]);
    assert.equal(tx.voice.receiver.jitterBufferTarget,null);
    assert.equal(tx.sound.receiver.jitterBufferTarget,400);
    assert.deepEqual(tick(1,0,{lossMeasured:false}),[undefined,400]);
    assert.deepEqual(tick(1,0),[100/35,400]);
    now+=8000;
    assert.deepEqual(tick(22,0),[undefined,null]);
    for(let i=0;i<5;i++)assert.deepEqual(tick(120,0,{freezeMs:700}),[0,null]);
    tick(12,0,{freezeMs:520,nack:1});
    assert.equal(tick(12,0,{freezeMs:520,nack:1})[1],400);
    for(let i=0;i<9;i++)tick(60,0);
    assert.equal(tx.screen.receiver.jitterBufferTarget,null);
});
test('long-path rescue needs fresh delivery trouble, spare capacity and steady delay',()=>{
    const p=new SendPolicy();
    let now=0;
    const step=(extra={})=>p.observe({now:now+=2000,mbps:.46,rtt:299,auto:true,sound:true,
        voiceReserve:64000,loss:12,outgoing:{bitrate:45000},feedback:{height:180,fps:7,freezeMs:600},...extra});
    for(const opt of [{feedback:null},{feedback:{height:1080,fps:30,freezeMs:0}},{mbps:.2},{loss:28},
            {outgoing:{bitrate:45000,limitation:'cpu'}}]){
        for(let i=0;i<5;i++)step(opt);
        assert.equal(p.rescue,false);
        assert.equal(p.protect,false);
    }
    for(let i=0;i<6;i++)step({auto:false});
    assert.equal(p.protect,false);
    for(let i=0;i<3;i++)step();
    assert.equal(p.protect,true);
    step({rtt:385});
    assert.equal(p.rescue,false);
    step({mbps:.2});
    assert.equal(p.protect,false);
    for(let i=0;i<6;i++)step();
    assert.equal(p.rescue,true);
    for(let i=0;i<6;i++)step({feedback:null,loss:undefined});
    assert.equal(p.rescue,false);
    for(let i=0;i<5;i++)step();
    assert.equal(p.rescue,true);
    for(let i=0;i<5;i++)step({loss:0});
    assert.equal(p.rescue,false);
});
test('repair requests can reveal a stalled moving screen after retransmission hides losses',()=>{
    for(const [captureFps,nack,expected] of [[15,2,true],[1,2,false],[15,0,false]]){
        const p=new SendPolicy();
        for(let i=1;i<=6;i++)p.observe({now:i*2000,mbps:.46,rtt:299,auto:true,sound:true,
            voiceReserve:64000,loss:1,outgoing:{bitrate:45000,captureFps,nack:i%2?nack:0},
            feedback:{height:180,fps:2,freezeMs:0}});
        assert.equal(p.rescue,expected);
        assert.equal(p.protect,expected);
    }
});
test('a pinned sender recovers in bounded steps for only the affected viewer',async()=>{
    const c=new Conference({socketFactory:()=>{}});
    const p={id:'a',tx:{},pc:{connectionState:'connected'},screenFeedback:true,videoBudget:new VideoBudget()};
    p.videoBudget.bps=50000;
    c.peers.set(p.id,p);
    c.tracks.sound=c.tracks.voice={enabled:true};
    c.tracks.screen={getSettings:()=>({width:1920,height:1080,frameRate:60})};
    const row={id:'a',protocol:'udp',rttMs:299,availableMbps:.46,media:[
        {kind:'screen',direction:'send',width:320,height:180,bitrate:45000},
        {kind:'voice',direction:'send',bitrate:64000},{kind:'sound',direction:'send',bitrate:30000}]};
    for(let i=0;i<7;i++){
        p.delivered={fps:7,height:180,at:Date.now(),loss:12,freezeMs:600};
        await c.adaptVideo([row]);
        if(i<3)assert.equal(p.videoBudget.bps,50000);
    }
    assert.equal(row.repairRequested,true);
    assert.equal(row.videoBudgetReason,'long-loss');
    assert.ok(row.videoCeilingMbps>=.15 && row.videoCeilingMbps<=.192);
    assert.deepEqual([row.videoTargetHeight,row.videoTargetFps],[360,15]);
    p.videoBudget.bps=135000;
    assert.equal(c.encodingQuality(p).height,270);
    p.videoBudget.bps=110000;
    assert.equal(c.encodingQuality(p).height,180);
    p.videoBudget.bps=150000;
    c.quality={...c.quality,mode:'motion'};
    assert.equal(c.encodingQuality(p).degradation,'maintain-framerate');
    c.quality={...c.quality,mode:'balanced'};
    row.rttMs=399;
    await c.adaptVideo([row]);
    assert.equal(p.sendPolicy.rescue,false);
    assert.equal(c.encodingQuality(p).degradation,'maintain-framerate');
});
test('the video recovery floor never borrows audio, stale estimates or queue headroom',()=>{
    for(const extra of [{availableMbps:null},{rttMs:390},{longLoss:2},{remoteLoss:30},{audioReserve:340000},{sentVideoBps:250000}]){
        const b=new VideoBudget();
        b.bps=50000;
        const sample={availableMbps:.46,rttMs:299,remoteLoss:12,audioReserve:128000,sentVideoBps:45000};
        b.update(sample,12000000,2000);
        b.update(sample,12000000,4000);
        assert.equal(b.update({...sample,longLoss:3,...extra},12000000,6000),50000);
    }
});
