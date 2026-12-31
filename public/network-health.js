(function (root, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.FriendsNetworkHealth = api;
})(typeof window === 'object' ? window : globalThis, function () {
    'use strict';
    const valid = (n, max) => Number.isInteger(n) && n >= 0 && n <= max;
    const kinds = new Map([['wifi','Wi-Fi'],['ethernet','有线'],['unknown','网络']]);
    // The same whitelist protects IPC, peer messages and exported diagnostics.
    function clean(value) {
        if (!value || !kinds.has(value.kind) || !valid(value.count,15) || !valid(value.missed,value.count)) return;
        const {kind,count,missed} = value;
        const out = {kind,count,missed};
        if (count > missed) {
            if (!valid(value.ms,3000) || !valid(value.peak,3000) || value.peak < value.ms) return;
            out.ms = value.ms;
            out.peak = value.peak;
        }
        if (kind === 'wifi' && valid(value.bars,5)) out.bars = value.bars;
        return out;
    }

    function state(x) {
        if (!x?.count || x.missed === x.count) return 'unknown';
        if (x.count < 6) return 'waiting';
        if (x.missed >= 2 || x.ms >= 35) return 'suspect';
        if (x.missed || x.peak >= 60 || x.ms >= 15 || x.bars <= 2) return 'uncertain';
        return 'clear';
    }

    function describe(x, missing) {
        if (!x) return missing;
        const type = kinds.get(x.kind) + (x.kind === 'wifi' ?
            (x.bars === undefined ? ' · 信号未知' : ' · 信号 '+x.bars+'/5 格') : '');
        if (!x.count) return '无法识别本地网关';
        if (x.missed === x.count) return type + (x.count < 6 ? ' · 正在检测路由器' : ' · 路由器未响应，无法判断丢包');
        return type+' · 到路由器 '+(x.ms===0?'<1':x.ms)+' ms · 超时 '+x.missed+'/'+x.count+
            (x.missed && x.count>=6 ? '（'+Math.round(x.missed*100/x.count)+'%）':'')+
            (x.peak >= 35 ? ' · 峰值 '+x.peak+' ms' : '');
    }

    function verdict(local, remote, impaired) {
        const a = state(local), b = state(remote);
        if (a==='suspect' || b==='suspect') {
            const who = a===b ? '双方' : a==='suspect' ? '你' : '对方';
            return who+'到路由器的检测不稳定'+(impaired ? '，可能影响语音' : '，暂未确认影响语音');
        }
        if (!impaired) return '';
        if (a==='clear' && b==='clear') return '两端到路由器暂时正常，丢包可能在外网或通话线路上';
        if (local?.bars <= 2 || remote?.bars <= 2) {
            const who = local?.bars <= 2 ? (remote?.bars <= 2 ? '双方' : '你这边') : '对方';
            return who+' Wi-Fi 信号偏弱，仍需确认丢包位置';
        }
        if (a==='waiting' || b==='waiting') return '语音持续丢包，正在采样';
        return '语音持续丢包，暂时无法定位到哪一段';
    }

    class Monitor {
        constructor(call, probe) {
            this.call = call;
            this.probe = probe;
            this.epoch = 0;
            this.byPeer = new WeakMap();
        }
        stop() {
            if (!this.active) return;
            this.epoch++;
            this.local = this.active = this.pending = undefined;
            this.byPeer = new WeakMap();
            if (this.probe) void this.probe(false).catch(()=>{});
        }
        record(peer) {
            if (!this.byPeer.has(peer)) this.byPeer.set(peer,{history:[]});
            return this.byPeer.get(peer);
        }
        receive(peer, data, now = Date.now()) {
            if (!peer.lanCapable) return;
            const result = clean(data);
            if (result) this.record(peer).remote = {result, at:now};
        }
        sample(rows, now = Date.now()) {
            const connected = rows.filter(row=>row.state==='connected' && this.call.peers.has(row.id));
            for (const row of rows) {
                if (row.state!=='connected' && this.call.peers.has(row.id)) this.byPeer.delete(this.call.peers.get(row.id));
            }
            if (!connected.length) return this.stop();
            this.active = true;
            if (this.probe && !this.pending) {
                const epoch = this.epoch;
                this.pending = true;
                // Never put OS or IPC latency on the WebRTC adaptation path.
                void this.probe(true).then(value=>{
                    if (epoch===this.epoch) this.local = {result:clean(value),at:Date.now()};
                }).catch(()=>{}).finally(()=>{ if (epoch===this.epoch) this.pending=false; });
            }
            for (const row of connected) {
                const peer = this.call.peers.get(row.id);
                const data = this.record(peer);
                const fresh = entry => entry && now-entry.at < 12000 && now>=entry.at ? entry.result : undefined;
                row.localLan = fresh(this.local);
                row.remoteLan = fresh(data.remote);
                if (row.localLan && peer.lanCapable && (!data.sent || now-data.sent>=3900) &&
                    peer.channel?.bufferedAmount < 16384 &&
                    this.call.sendPeerData(row.id,{type:'lan-summary',summary:row.localLan})) data.sent = now;
                const voice = row.media.filter(m=>m.kind==='voice');
                const loss = Math.max(0,...voice.map(m=>m.lossMeasured ? m.loss : m.remoteLossFresh ? m.remoteLoss : 0));
                data.history = data.history.filter(t=>now-t<10000);
                if (loss>=5) data.history.push(now);
                row.lanWarning = verdict(row.localLan,row.remoteLan,data.history.length>=2);
            }
        }
    }

    return {clean, describe, verdict, Monitor};
});
