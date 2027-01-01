'use strict';
const assert=require('node:assert/strict');
const test=require('node:test');
const {Conference,cameraTier,KINDS}=require('../public/media.js');

test('legacy media positions stay fixed and camera is opt-in on both sides',async()=>{
    assert.deepEqual(KINDS,['voice','sound','screen','camera']);
    const c=new Conference({socketFactory:()=>{}});
    assert.equal(c.tracks.camera,null);
    const tx={track:null,async replaceTrack(track){this.track=track;}};
    const p={id:'viewer',tx:{camera:{sender:tx}},pc:{signalingState:'have-local-offer'}};
    c.peers.set(p.id,p);
    const camera={contentHint:''};
    await c.setTrack('camera',camera,{});
    assert.equal(tx.track,null);
    p.cameraCapable=true;
    await c.syncCamera(p);
    assert.equal(tx.track,camera);
    assert.equal(camera.contentHint,'motion');
    assert.equal(c.tracks.screen,null);
    await Promise.all([c.syncCamera(p),c.setTrack('camera',null)]);
    assert.equal(tx.track,null);
    delete p.tx.camera;
    await c.setTrack('camera',camera,{});
    assert.equal(tx.track,null);
});
test('camera backs off for outgoing loss, CPU or sharing without reacting to unrelated inbound loss',()=>{
    const sample={rttMs:40,availableMbps:8,media:[{direction:'receive',loss:24}]};
    assert.equal(cameraTier(sample,false),4);
    assert.equal(cameraTier(sample,true),2);
    assert.equal(cameraTier({...sample,availableMbps:1.2},true),0);
    assert.equal(cameraTier({...sample,media:[{direction:'send',limitation:'cpu'}]},false),1);
    for(const fresh of [true,false]){
        const media=[{direction:'send',remoteLoss:15,remoteLossFresh:fresh}];
        assert.equal(cameraTier({...sample,media},false),fresh?0:4);
    }
});
test('screen feedback excludes losses from the independent camera',async()=>{
    const c=new Conference({socketFactory:()=>{}});
    c.tracks.screen={getSettings:()=>({width:1280,height:720,frameRate:30})};
    let observed;
    const p={id:'p',tx:{},pc:{connectionState:'connected'},videoBudget:{
        bps:3000000,ceiling(){return this.bps;},update(sample){observed=sample.remoteLoss;}}};
    c.peers.set(p.id,p);
    const media=['camera','screen'].map((kind,i)=>({kind,direction:'send',width:1280,height:720,
        bitrate:150000,remoteLossFresh:true,remoteLoss:i?1:22}));
    await c.adaptVideo([{id:p.id,rttMs:70,availableMbps:3,protocol:'udp',media}]);
    assert.equal(observed,1);
});
