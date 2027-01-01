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
