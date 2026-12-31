'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createProbe,summarize}=require('../desktop/network-probe.cjs');
const {clean,describe,verdict,Monitor}=require('../public/network-health.js');
const diagnostic=require('../public/diagnostics.js');
const good={kind:'ethernet',count:12,missed:0,ms:1,peak:3};
const weak={kind:'wifi',count:12,missed:3,bars:2,ms:10,peak:77};

test('gateway metrics use only replies for latency, ignore invalid radio measurements and suppress no-response attribution',()=>{
    const wifi={kind:'wifi',bars:6};
    assert.deepEqual(summarize([3,null,8,4],wifi),{kind:'wifi',count:4,missed:1,ms:4,peak:8});
    const blocked=summarize(Array(15).fill(null),wifi);
    assert.match(describe(blocked),/未响应/);
    assert.doesNotMatch(describe(blocked),/100%/);
    assert.match(verdict(good,blocked,true),/无法定位/);
    assert.match(verdict(good,undefined,true),/无法定位/);
    assert.match(verdict(good,{...good,missed:1},true),/无法定位/);
    assert.match(verdict(good,weak,true),/对方到路由器/);
    assert.match(verdict(weak,good,true),/你到路由器/);
    assert.match(verdict(good,good,true),/可能在外网/);
    assert.equal(verdict(good,good,false),'');
    assert.match(verdict(good,{...weak,missed:0},true),/仍需确认/);
});

test('network logs use bounded metrics with no peer names, IP, SSID, adapter or raw route',()=>{
    const hostile={...weak,ssid:'test',ip:'192.0.2.1',mac:'test',name:'test'};
    assert.deepEqual(clean(hostile),weak);
    for (const bad of [{kind:'test'},{missed:13},{count:55},{ms:-1},{peak:9},{ms:Infinity},{count:2.5}]) {
        assert.equal(clean({...weak,...bad}),undefined);
    }
    const record=diagnostic.clean({area:'peer',event:'quality',voice:{receiveLossPct:14,concealedPct:1.82},
        localLan:good,remoteLan:hostile});
    assert.deepEqual(record.remoteLan,weak);
    assert.deepEqual(record.localLan,good);
    assert.equal(record.voice.concealedPct,1.82);
});

test('gateway reader shares one worker, resets samples on interface change, ignores late responses and stops',()=>{
    let push, stopped=0, ticks=0, spawned=0;
    const reader=createProbe(cb=>{
        push=cb;spawned++;
        return {tick:()=>ticks++,stop:()=>stopped++};
    });
    assert.equal(reader.read(false),null);
    assert.equal(spawned,0);
    reader.read(true);
    for (let i=0;i<17;i++) push({kind:'wifi',ms:4,bars:3});
    assert.equal(reader.read(true).count,15);
    assert.equal(ticks,1);
    push({kind:'ethernet',reset:true,ms:0});
    assert.deepEqual(reader.read(true),{kind:'ethernet',count:1,missed:0,ms:0,peak:0});
    reader.stop();
    push({kind:'wifi',ms:1});
    assert.equal(reader.read(true),null);
    reader.read(false);
    assert.equal(stopped,2);
});

test('only opt-in peers get summaries, never trigger probes by message, and stale or disconnected data expires',async()=>{
    const peer={lanCapable:true,channel:{bufferedAmount:0}}, old={channel:{bufferedAmount:0}};
    const sent=[],reads=[];
    const call={peers:new Map([['a',peer],['b',old]]),sendPeerData(id,msg){sent.push({id,msg});return true;}};
    const monitor=new Monitor(call,async active=>{reads.push(active);return {...good,ssid:'test'};});
    const now=Date.now();
    const row=id=>({id,state:'connected',media:[{kind:'voice',loss:14,lossMeasured:true}]});
    monitor.receive(peer,{...good,name:'bad'},now);
    monitor.receive(old,weak,now);
    assert.equal(reads.length,0);
    const first=[row('a'),row('b')];
    monitor.sample(first,now);
    assert.equal(first[0].lanWarning,'');
    assert.equal(first[1].remoteLan,undefined);
    await new Promise(resolve=>setImmediate(resolve));
    const next=[row('a'),row('b')];
    monitor.sample(next,now+2000);
    assert.deepEqual(sent,[{id:'a',msg:{type:'lan-summary',summary:good}}]);
    assert.deepEqual(next[0].remoteLan,good);
    assert.match(next[0].lanWarning,/外网/);
    const expired=row('a');
    monitor.sample([expired],now+13000);
    assert.equal(expired.remoteLan,undefined);
    monitor.sample([]);
    assert.equal(reads.at(-1),false);
    assert.equal(monitor.record(peer).remote,undefined);
});
