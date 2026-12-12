'use strict';
const{test}=require('node:test'),assert=require('node:assert/strict');const{Conference}=require('../public/media.js');
function fixture({polite=false,ice='checking',state='stable'}={}){
    const call=new Conference({socketFactory:()=>{}});let configured=null,offers=0,restarts=0;
    const p={id:'peer',polite,allIce:[{urls:'turn:relay.example:3478',username:'u',credential:'c'}],wantsIceRestart:false,makingOffer:false,pc:{connectionState:'connecting',iceConnectionState:ice,signalingState:state,getConfiguration:()=>({iceServers:[]}),setConfiguration:c=>configured=c,restartIce:()=>restarts++}};
    call.peers.set(p.id,p);call.socket={connected:true};call.negotiate=async()=>offers++;
    return{call,p,get:()=>({configured,offers,restarts})};
}
test('failed direct path enables TURN and restarts ICE only on the offerer',async()=>{const f=fixture();await f.call.enableRelayFallback(f.p);assert.equal(f.get().configured.iceServers[0].urls,'turn:relay.example:3478');assert.equal(f.get().offers,1);assert.equal(f.get().restarts,1);});
test('an established direct path never restarts or enables relay',async()=>{const f=fixture({ice:'connected'});await f.call.enableRelayFallback(f.p);assert.equal(f.get().configured,null);assert.equal(f.get().offers,0);});
test('responder accepts relay configuration without competing offers',async()=>{const f=fixture({polite:true});await f.call.enableRelayFallback(f.p);assert.ok(f.get().configured);assert.equal(f.get().offers,0);});
test('ICE restart waits for the outstanding answer to finish',async()=>{const f=fixture({state:'have-local-offer'});await f.call.enableRelayFallback(f.p);assert.equal(f.get().offers,0);assert.equal(f.p.wantsIceRestart,true);f.p.pc.signalingState='stable';await f.call.restartForRelay(f.p);assert.equal(f.get().offers,1);});

test('poor-route recovery ignores isolated loss, idle shares and high RTT alone and limits repeat attempts', async () => {
    const f = fixture({ice:'connected'});
    f.p.pc.connectionState = 'connected';
    let now = 100000;
    const tick = async (loss, bitrate = 24000) => {
        now += 2000;
        await f.call.checkScreenRoute(f.p, {rttMs:466, media:[
            {kind:'screen', direction:'receive', lossMeasured:true, loss, bitrate},
        ]}, now);
    };
    for (let i=0; i<30; i++) await tick(i%6===0 ? 15 : 0);
    for (let i=0; i<30; i++) await tick(12, 0);
    assert.equal(f.get().restarts, 0);
    for (let i=0; i<12; i++) await tick(12);
    assert.equal(f.get().restarts, 1);
    for (let i=0; i<60; i++) await tick(12);
    assert.equal(f.get().restarts, 1);
});

test('low latency does not hide persistent screen loss or freezes backed by network evidence',async()=>{
    for(const metrics of [{loss:9},{loss:5,fps:9},{loss:2,freezeMs:520},{loss:0,freezeMs:510,jitterMs:75}]){
        const f=fixture({ice:'connected'});
        f.p.pc.connectionState='connected';
        const screen={kind:'screen',direction:'receive',bitrate:580000,intervalPackets:90,
            lossMeasured:true,fps:30,freezeMs:0,...metrics};
        for(let i=0;i<40;i++)await f.call.checkScreenRoute(f.p,{rttMs:42,media:[screen]},i*2000);
        assert.equal(f.get().restarts,1);
    }
});

test('quiet desktop, local freezes, missing data and tiny samples cannot force route probing',async()=>{
    const f=fixture({ice:'connected'});
    f.p.pc.connectionState='connected';
    for(const metrics of [{fps:2},{freezeMs:720},{loss:100,intervalPackets:2},{loss:10,lossMeasured:false}]){
        const screen={kind:'screen',direction:'receive',bitrate:160000,intervalPackets:80,
            lossMeasured:true,loss:0,fps:30,freezeMs:0,...metrics};
        for(let i=0;i<24;i++)await f.call.checkScreenRoute(f.p,{rttMs:44,media:[screen]},i*2000);
    }
    assert.equal(f.get().restarts,0);
});
