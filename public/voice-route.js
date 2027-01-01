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
    const severeRetryMs = 60000;
    const severeLoss = 25;
    const emergencyRtt = 450;
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
    const sampleLoss = sample => {
        const inbound = sample.media.find(row => row.kind === 'voice' && row.direction === 'receive');
        return inbound?.lossMeasured && (inbound.bitrate > 0 || inbound.loss > 0) ? inbound.loss : null;
    };
    const validResult = data => Number.isFinite(data?.loss) && data.loss >= 0 && data.loss <= 100
        && Number.isFinite(data.rtt) && data.rtt >= 0 && data.rtt <= 3000;
    const normalRtt = primary => Math.min(220, Math.max(125, primary.rtt + 90));
    const improved = (primary, local, remote, emergency = false) => validResult(local) && validResult(remote)
        && Math.max(local.loss, remote.loss) <= 3
        && primary.loss - local.loss >= 4
        && Math.max(local.rtt, remote.rtt) <= (emergency && primary.loss >= severeLoss ? emergencyRtt : normalRtt(primary));
    // Long, one-sided loss: a route can halve the damage even if neither
    // path meets the clean-route threshold. Keep the reverse leg clean.
    const relief = (primary, local, remote) => validResult(primary) && validResult(local) && validResult(remote)
        && primary.rtt >= 210 && primary.loss >= 14 && local.loss <= 9
        && local.loss * 2 <= primary.loss && remote.loss <= 3
        && Math.max(local.rtt, remote.rtt) <= Math.min(320, primary.rtt);
    function acceptsRoute(peer, job, message) {
        if (message.relief) {
            // local/remote are reversed at the answering endpoint.
            return !!peer.voiceRouteRelief && relief(message.relief, job.remoteResult, job.localResult);
        }
        return validResult(job.localResult) && validResult(job.remoteResult)
            && Math.max(job.localResult.loss,job.remoteResult.loss) <= 3
            && Math.max(job.localResult.rtt,job.remoteResult.rtt) <= (peer.voiceRouteSignal && message.emergency === true ? emergencyRtt : 220);
    }
    const recoveryMode = mode => mode === 'relay' ? 'direct' : 'relay';
    const validSdp = (sdp, type) => typeof sdp === 'string' && sdp.length < 9250
        && sdp.startsWith('v=0') && sdp.split(/\r?\n/).filter(line => line.startsWith('m='))
            .map(line => line.slice(2).split(' ')[0]).join(',') === 'audio,application' && ['offer','answer'].includes(type);

    // Include ICE candidates in each description, so recovery needs no separate candidate messages.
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

    // Carry a previous Opus frame in the next voice packet. Keep the full
    // fallback list for older peers, and never apply this to shared audio.
    function preferRed(transceiver, receiver = globalThis.RTCRtpReceiver) {
        if (typeof transceiver?.setCodecPreferences !== 'function') return false;
        try {
            const codecs = receiver?.getCapabilities?.('audio')?.codecs ?? [];
            const opus = codecs.find(c => c.mimeType.toLowerCase() === 'audio/opus' && c.clockRate === 48000);
            if (!opus) return false;
            const red = codecs.filter(c => c.mimeType.toLowerCase() === 'audio/red'
                && c.clockRate === opus.clockRate && c.channels === opus.channels);
            if (!red.length) return false;
            transceiver.setCodecPreferences([...red, ...codecs.filter(c => !red.includes(c))]);
            return true;
        } catch {
            return false; // Some engines advertise RED but reject its use.
        }
    }

    class VoiceRoutes {
        constructor(call, directIceServers) {
            this.call = call;
            this.directIceServers = directIceServers;
        }
        canStart(peer) {
            return peer.voiceRouteSignal && this.call.canSignal?.(peer)
                || peer.voiceRouteCapable && peer.channel?.readyState === 'open';
        }
        send(peer, job, action, values = {}) {
            const message = { type:'voice-route', id:job.id, action, ...values };
            if (this.call.sendVoiceRouteSignal?.(peer, message)) {
                job.transport = 'signal';
                return true;
            }
            if (!this.call.sendPeerData(peer.id, message)) return false;
            job.transport = 'data';
            return true;
        }
        current(peer, job) {
            return this.call.peers.get(peer.id) === peer && peer.voiceRoute === job;
        }
        status(peer, phase, detail = {}) {
            peer.voiceRouteStatus = { phase, ...detail };
            this.call.emit('voice-route-state', { id:peer.id, phase, ...detail });
        }
        observe(peer, sample, now) {
            if (peer.retiring || sample.state !== 'connected' || !this.canStart(peer)) return;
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
            const severe = peer.voiceRouteSignal && median(windows.map(row => row.loss)) >= severeLoss;
            const relayFirst = severe && sample.path !== 'TURN 中继' && this.iceServers(peer, 'relay').length > 0;
            const mode = relayFirst ? 'relay' : 'direct';
            peer.nextVoiceProbe = now + (severe ? severeRetryMs : cooldownMs);
            void this.start(peer, mode, recoveryMode(mode));
        }
        reviewActive(peer, job, alternative, primary, now) {
            if (now - job.activatedAt < 4000) return true;
            const originalLoss = sampleLoss(primary);
            const backupLoss = sampleLoss(alternative);
            const samples = job.afterSwitch ||= [];
            if (originalLoss === null || backupLoss === null) { samples.length = 0; return true; }
            if (samples.length && now - samples.at(-1).at > 5000) samples.length = 0;
            const delayLimit = job.emergency ? Math.max(280, (job.localResult?.rtt ?? 0) + 60) : 280;
            const delayRaised = Number.isFinite(alternative.rttMs) && alternative.rttMs >= Math.max(delayLimit, primary.rttMs + 120);
            const noBenefit = job.relief && (job.initiator
                ? backupLoss > 9 || backupLoss >= 3 && backupLoss > originalLoss * .75
                : backupLoss > 3 && backupLoss > originalLoss + 2);
            samples.push({ at:now, worse:delayRaised || noBenefit || backupLoss >= 6 && backupLoss >= originalLoss - 2 });
            if (samples.length > 5) samples.shift();
            if (samples.length < 5 || now - samples[0].at < 6500 || samples.filter(row => row.worse).length < 4) return true;
            this.end(peer, 'returned', true, true, 'quality-degraded');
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
                input:null, channel:null, active:false, activationPending:false, stage:'gathering' };
            peer.voiceRoute = job;
            job.deadline = setTimeout(() => this.failed(peer, job, 'timeout'), maxProbeMs);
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
                if (pc.connectionState === 'failed' || pc.connectionState === 'closed') this.failed(peer, job, 'ice-failed');
                if (pc.connectionState === 'disconnected' && job.active) {
                    job.disconnectTimer = setTimeout(() => this.failed(peer, job, 'ice-failed'), 2400);
                }
            };
            this.status(peer, 'checking', { mode, stage:job.stage });
            return job;
        }
        async start(peer, mode, retryMode = null) {
            if (this.call.peers.get(peer.id) !== peer || peer.voiceRoute || peer.retiring || !this.canStart(peer)) return;
            let job;
            try {
                job = this.create(peer, crypto.randomUUID(), mode, true);
                if (!job) { this.status(peer, 'unchanged', { mode, reason:'no-relay' }); return; }
                job.retryMode = retryMode;
                job.transceiver = job.pc.addTransceiver('audio', { direction:'sendrecv' });
                preferRed(job.transceiver);
                this.attachProbe(peer, job, job.pc.createDataChannel('voice-route-probe', { ordered:false, maxRetransmits:0 }));
                await job.pc.setLocalDescription(await job.pc.createOffer());
                await gathered(job.pc);
                if (!this.current(peer, job)) return;
                job.stage = 'waiting-answer';
                if (!this.send(peer, job, 'offer', { mode, sdp:job.pc.localDescription.sdp })) this.failed(peer, job, 'signal-unavailable');
            } catch {
                if (job) this.failed(peer, job, 'negotiation-error');
                else this.status(peer, 'unchanged', { mode, reason:'negotiation-error' });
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
                job.stage = 'measuring';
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
                    job.stage = 'waiting-result';
                    if (!this.send(peer, job, 'result', { result:job.localResult })) {
                        this.failed(peer, job, 'signal-unavailable');
                        return;
                    }
                    await this.decide(peer, job);
                } catch {
                    this.failed(peer, job, 'probe-error');
                }
            };
            channel.onopen = () => { void probe(); };
            if (channel.readyState === 'open') void probe();
        }
        async receive(peer, message) {
            if ((!peer.voiceRouteCapable && !peer.voiceRouteSignal) || peer.retiring || typeof message.id !== 'string'
                || !/^[a-f0-9-]{36}$/.test(message.id)) return;
            let job = peer.voiceRoute;
            if (message.action === 'offer') {
                if (!validSdp(message.sdp, 'offer') || !['direct','relay'].includes(message.mode)) return;
                if (job?.active || job?.activationPending || job?.id === message.id) return;
                if (job && (!job.initiator || job.id < message.id)) return;
                // Allow one retry using the other path within each cycle.
                const now = Date.now();
                if (!job && now < (peer.nextIncomingVoiceProbe || 0)) {
                    if (message.mode !== peer.incomingRetryMode || now >= peer.incomingRetryUntil) return;
                    peer.incomingRetryMode = null;
                } else {
                    peer.nextIncomingVoiceProbe = now + (peer.voiceRouteSignal ? severeRetryMs : cooldownMs);
                    peer.incomingRetryMode = recoveryMode(message.mode);
                    peer.incomingRetryUntil = now + maxProbeMs + 18000;
                }
                if (job) this.end(peer, 'unchanged', false, true, 'superseded');
                job = this.create(peer, message.id, message.mode, false);
                if (!job) { this.status(peer, 'unchanged', { mode:message.mode, reason:'no-relay' }); return; }
                try {
                    await job.pc.setRemoteDescription({ type:'offer', sdp:message.sdp });
                    job.transceiver = job.pc.getTransceivers()[0];
                    job.transceiver.direction = 'sendrecv';
                    preferRed(job.transceiver);
                    await job.pc.setLocalDescription(await job.pc.createAnswer());
                    await gathered(job.pc);
                    if (!this.current(peer, job)) return;
                    job.stage = 'connecting';
                    if (!this.send(peer, job, 'answer', { sdp:job.pc.localDescription.sdp })) this.failed(peer, job, 'signal-unavailable');
                } catch {
                    this.failed(peer, job, 'negotiation-error');
                }
                return;
            }
            if (!job || job.id !== message.id || !this.current(peer, job)) return;
            try {
                if (message.action === 'answer' && job.initiator && !job.pc.remoteDescription && validSdp(message.sdp, 'answer')) {
                    job.stage = 'connecting';
                    await job.pc.setRemoteDescription({ type:'answer', sdp:message.sdp });
                } else if (message.action === 'result' && !job.remoteResult && validResult(message.result)) {
                    job.remoteResult = message.result;
                    await this.decide(peer, job);
                } else if (message.action === 'activate' && !job.initiator && !job.active && !job.activationPending
                    && acceptsRoute(peer, job, message)) {
                    job.activationPending = true;
                    job.relief = !!message.relief;
                    job.emergency = job.relief || peer.voiceRouteSignal && message.emergency === true;
                    job.stage = 'activating';
                    await this.sendVoice(peer, job);
                    if (!this.current(peer, job)) return;
                    if (job.input && this.send(peer, job, 'activated')) this.activate(peer, job);
                    else this.failed(peer, job, job.input ? 'signal-unavailable' : 'no-audio-track');
                } else if (message.action === 'activated' && job.initiator && job.activationPending && !job.active) {
                    this.activate(peer, job);
                } else if (message.action === 'end') {
                    if (job.active) this.end(peer, 'returned', false, true, 'peer-ended');
                    else this.failed(peer, job, 'peer-ended', false);
                }
            } catch {
                this.failed(peer, job, 'negotiation-error');
            }
        }
        async decide(peer, job) {
            if (!this.current(peer, job) || !job.initiator || !job.localResult || !job.remoteResult || job.activationPending) return;
            const windows = (peer.voiceLossWindows || []).slice(-3);
            const fresh = windows.length >= 3 && Date.now() - windows.at(-1).at <= 5000 && windows.filter(row => row.loss >= 7).length >= 2;
            if (!fresh) { this.end(peer, 'unchanged', true, true, 'primary-recovered'); return; }
            const primary = { loss:median(windows.map(row => row.loss)), rtt:median(windows.map(row => row.rtt)) };
            const emergency = peer.voiceRouteSignal && primary.loss >= severeLoss;
            const clean = improved(primary, job.localResult, job.remoteResult, emergency);
            const useRelief = !clean && peer.voiceRouteRelief && relief(primary, job.localResult, job.remoteResult);
            if (!clean && !useRelief) {
                const lossTooHigh = Math.max(job.localResult.loss, job.remoteResult.loss) > 3 || primary.loss - job.localResult.loss < 4;
                this.failed(peer, job, lossTooHigh ? 'loss-too-high' : 'delay-too-high');
                return;
            }
            job.activationPending = true;
            job.relief = !!useRelief;
            job.emergency = job.relief || emergency;
            job.stage = 'activating';
            await this.sendVoice(peer, job);
            if (!this.current(peer, job)) return;
            const options = useRelief ? { relief:primary } : emergency ? { emergency:true } : {};
            if (!job.input || !this.send(peer, job, 'activate', options)) {
                this.failed(peer, job, job.input ? 'signal-unavailable' : 'no-audio-track');
            }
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
            if (job?.activationPending) return this.sendVoice(peer, job).catch(() => this.failed(peer, job, 'no-audio-track'));
        }
        activate(peer, job) {
            if (!this.current(peer, job) || job.pc.connectionState !== 'connected' || !job.input) {
                this.failed(peer, job, job.input ? 'ice-failed' : 'no-audio-track');
                return;
            }
            clearTimeout(job.deadline);
            job.stage = 'active';
            job.active = true;
            job.activatedAt = Date.now();
            this.call.emitVoiceTrack(peer, job.input);
            this.status(peer, 'active', this.probeDetails(job));
        }
        probeDetails(job) {
            const hasRelay = description => / typ relay(?: |\r?$)/m.test(description?.sdp || '');
            return {
                mode:job.mode, stage:job.stage, transport:job.transport, local:job.localResult, remote:job.remoteResult,
                ...(job.mode === 'relay' ? {
                    localRelay:hasRelay(job.pc.localDescription),
                    remoteRelay:hasRelay(job.pc.remoteDescription),
                } : {}),
            };
        }
        failed(peer, job = peer.voiceRoute, reason = 'probe-error', notify = true) {
            if (!job || !this.current(peer, job)) return;
            const windows = peer.voiceLossWindows || [];
            const retry = job.initiator && !job.active && job.retryMode
                && (job.retryMode === 'direct' || this.iceServers(peer, 'relay').length > 0)
                && Date.now() - (windows.at(-1)?.at || 0) <= 5000 && windows.slice(-3).filter(row=>row.loss>=7).length >= 2;
            this.end(peer, job.active ? 'returned' : 'unchanged', notify, true, reason);
            if (retry) void this.start(peer, job.retryMode);
        }
        end(peer, phase = 'returned', notify = true, restore = true, reason) {
            const job = peer.voiceRoute;
            if (!job) return;
            peer.voiceRoute = null;
            clearTimeout(job.deadline);
            clearTimeout(job.disconnectTimer);
            if (notify) this.send(peer, job, 'end');
            job.pc.close();
            if (job.active && restore && peer.incoming?.voice) this.call.emitVoiceTrack(peer, peer.incoming.voice);
            if (restore) this.status(peer, phase, { ...this.probeDetails(job), reason });
        }
    }

    return { VoiceRoutes, improved, preferRed };
});
