/* Voice route recovery keeps the room's original peer connection online. */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.FriendsVoiceRoute = factory();
})(typeof window === 'object' ? window : globalThis, function () {
    'use strict';
    const packetCount = 160;
    const intervalMs = 35;
    const maxProbeMs = 24000;
    const cooldownMs = 150000;
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
    const sampleLoss = sample => {
        const inbound = sample.media.find(row => row.kind === 'voice' && row.direction === 'receive');
        return inbound?.lossMeasured && (inbound.bitrate > 0 || inbound.loss > 0) ? inbound.loss : null;
    };
    const validResult = data => Number.isFinite(data?.loss) && data.loss >= 0 && data.loss <= 100
        && Number.isFinite(data.rtt) && data.rtt >= 0 && data.rtt <= 3000;
    const improved = (primary, local, remote) => validResult(local) && validResult(remote)
        && Math.max(local.loss, remote.loss) <= 3
        && primary.loss - local.loss >= 4
        && Math.max(local.rtt, remote.rtt) <= Math.min(220, Math.max(125, primary.rtt + 90));
    const validSdp = (sdp, type) => typeof sdp === 'string' && sdp.length < 9250
        && sdp.startsWith('v=0') && sdp.split(/\r?\n/).filter(line => line.startsWith('m='))
            .map(line => line.slice(2).split(' ')[0]).join(',') === 'audio,application' && ['offer','answer'].includes(type);

    // Wait for local candidates so the two offers fit on the existing reliable channel.
    function gathered(pc) {
        if (pc.iceGatheringState === 'complete') return Promise.resolve();
        return new Promise(resolve => {
            const finish = () => {
                clearTimeout(timer);
                pc.removeEventListener('icegatheringstatechange', check);
                resolve();
            };
            const check = () => { if (pc.iceGatheringState === 'complete') finish(); };
            const timer = setTimeout(finish, 5500);
            pc.addEventListener('icegatheringstatechange', check);
            check();
        });
    }

    class VoiceRoutes {
        constructor(call, directIceServers) {
            this.call = call;
            this.directIceServers = directIceServers;
        }
        send(peer, job, action, values = {}) {
            return this.call.sendPeerData(peer.id, { type:'voice-route', id:job.id, action, ...values });
        }
        current(peer, job) {
            return this.call.peers.get(peer.id) === peer && peer.voiceRoute === job;
        }
        status(peer, phase, detail = {}) {
            peer.voiceRouteStatus = { phase, ...detail };
            this.call.emit('voice-route-state', { id:peer.id, phase });
        }
        observe(peer, sample, now) {
            if (!peer.voiceRouteCapable || peer.retiring || sample.state !== 'connected' || peer.channel?.readyState !== 'open') return;
            const loss = sampleLoss(sample);
            const windows = peer.voiceLossWindows ||= [];
            if (loss === null || !Number.isFinite(sample.rttMs)) {
                windows.length = 0;
                return;
            }
            if (windows.length && now - windows.at(-1).at > 5000) windows.length = 0;
            windows.push({ at:now, loss, rtt:sample.rttMs });
            if (windows.length > 6) windows.shift();
            if (peer.voiceRoute?.active && peer.voiceRoute.initiator && now - peer.voiceRoute.activatedAt >= 18000
                && windows.length === 6 && windows.every(row => row.loss <= 2 && row.rtt <= Math.max(150, peer.voiceRoute.localResult.rtt + 40))) {
                this.end(peer, 'direct-restored');
                return;
            }
            if (peer.voiceRoute || now < (peer.nextVoiceProbe || 0) || windows.length < 6
                || now - windows[0].at < 8500 || windows.filter(row => row.loss >= 7).length < 5) return;
            peer.nextVoiceProbe = now + cooldownMs;
            this.start(peer, 'direct').catch(() => this.failed(peer));
        }
        reviewActive(peer, job, alternative, primary, now) {
            if (now - job.activatedAt < 4000) return true;
            const originalLoss = sampleLoss(primary);
            const backupLoss = sampleLoss(alternative);
            const samples = job.afterSwitch ||= [];
            if (originalLoss === null || backupLoss === null) { samples.length = 0; return true; }
            if (samples.length && now - samples.at(-1).at > 5000) samples.length = 0;
            const delayRaised = Number.isFinite(alternative.rttMs) && alternative.rttMs >= Math.max(280, primary.rttMs + 120);
            samples.push({ at:now, worse:delayRaised || backupLoss >= 6 && backupLoss >= originalLoss - 2 });
            if (samples.length > 5) samples.shift();
            if (samples.length < 5 || now - samples[0].at < 6500 || samples.filter(row => row.worse).length < 4) return true;
            this.end(peer, 'returned');
            return false;
        }
        iceServers(peer, mode) {
            const servers = Array.isArray(peer.allIce) ? peer.allIce : [];
            if (mode === 'direct') return this.directIceServers(servers);
            return servers.flatMap(server => {
                const urls = [server.urls].flat().filter(url => typeof url === 'string' && /^turns?:/i.test(url));
                return urls.length ? [{ ...server, urls }] : [];
            });
        }
        create(peer, id, mode, initiator) {
            const servers = this.iceServers(peer, mode);
            if (mode === 'relay' && !servers.length) return null;
            const pc = new RTCPeerConnection({
                iceServers:servers, iceTransportPolicy:mode === 'relay' ? 'relay' : 'all', bundlePolicy:'max-bundle',
            });
            const job = { id, mode, initiator, pc, received:new Set(), echoes:new Set(), sentTimes:new Map(), rtts:[],
                input:null, channel:null, active:false, activationPending:false };
            peer.voiceRoute = job;
            job.deadline = setTimeout(() => this.failed(peer, job), maxProbeMs);
            pc.ontrack = ({ track }) => {
                if (track.kind === 'audio' && this.current(peer, job)) job.input = new MediaStream([track]);
            };
            pc.ondatachannel = ({ channel }) => {
                if (!initiator && channel.label === 'voice-route-probe' && this.current(peer, job) && !job.channel) {
                    this.attachProbe(peer, job, channel);
                } else channel.close();
            };
            pc.onconnectionstatechange = () => {
                if (!this.current(peer, job)) return;
                clearTimeout(job.disconnectTimer);
                if (pc.connectionState === 'failed' || pc.connectionState === 'closed') this.failed(peer, job);
                if (pc.connectionState === 'disconnected' && job.active) {
                    job.disconnectTimer = setTimeout(() => this.failed(peer, job), 2400);
                }
            };
            this.status(peer, 'checking', { mode });
            return job;
        }
        async start(peer, mode) {
            if (this.call.peers.get(peer.id) !== peer || peer.voiceRoute || peer.retiring || peer.channel?.readyState !== 'open') return;
            const job = this.create(peer, crypto.randomUUID(), mode, true);
            if (!job) { this.status(peer, 'unchanged'); return; }
            try {
                job.transceiver = job.pc.addTransceiver('audio', { direction:'sendrecv' });
                this.attachProbe(peer, job, job.pc.createDataChannel('voice-route-probe', { ordered:false, maxRetransmits:0 }));
                await job.pc.setLocalDescription(await job.pc.createOffer());
                await gathered(job.pc);
                if (this.current(peer, job) && !this.send(peer, job, 'offer', { mode, sdp:job.pc.localDescription.sdp })) this.failed(peer, job);
            } catch {
                this.failed(peer, job);
            }
        }
        attachProbe(peer, job, channel) {
            job.channel = channel;
            channel.onmessage = ({ data }) => {
                if (!this.current(peer, job) || job.localResult || typeof data !== 'string' || data.length > 136) return;
                const match = /^([pe])(\d{1,3})(?:\.[x]{80})?$/.exec(data);
                const index = Number(match?.[2]);
                if (!Number.isInteger(index) || index < 0 || index >= packetCount) return;
                if (match[1] === 'p') {
                    if (job.received.has(index)) return;
                    job.received.add(index);
                    if (index % 8 === 0 && channel.readyState === 'open') {
                        try { channel.send('e' + index); } catch {}
                    }
                } else {
                    const sentAt = job.sentTimes.get(index);
                    if (sentAt === undefined || job.echoes.has(index)) return;
                    job.echoes.add(index);
                    job.rtts.push(performance.now() - sentAt);
                }
            };
            let probing = false;
            const probe = async () => {
                if (probing) return;
                probing = true;
                try {
                    for (let index = 0; index < packetCount; index++) {
                        if (!this.current(peer, job) || channel.readyState !== 'open') return;
                        if (channel.bufferedAmount < 12000) {
                            if (index % 8 === 0) job.sentTimes.set(index, performance.now());
                            channel.send('p' + index + '.' + 'x'.repeat(80));
                        }
                        await wait(intervalMs);
                    }
                    // Let the last packets and acknowledgements arrive before counting drops.
                    await wait(850);
                    if (!this.current(peer, job)) return;
                    job.localResult = {
                        loss: (packetCount - job.received.size) / packetCount * 100,
                        rtt: job.rtts.length >= 8 ? median(job.rtts) : 3000,
                    };
                    if (!this.send(peer, job, 'result', { result:job.localResult })) { this.failed(peer, job); return; }
                    await this.decide(peer, job);
                } catch {
                    this.failed(peer, job);
                }
            };
            channel.onopen = () => { void probe(); };
            if (channel.readyState === 'open') void probe();
        }
        async receive(peer, message) {
            if (!peer.voiceRouteCapable || peer.retiring || typeof message.id !== 'string'
                || !/^[a-f0-9-]{36}$/.test(message.id)) return;
            let job = peer.voiceRoute;
            if (message.action === 'offer') {
                if (!validSdp(message.sdp, 'offer') || !['direct','relay'].includes(message.mode)) return;
                if (job?.active || job?.activationPending || job?.id === message.id) return;
                if (job && (!job.initiator || job.id < message.id)) return;
                // Allow one relay retry after a direct offer, without accepting repeated probes.
                const now = Date.now();
                if (!job && now < (peer.nextIncomingVoiceProbe || 0)) {
                    if (message.mode !== 'relay' || now >= (peer.incomingRelayUntil || 0)) return;
                    peer.incomingRelayUntil = 0;
                } else {
                    peer.nextIncomingVoiceProbe = now + cooldownMs;
                    peer.incomingRelayUntil = message.mode === 'direct' ? now + 42000 : 0;
                }
                if (job) this.end(peer, 'superseded', true);
                job = this.create(peer, message.id, message.mode, false);
                if (!job) return;
                try {
                    await job.pc.setRemoteDescription({ type:'offer', sdp:message.sdp });
                    job.transceiver = job.pc.getTransceivers()[0];
                    job.transceiver.direction = 'sendrecv';
                    await job.pc.setLocalDescription(await job.pc.createAnswer());
                    await gathered(job.pc);
                    if (this.current(peer, job) && !this.send(peer, job, 'answer', { sdp:job.pc.localDescription.sdp })) this.failed(peer, job);
                } catch {
                    this.failed(peer, job);
                }
                return;
            }
            if (!job || job.id !== message.id || !this.current(peer, job)) return;
            try {
                if (message.action === 'answer' && job.initiator && !job.pc.remoteDescription && validSdp(message.sdp, 'answer')) {
                    await job.pc.setRemoteDescription({ type:'answer', sdp:message.sdp });
                } else if (message.action === 'result' && !job.remoteResult && validResult(message.result)) {
                    job.remoteResult = message.result;
                    await this.decide(peer, job);
                } else if (message.action === 'activate' && !job.initiator && !job.active && !job.activationPending
                    && job.localResult && job.remoteResult && Math.max(job.localResult.loss,job.remoteResult.loss) <= 3
                    && Math.max(job.localResult.rtt,job.remoteResult.rtt) <= 220) {
                    job.activationPending = true;
                    await this.sendVoice(peer, job);
                    if (!this.current(peer, job)) return;
                    if (job.input && this.send(peer, job, 'activated')) this.activate(peer, job);
                    else this.failed(peer, job);
                } else if (message.action === 'activated' && job.initiator && job.activationPending && !job.active) {
                    this.activate(peer, job);
                } else if (message.action === 'end') {
                    if (job.active) this.end(peer, 'returned', false);
                    else this.failed(peer, job, false);
                }
            } catch {
                this.failed(peer, job);
            }
        }
        async decide(peer, job) {
            if (!this.current(peer, job) || !job.initiator || !job.localResult || !job.remoteResult || job.activationPending) return;
            const windows = (peer.voiceLossWindows || []).slice(-3);
            const fresh = windows.length >= 3 && Date.now() - windows.at(-1).at <= 5000 && windows.filter(row => row.loss >= 7).length >= 2;
            if (!fresh) { this.end(peer, 'unchanged'); return; }
            const primary = { loss:median(windows.map(row => row.loss)), rtt:median(windows.map(row => row.rtt)) };
            if (!improved(primary, job.localResult, job.remoteResult)) { this.failed(peer, job); return; }
            job.activationPending = true;
            await this.sendVoice(peer, job);
            if (!this.current(peer, job)) return;
            if (!job.input || !this.send(peer, job, 'activate')) this.failed(peer, job);
        }
        async sendVoice(peer, job) {
            if (!this.current(peer, job) || !job.transceiver) return;
            const sender = job.transceiver.sender;
            await sender.replaceTrack(this.call.tracks.voice);
            if (this.call.streams.voice) sender.setStreams(this.call.streams.voice);
            const params = sender.getParameters();
            if (params.encodings?.[0]) {
                params.encodings[0].maxBitrate = 64000;
                await sender.setParameters(params).catch(() => {});
            }
        }
        updateTrack(peer) {
            const job = peer.voiceRoute;
            if (job?.activationPending) return this.sendVoice(peer, job).catch(() => this.failed(peer, job));
        }
        activate(peer, job) {
            if (!this.current(peer, job) || job.pc.connectionState !== 'connected' || !job.input) {
                this.failed(peer, job);
                return;
            }
            clearTimeout(job.deadline);
            job.active = true;
            job.activatedAt = Date.now();
            this.call.emitVoiceTrack(peer, job.input);
            this.status(peer, 'active', { mode:job.mode, loss:job.localResult.loss, rtt:job.localResult.rtt });
        }
        failed(peer, job = peer.voiceRoute, notify = true) {
            if (!job || !this.current(peer, job)) return;
            const windows = peer.voiceLossWindows || [];
            const retry = job.initiator && !job.active && job.mode === 'direct' && this.iceServers(peer,'relay').length
                && Date.now() - (windows.at(-1)?.at || 0) <= 5000 && windows.slice(-3).filter(row=>row.loss>=7).length >= 2;
            this.end(peer, job.active ? 'returned' : 'unchanged', notify);
            if (retry) this.start(peer, 'relay').catch(() => this.failed(peer));
        }
        end(peer, phase = 'returned', notify = true, restore = true) {
            const job = peer.voiceRoute;
            if (!job) return;
            peer.voiceRoute = null;
            clearTimeout(job.deadline);
            clearTimeout(job.disconnectTimer);
            if (notify) this.send(peer, job, 'end');
            job.pc.close();
            if (job.active && restore && peer.incoming?.voice) this.call.emitVoiceTrack(peer, peer.incoming.voice);
            if (restore) this.status(peer, phase);
        }
    }

    return { VoiceRoutes, improved };
});
