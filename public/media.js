/* Friends Screen Share, AGPL-3.0-only. Public MiroTalk signaling protocol compatible.
 * Microphone and screen audio MUST remain separate throughout the media path.
 */
(function (root, factory) {
    const node = typeof module === 'object' && module.exports;
    const api = factory(node ? require('./voice-route.js') : root.FriendsVoiceRoute,
        node ? require('./share-protection.js') : root.FriendsShareProtection);
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.FriendsMedia = api;
})(typeof window === 'object' ? window : globalThis, function (voiceModule, protection) {
    'use strict';
    const SIGNAL = 'https://p2p.mirotalk.com';
    const VOICE_ROUTE_DESCRIPTION = 'friends-voice-route-v2';
    // Keep the legacy audio/audio/display mids. Never attach a camera before
    // the other endpoint has explicitly advertised the fourth slot.
    const KINDS = ['voice', 'sound', 'screen', 'camera'];
    const cameraProfiles = [
        {height:144, fps:6, bitrate:65000},
        {height:240, fps:12, bitrate:150000},
        {height:360, fps:20, bitrate:400000},
        {height:720, fps:30, bitrate:1200000},
        {height:1080, fps:30, bitrate:2200000},
    ];
    function cameraTier(sample, sharing) {
        const loss = Math.max(0,...sample.media.filter(m => m.direction === 'send' && m.remoteLossFresh)
            .map(m => m.remoteLoss || 0));
        const mbps = sample.availableMbps ?? Infinity;
        const cpu = sample.media.some(m => m.direction === 'send' && m.limitation === 'cpu');
        if (loss >= 10 || mbps < (sharing ? 2 : .55) || sample.rttMs >= 350) return 0;
        if (cpu || loss >= 4 || mbps < (sharing ? 4 : 1) || sample.rttMs >= 230) return 1;
        if (sharing || loss >= 2 || mbps < 2) return 2;
        return mbps < 4 ? 3 : 4;
    }
    const MAX_PARTICIPANTS=4;
    const stableIdentity = value => typeof value === 'string' &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value) ? value.toLowerCase() : null;
    const signaledIdentity = info => stableIdentity(info?.extras?.friends_room_identity) || stableIdentity(info?.peer_uuid);
    const VOICE_BITRATE = 64_000;
    const SOUND_BITRATE = protection.fullSound;
    const MIN_VIDEO_BITRATE = 50_000;
    const peerVideoBudget=(quality,peers)=>({...quality,bitrate:quality.bitrate/Math.max(1,peers)});
    // Split the configured upload ceiling among viewers, then return the unused
    // fraction of a constrained path to the others. Never train a network
    // estimate on the smaller limit imposed only by group membership.
    function videoRates(peers, quality, now = Date.now()) {
        const total = Math.round(quality.bitrate * 1_000_000);
        const rates = new Map();
        const demand = [];
        for (const p of peers) {
            if (p.remoteVideoEnabled === false) {
                rates.set(p, 0);
                continue;
            }
            const budget = p.videoBudget;
            const probe = now < budget?.probeUntil ? budget.probeBps : 0;
            const limit = quality.adaptive ? Math.max(budget?.bps ?? 8_000_000, probe) : total;
            demand.push({ p, limit });
        }
        demand.sort((a,b) => a.limit - b.limit);
        let remaining = total;
        for (const [i, {p,limit}] of demand.entries()) {
            const rate = Math.min(limit, Math.floor(remaining / (demand.length - i)));
            rates.set(p, rate);
            remaining -= rate;
        }
        return rates;
    }

    function videoFrameTarget(quality, bitrate) {
        if (!quality.adaptive || quality.fps <= 30) return quality.fps;
        const motionBudget = quality.width * quality.height * quality.fps * .05;
        return bitrate < motionBudget ? 30 : quality.fps;
    }
    const limitedVideoProfiles = [
        { bitrate: 1_400_000, height: 720, fps: 30 },
        { bitrate: 800_000, height: 540, fps: 30 },
        { bitrate: 390_000, height: 360, fps: 30 },
        { bitrate: 150_000, height: 270, fps: 20 },
        { bitrate: 0, height: 180, fps: 15 },
    ];
    function videoProfile(quality, bitrate, capture = {}, protectDetail = false) {
        const width = capture.width || quality.width;
        const height = capture.height || quality.height;
        const fps = Math.min(quality.fps, capture.frameRate || quality.fps);
        const full = { ...quality, width, height, fps };
        if (!quality.adaptive || bitrate >= width * height * Math.min(fps, 30) * .05) {
            return { width, height, fps: videoFrameTarget(full, bitrate), scale: 1, degradation: degradationFor(quality.mode) };
        }
        let profile = limitedVideoProfiles.find(level => bitrate >= level.bitrate);
        if (protectDetail) {
            profile = {height: bitrate >= 150_000 ? 360 : 270, fps:15};
        } else if (quality.mode === 'detail' && bitrate >= 150_000) {
            const larger = limitedVideoProfiles[Math.max(0, limitedVideoProfiles.indexOf(profile) - 1)];
            profile = { height: larger.height, fps: Math.min(20, profile.fps) };
        }
        const scale = Math.max(1, Math.max(width, height) / Math.round(profile.height * 16 / 9), Math.min(width, height) / profile.height);
        return {
            width: Math.floor(width / scale / 2) * 2,
            height: Math.floor(height / scale / 2) * 2,
            fps: Math.min(fps, profile.fps),
            scale,
            degradation: degradationFor(protectDetail || quality.mode === 'detail' ? 'detail' : 'motion'),
        };
    }
    function deliveryWindow(rows) {
        if (rows.length < 7 || rows.at(-1).at - rows[0].at < 12000) return null;
        const mean = key => rows.reduce((sum, row) => sum + row[key], 0) / rows.length;
        if (!rows.every(r => [r.loss, r.fps, r.freezeMs].every(Number.isFinite))) return null;
        return { loss: mean('loss'), fps: mean('fps'), freezeMs: mean('freezeMs') };
    }
    function routeVerdict(before, after) {
        if (!before || !after) return 'insufficient';
        const pictureBetter = after.fps >= before.fps + 3 || after.freezeMs < before.freezeMs - 100;
        if (after.fps < 12 && (after.loss >= 5 || after.freezeMs >= 400)) return 'poor';
        const smooth = after.fps >= 27 && after.freezeMs < 100 && after.loss < 3;
        return (pictureBetter || smooth) && after.fps >= before.fps - 2 && after.freezeMs <= before.freezeMs + 100
            && after.loss <= before.loss + 2 ? 'improved' : 'poor';
    }

    class VideoBudget {
        constructor() {
            this.bps = null;
            this.rtts = [];
            this.estimates = [];
            this.goodSince = null;
            this.lastCut = this.lastStep = -Infinity;
            this.reason = 'starting';
            this.lastIncrease = -Infinity;
            this.audioReserve = 0;
            this.probeBps = 0;
            this.probeUntil = 0;
            this.nextProbe = 0;
        }
        ceiling(maximum, enabled) {
            if (!enabled) return maximum;
            this.bps = Math.min(this.bps ?? 8_000_000, maximum);
            return this.bps;
        }
        update(sample, maximum, now = Date.now()) {
            const current = this.ceiling(maximum, true);
            const floor = Math.min(MIN_VIDEO_BITRATE, maximum);
            const rtt = sample.rttMs;
            if (Number.isFinite(rtt) && rtt > 0) this.rtts.push(rtt);
            if (this.rtts.length > 30) this.rtts.shift();
            const baseline = this.rtts.length ? Math.min(...this.rtts) : null;
            const available = sample.availableMbps;
            this.audioReserve = sample.audioReserve ?? 0;
            const fresh = Number.isFinite(available) && available >= 0 ? available * 1_000_000 : null;
            this.estimates.push(fresh);
            if (this.estimates.length > 3) this.estimates.shift();
            const recent = this.estimates.filter(value => value !== null).sort((a, b) => a - b);
            const median = recent[Math.floor((recent.length - 1) / 2)];
            const videoRoom = estimate => estimate === undefined || estimate === null
                ? maximum : Math.max(floor, estimate * .88 - this.audioReserve);
            const networkBudget = Math.min(maximum, videoRoom(median));
            let target = current;
            const delayed = baseline !== null && rtt > baseline + 80;
            const losing = Number.isFinite(sample.remoteLoss) && sample.remoteLoss > 3;
            if (now >= this.probeUntil) this.probeBps = 0;
            if (delayed || losing) {
                this.goodSince = null;
                this.probeBps = 0;
                if (now - this.lastCut >= 4000) {
                    const severe = rtt >= Math.max(350, baseline * 3) || sample.remoteLoss >= 10;
                    const sendingLimit = Math.min(current, sample.allocatedBps ?? current);
                    // Persistent loss is not always queuing. Stop compounding
                    // cuts when three estimates still leave substantial headroom.
                    // A falling estimate or a rising RTT can always cut below it.
                    const headroom = losing && sample.remoteLoss < 30 && recent.length === 3 &&
                        baseline !== null && Number.isFinite(rtt) && rtt > 0 && rtt <= baseline + 30;
                    const lossFloor = headroom ? Math.min(
                        sample.remoteLoss < 15 ? 1_400_000 : 390_000,
                        videoRoom(recent[0]) * .45
                    ) : 0;
                    target = Math.min(sendingLimit, networkBudget, videoRoom(fresh),
                        Math.max(lossFloor, sendingLimit * (severe ? .55 : .8)));
                    this.lastCut = now;
                }
                this.reason = delayed ? 'delay' : 'loss';
            } else if (networkBudget < current * .9) {
                target = networkBudget;
                this.goodSince = null;
                this.lastCut = now;
                this.probeBps = 0;
                this.reason = 'bandwidth';
            } else {
                const healthy = baseline !== null && Number.isFinite(rtt) && rtt <= baseline + 30;
                if (!healthy) {
                    this.goodSince = null;
                    this.probeBps = 0;
                } else if (this.goodSince === null) this.goodSince = now;
                if (this.goodSince !== null && now - this.goodSince >= (sample.deliveryStable ? 4000 : 8000) && now - this.lastIncrease >= 4000) {
                    const step = current + Math.max(80_000, current * .35, Math.min(1_500_000, (networkBudget - current) * .3));
                    target = Math.min(maximum, Math.max(current, Math.min(networkBudget, step)));
                    this.lastIncrease = now;
                    this.reason = target > current ? 'recovering' : 'stable';
                    // A tiny downscaled image can stay far below its cap. Briefly
                    // allow WebRTC to probe above its own estimate without resizing.
                    if (now >= this.nextProbe && current < 3_200_000 && fresh > 0 && sample.sentVideoBps > 0) {
                        const ceiling = Math.min(maximum, Math.round(fresh + Math.min(250_000, fresh * .2) - this.audioReserve));
                        if (ceiling > target + 30_000) {
                            this.probeBps = ceiling;
                            this.probeUntil = now + 6000;
                            this.nextProbe = now + 24000;
                        }
                    }
                } else {
                    this.reason = 'stable';
                }
            }
            // Low-rate screens can get stuck at the floor after short RTT spikes.
            // Use three independent estimates and real receiver progress before
            // raising the profile. A new drop, freeze or rising queue vetoes it.
            const progressing = sample.receiverProgress && !delayed && !losing && sample.remoteLoss < 2 &&
                rtt > 0 && rtt < 150 && sample.sentVideoBps > 0 && fresh > 0;
            this.progress = progressing && now - this.lastProgress < 5000 ? this.progress+1 : progressing ? 1 : 0;
            this.lastProgress = now;
            if (this.progress >= 3 && recent.length === 3 && now-this.lastCut >= 4000 &&
                now-this.lastStep >= 4000) {
                const safe = Math.min(maximum, recent[0]*.8-this.audioReserve);
                const step = current < 150000 ? 150000 : Math.min(current*1.6, current+1000000);
                const next = Math.min(safe, step);
                if (next > target && next >= current + 20000) {
                    target = next;
                    this.lastStep = this.lastIncrease = now;
                    this.reason = 'recovering';
                }
            }
            // On a consistently long link, repeated multiplicative cuts can pin
            // the encoder at 50 kbps forever. Only use verified spare room and
            // three consecutive damaged video reports, never audio loss alone.
            if (sample.longLoss >= 3 && sample.remoteLoss < 25 && !delayed &&
                recent.length === 3 && rtt >= 210 && rtt <= baseline + 55) {
                const room = Math.floor((recent[0]*.8 - this.audioReserve)/1.25);
                const increase = now-this.lastStep >= 4000 && sample.sentVideoBps > 0 && sample.sentVideoBps < room;
                const step = increase ? Math.max(150000,current*1.4) : current;
                const floorRate = Math.min(room,step,maximum,390000);
                if (floorRate >= target) {
                    if (floorRate > current) this.lastStep = now;
                    target = floorRate;
                    this.reason = 'long-loss';
                }
            }
            if (this.probeBps > target) this.reason = 'probing';
            this.bps = Math.round(Math.max(floor, target));
            return this.bps;
        }
    }
    function counterDelta(value, previous) {
        return Number.isFinite(value) && Number.isFinite(previous) && value >= previous ? value - previous : null;
    }
    function intervalMs(value, previous, count) {
        const delta = counterDelta(value, previous);
        return delta !== null && count > 0 ? 1000 * delta / count : null;
    }
    const defaults = { width: 1920, height: 1080, fps: 60, bitrate: 12, mode: 'balanced', codec: 'auto', adaptive: true };
    const videoHint=mode=>mode==='detail'?'detail':'motion';
    const degradationFor=mode=>mode==='detail'?'maintain-resolution':mode==='motion'?'maintain-framerate':'balanced';
    function directIceServers(servers){return servers.flatMap(server=>{const urls=(Array.isArray(server.urls)?server.urls:[server.urls]).filter(url=>typeof url==='string'&&/^stuns?:/i.test(url));return urls.length?[{...server,urls}]:[];});}

    // These fmtp values advertise this endpoint's receiving preferences. Both
    // endpoints run this code, so each sender receives the matching preferences.
    function tuneSdp(sdp, quality = defaults) {
        let audioIndex = 0;
        return sdp.split(/(?=^m=)/m).map(section => {
            if (section.startsWith('m=video ')) {
                // Chromium otherwise ramps from a conferencing-sized starting
                // budget and can aggressively shrink a moving 1080p screen.
                // This is only a start estimate; congestion control remains on.
                const codecs = [...section.matchAll(/^a=rtpmap:(\d+) (?:VP8|VP9|H264|AV1)\/90000(?=\r?$)/gmi)];
                for (const codec of codecs) {
                    const pt = codec[1];
                    const re = new RegExp('^a=fmtp:' + pt + ' ([^\\r\\n]*)', 'm');
                    const current = section.match(re);
                    const entries = current ? current[1].split(';').map(s => s.trim()).filter(s => s && !s.startsWith('x-google-start-bitrate=')) : [];
                    entries.push('x-google-start-bitrate=' + Math.max(1, Math.round(Math.min(quality.adaptive ? 2500 : 12000, quality.bitrate * 1000))));
                    const line = 'a=fmtp:' + pt + ' ' + entries.join(';');
                    section = current ? section.replace(re, line) : section.replace(codec[0], codec[0] + '\r\n' + line);
                }
                return section;
            }
            if (!section.startsWith('m=audio ')) return section;
            const stereo = audioIndex++ === 1;
            const match = section.match(/^a=rtpmap:(\d+) opus\/48000\/2(?=\r?$)/mi);
            if (!match) return section;
            const pt = match[1];
            const params = new Map();
            const line = new RegExp('^a=fmtp:' + pt + ' ([^\\r\\n]*)', 'm');
            const existing = section.match(line);
            if (existing) for (const entry of existing[1].split(';')) {
                const [key, ...rest] = entry.trim().split('=');
                if (key) params.set(key, rest.join('='));
            }
            for (const [key, value] of Object.entries({
                stereo: stereo ? 1 : 0, 'sprop-stereo': stereo ? 1 : 0,
                maxaveragebitrate: stereo ? SOUND_BITRATE : VOICE_BITRATE,
                maxplaybackrate: 48000, useinbandfec: 1, usedtx: 0,
            })) params.set(key, String(value));
            const replacement = 'a=fmtp:' + pt + ' ' + [...params].map(([k, v]) => k + '=' + v).join(';');
            return existing ? section.replace(line, replacement) : section.replace(match[0], match[0] + '\r\n' + replacement);
        }).join('');
    }

    function displayConstraints(quality = defaults) {
        return {
            video: {
                width: { ideal: quality.width, max: quality.width },
                height: { ideal: quality.height, max: quality.height },
                frameRate: { ideal: quality.fps, max: quality.fps },
            },
            // Processing appropriate for speech damages music; apply it only to mic.
            audio: { channelCount: { ideal: 2 }, sampleRate: { ideal: 48000 }, echoCancellation: false, noiseSuppression: false, autoGainControl: false, restrictOwnAudio: true, suppressLocalAudioPlayback: false },
            systemAudio: 'include',
            selfBrowserSurface: 'exclude',
            surfaceSwitching: 'include',
            windowAudio: 'system',
        };
    }

    function codecOrder(codecs, preference) {
        if (preference === 'auto') return codecs;
        const mime = 'video/' + preference.toLowerCase();
        if (!codecs.some(c => c.mimeType.toLowerCase() === mime)) return codecs;
        return [...codecs.filter(c => c.mimeType.toLowerCase() === mime), ...codecs.filter(c => c.mimeType.toLowerCase() !== mime)];
    }

    function measureRtc(reports, prev, kindForMid) {
        const now = new Map();
        const media = [];
        let pair = null;
        for (const r of reports.values()) {
            if (r.type === 'transport' && r.selectedCandidatePairId) pair = reports.get(r.selectedCandidatePairId);
        }
        if (!pair) pair = [...reports.values()].find(r => r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded');
        for (const r of reports.values()) {
            if (!['inbound-rtp', 'outbound-rtp'].includes(r.type) || r.isRemote) continue;
            const old = prev.get(r.id), outgoing = r.type === 'outbound-rtp';
            const bytes = outgoing ? r.bytesSent : r.bytesReceived;
            const elapsed = old ? (r.timestamp - old.timestamp) / 1000 : 0;
            const bitrate = old && elapsed > 0 ? Math.max(0, (bytes - old.bytes) * 8 / elapsed) : null;
            const codec = reports.get(r.codecId);
            const source=reports.get(r.mediaSourceId);
            let kind = kindForMid(r.mid);
            if (!kind && r.kind === 'video') kind = 'screen';
            const frames = outgoing ? (r.framesSent ?? r.framesEncoded) : r.framesDecoded;
            const frameDelta = counterDelta(frames, old?.frames);
            const fps = frameDelta !== null && elapsed > 0 ? frameDelta / elapsed : r.framesPerSecond ?? null;
            const packets = r.packetsReceived || 0, lost = Math.max(0, r.packetsLost || 0);
            const intervalPackets = old ? Math.max(0, packets - old.packets) : packets;
            const intervalLost = old ? Math.max(0, lost - old.lost) : lost;
            const total = intervalPackets + intervalLost;
            const emitted = counterDelta(r.jitterBufferEmittedCount, old?.jitterBufferEmittedCount);
            const concealedSamples = counterDelta(r.concealedSamples, old?.concealedSamples);
            const audioSamples = counterDelta(r.totalSamplesReceived, old?.totalSamplesReceived);
            const freezeSeconds = counterDelta(r.totalFreezesDuration, old?.totalFreezesDuration);
            const feedback = outgoing && r.remoteId ? reports.get(r.remoteId) : null;
            media.push({ kind, direction: outgoing ? 'send' : 'receive', width: r.frameWidth, height: r.frameHeight,
                fps, bitrate, codec: codec?.mimeType, fmtp: codec?.sdpFmtpLine,
                limitation: r.qualityLimitationReason || '', loss: !outgoing && total ? intervalLost / total * 100 : 0,
                lossMeasured: !outgoing && total > 0, intervalPackets: outgoing ? undefined : total,
                jitterMs: r.jitter === undefined ? null : r.jitter * 1000,
                remoteLoss: Number.isFinite(feedback?.fractionLost) ? Math.max(0, feedback.fractionLost * 100) : undefined,
                remoteLossFresh: Number.isFinite(feedback?.fractionLost) && feedback.timestamp !== old?.feedbackTimestamp,
                encoderTargetBps: r.targetBitrate,
                captureFps:source?.framesPerSecond,captureWidth:source?.width,captureHeight:source?.height,
                encoder:r.encoderImplementation,decoder:r.decoderImplementation,powerEfficient:r.powerEfficientEncoder,
                encodeMs: outgoing ? intervalMs(r.totalEncodeTime, old?.totalEncodeTime, counterDelta(r.framesEncoded, old?.framesEncoded)) : null,
                decodeMs: outgoing ? null : intervalMs(r.totalDecodeTime, old?.totalDecodeTime, frameDelta),
                jitterBufferMs: intervalMs(r.jitterBufferDelay, old?.jitterBufferDelay, emitted),
                freezeCount: counterDelta(r.freezeCount, old?.freezeCount),
                freezeMs: freezeSeconds === null ? null : freezeSeconds * 1000,
                droppedFrames: counterDelta(r.framesDropped, old?.framesDropped),
                ...(kind === 'screen' ? {
                    retransmitted: outgoing ? counterDelta(r.retransmittedPacketsSent, old?.retransmittedPacketsSent)
                        : counterDelta(r.retransmittedPacketsReceived, old?.retransmittedPacketsReceived),
                    fecReceived: counterDelta(r.fecPacketsReceived, old?.fecPacketsReceived),
                    nack: counterDelta(r.nackCount, old?.nackCount),
                } : {}),
                concealedSamples,
                concealedPct: kind === 'voice' && !outgoing && audioSamples > 0 && concealedSamples !== null
                    ? Math.min(100, 100 * concealedSamples / audioSamples) : undefined,
            });
            now.set(r.id, { ...r, bytes, frames, lost, packets, feedbackTimestamp: feedback?.timestamp });
        }
        return { now,media,pair };
    }

    class Conference extends EventTarget {
        constructor(options = {}) {
            super();
            this.socketFactory = options.socketFactory || window.io;
            this.quality = { ...defaults, ...options.quality };
            this.name = options.name || '同学';
            this.uuid = stableIdentity(options.identity) || crypto.randomUUID();
            this.peers = new Map();
            this.peerSequence = 0;
            this.chatSession = crypto.randomUUID();
            this.productVersion = options.productVersion || 'web';
            this.tracks = { voice: null, sound: null, screen: null, camera: null };
            this.streams = { voice: null, sound: null, screen: null, camera: null };
            this.previous = new Map();
            this.socket = null;
            this.signalState = 'idle';
            this.peerGraceMs = options.peerGraceMs ?? 15000;
            this.iceFallbackDelay=options.iceFallbackDelay??6000;
            this.iceTransportPolicy=options.iceTransportPolicy||'all';
            this.voiceRoutes = voiceModule ? new voiceModule.VoiceRoutes(this, directIceServers) : null;
        }
        emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }
        log(message) { this.emit('status', { message }); }
        signal(state, detail = {}) {
            this.signalState = state;
            this.emit('signal', { state, ...detail });
        }
        async join(room) {
            if (this.socket) throw new Error('已经在房间中，请先离开。');
            if (!/^[A-Za-z0-9_-]{3,100}$/.test(room)) throw new Error('房间号请用 3–100 位英文字母、数字、短横线。');
            this.room = room;
            const socket = this.socketFactory(SIGNAL, {
                transports: ['websocket', 'polling'], tryAllTransports: true, timeout: 8000,
                reconnection: true, reconnectionDelay: 500, reconnectionDelayMax: 4000, reconnectionAttempts: Infinity,
            });
            this.socket = socket;
            let signalId;
            this.signal('connecting');
            socket.on('connect', () => {
                if (signalId && signalId !== socket.id) {
                    for (const id of this.peers.keys()) this.retirePeer(id);
                } else {
                    for (const p of this.peers.values()) this.scheduleRecovery(p, 0);
                }
                signalId = socket.id;
                this.signal('joining');
                this.log('信令已连接，正在加入房间…');
                socket.emit('join', {
                    channel: room, channel_password: '', peer_uuid: this.uuid, peer_name: this.name,
                    peer_avatar: '', peer_info: { friends_client: '2.5.0', extras: {
                        friends_room_identity: this.uuid, friends_voice_route_signal: this.voiceRoutes ? 2 : 0,
                    } }, peer_video: false, peer_audio: true,
                    peer_video_status: false, peer_audio_status: !!this.tracks.voice?.enabled,
                    peer_screen_status: !!this.tracks.screen, peer_hand_status: false,
                    peer_rec_status: false, peer_privacy_status: false, userAgent: navigator.userAgent,
                });
            });
            socket.on('serverInfo', () => {
                this.signal('connected');
                this.log('已进入房间，等待同学加入');
                this.emit('joined', { room });
            });
            socket.on('addPeer', config => this.addPeer(config).catch(e => this.fail(e)));
            socket.on('removePeer', ({ peer_id }) => this.retirePeer(peer_id));
            socket.on('sessionDescription', data => this.receiveDescription(data).catch(e => this.fail(e)));
            socket.on('iceCandidate', data => this.receiveIce(data).catch(e => this.fail(e)));
            const rejectConnection = () => {
                this.emit('join-failure', { reason: 'room-rejected', message: '信令服务结束了连接，请重新加入房间。' });
                this.leave();
            };
            socket.on('disconnect', cause => {
                this.signal('disconnected', { cause });
                if (cause === 'io server disconnect') rejectConnection();
            });
            socket.on('connect_error', error => {
                this.signal('error', { error });
                if (socket.active === false) rejectConnection();
            });
            for (const event of ['unauthorized', 'roomNotAllowed', 'roomIsLocked', 'roomIsJoinLocked', 'roomTimeLimitReached', 'kickOut']) {
                socket.on(event, () => {
                    const locked = event === 'roomIsLocked' || event === 'roomIsJoinLocked';
                    this.emit('join-failure', { reason: locked ? 'room-locked' : 'room-rejected',
                        message: locked ? '房间已锁定，请让房主解锁或换一个房间。' : '信令服务拒绝加入房间或房间已结束，请重新邀请。' });
                    this.leave();
                });
            }
            socket.on('lobby', () => this.emit('join-failure', { reason: 'lobby', message: '该房间开启了等候室，请换一个房间。' }));
        }
        fail(error) { console.error(error); this.emit('error', { message: error.message || String(error), error }); }
        async addPeer(config) {
            const id = config.peer_id;
            const identity = signaledIdentity(config.peers?.[id]);
            const current = this.peers.get(id);
            if (identity === this.uuid || current && !current.retiring) return;
            if (config.should_create_offer) {
                const members = new Set(Object.entries(config.peers || {}).map(([key, info]) =>
                    (key === this.socket?.id ? this.uuid : signaledIdentity(info) || this.peers.get(key)?.identity) || 'socket:' + key));
                if (members.size > MAX_PARTICIPANTS) {
                    this.emit('warning', {message:'房间已满，最多 4 人（包含自己），请使用其他房间'});
                    if (!this.peers.size) this.leave();
                    return;
                }
            }
            for (const old of this.peers.values()) {
                if (old === current || identity && old.identity === identity) this.removePeer(old.id, !!identity && old.identity===identity);
            }
            if (this.peers.size >= MAX_PARTICIPANTS-1) {
                const retired = [...this.peers.values()].find(peer => peer.retiring);
                if (retired) this.removePeer(retired.id);
                else { this.log('房间已满，最多 4 人'); return; }
            }
            const allIce=config.iceServers||[];
            const pc = new RTCPeerConnection({ iceServers: directIceServers(allIce), bundlePolicy: 'max-bundle',iceTransportPolicy:this.iceTransportPolicy });
            const p = {
                id, pc, identity, sequence: ++this.peerSequence, name: config.peers?.[id]?.peer_name || '同学',
                polite: !config.should_create_offer, makingOffer: false, ignoreOffer: false,
                settingAnswer: false, ice: [], incoming: {}, tx: {}, queue: Promise.resolve(),allIce,wantsIceRestart:false,
                videoBudget: new VideoBudget(), recoveryAttempts: 0,
                voiceRouteSignal: config.peers?.[id]?.extras?.friends_voice_route_signal === 2,
            };
            this.peers.set(id, p);
            for(const other of this.peers.values())if(other!==p)this.applySenderQuality(other).catch(error=>this.fail(error));
            this.emit('peer', { id, name: p.name });
            pc.onicecandidate = event => {
                if (event.candidate && this.canSignal(p)) this.socket.emit('relayICE', { peer_id: id, ice_candidate: event.candidate.toJSON() });
            };
            pc.ontrack = event => {
                if (this.peers.get(id) !== p) return;
                const kind = KINDS.find(key => p.tx[key] === event.transceiver) || KINDS[Number(event.transceiver.mid)];
                if (!kind) return;
                const stream = new MediaStream([event.track]);
                p.incoming[kind] = stream;
                if (kind !== 'voice') this.emit('track', { id, name: p.name, kind, stream, track:event.track });
                else if (!p.voiceRoute?.active) this.emitVoiceTrack(p, stream);
            };
            pc.onconnectionstatechange = () => {
                this.emit('connection', { id, state: pc.connectionState });
                if (pc.connectionState === 'connected') {
                    clearTimeout(p.fallbackTimer);
                    clearTimeout(p.recoveryTimer);
                    p.recoveryTimer = null;
                    p.recoveryAttempts = 0;
                    p.wantsIceRestart = false;
                    p.wasConnected = true;
                    this.log('已连接同学');
                } else if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed') {
                    this.scheduleRecovery(p, pc.connectionState === 'failed' ? 0 : 4000);
                }
            };
            pc.ondatachannel = event => this.attachData(p, event.channel);
            if (config.should_create_offer) this.attachData(p, pc.createDataChannel('friends-chat'));
            p.fallbackTimer=setTimeout(()=>this.enableRelayFallback(p).catch(error=>this.fail(error)),this.iceFallbackDelay);
            // Fixed slots avoid screen restarts causing a second copy of mic audio,
            // screen/camera sender-index confusion, and simultaneous renegotiation.
            if (config.should_create_offer) {
                for (const kind of KINDS) {
                    const track = kind === 'camera' ? null : this.tracks[kind];
                    p.tx[kind] = pc.addTransceiver(track || (kind === 'screen' || kind === 'camera' ? 'video' : 'audio'), {
                        direction: 'sendrecv', streams: track ? [this.streams[kind]] : [],
                    });
                }
                this.setCodecs(p);
                await this.negotiate(p);
            }
        }
        emitVoiceTrack(peer, stream) {
            const revision = peer.voicePlayback = (peer.voicePlayback || 0) + 1;
            this.emit('track', { id:peer.id, name:peer.name, kind:'voice', stream, revision });
        }
        setCodecs(p) {
            voiceModule?.preferRed?.(p.tx.voice);
            const caps = RTCRtpReceiver.getCapabilities?.('video');
            if (caps && p.tx.screen?.setCodecPreferences) {
                // H.264 is commonly hardware-accelerated on Windows; retain all
                // other codecs and RTX as fallbacks when it is unavailable.
                const preference = this.quality.codec === 'auto' ? 'H264' : this.quality.codec;
                p.tx.screen.setCodecPreferences(codecOrder(caps.codecs, preference));
            }
        }
        canSignal(p) {
            return this.peers.get(p.id) === p && !p.retiring && this.socket?.connected;
        }
        async enableRelayFallback(p){
            if(this.peers.get(p.id)!==p||p.retiring||p.pc.connectionState==='closed'||['connected','completed'].includes(p.pc.iceConnectionState))return;
            p.pc.setConfiguration({...p.pc.getConfiguration(),iceServers:p.allIce});
            if(!p.polite){p.wantsIceRestart=true;await this.restartForRelay(p);}
        }
        async restartForRelay(p){
            if(!p.wantsIceRestart||p.makingOffer||p.pc.signalingState!=='stable'||!this.canSignal(p))return;
            p.wantsIceRestart=false;p.pc.restartIce();await this.negotiate(p);
        }
        scheduleRecovery(p, delay) {
            if (this.peers.get(p.id) !== p || p.retiring || p.recoveryTimer) return;
            if (!['disconnected', 'failed', 'connecting'].includes(p.pc.connectionState)) return;
            if (p.polite && !p.recoveryAttempts) {
                p.pc.setConfiguration({ ...p.pc.getConfiguration(), iceServers: p.allIce });
                delay = Math.max(delay, 10000);
            }
            p.recoveryTimer = setTimeout(() => {
                p.recoveryTimer = null;
                this.recoverPeer(p).catch(error => this.fail(error));
            }, delay);
        }
        async recoverPeer(p) {
            if (this.peers.get(p.id) !== p || p.retiring || !['disconnected', 'failed', 'connecting'].includes(p.pc.connectionState)) return;
            let retryDelay = 2000;
            try {
                if (this.canSignal(p) && p.pc.signalingState === 'have-local-offer' && !p.makingOffer
                    && p.localOfferAt && Date.now() - p.localOfferAt >= 10000) {
                    p.queue = p.queue.catch(() => {}).then(async () => {
                        if (!this.canSignal(p) || p.pc.signalingState !== 'have-local-offer' || !p.localOfferAt || Date.now() - p.localOfferAt < 10000) return;
                        await p.pc.setLocalDescription({ type: 'rollback' });
                        p.localOfferAt = null;
                    });
                    await p.queue;
                }
                if (!this.canSignal(p) || p.pc.signalingState !== 'stable' || p.makingOffer || p.pc.connectionState === 'connected') return;
                p.recoveryAttempts++;
                retryDelay = Math.min(20000, 4000 * p.recoveryAttempts);
                p.pc.setConfiguration({ ...p.pc.getConfiguration(), iceServers: p.allIce });
                p.wantsIceRestart = true;
                this.emit('connection', { id: p.id, state: 'recovering' });
                this.log('媒体连接中断，正在自动恢复');
                await this.restartForRelay(p);
            } finally {
                this.scheduleRecovery(p, retryDelay);
            }
        }
        encodingQuality(p) {
            const quality = this.quality;
            const maximum = quality.bitrate * 1_000_000;
            const estimate = p.videoBudget.ceiling(maximum, quality.adaptive);
            const allocated = videoRates(this.peers.values(), quality).get(p);
            // Paused encodings are inactive. Keep valid parameters for Chromium.
            const ceiling = allocated || estimate;
            const bitrate = Math.min(estimate, ceiling);
            const capture = this.tracks.screen?.getSettings() || {};
            // Spend the same budget on a more legible frame at 15 fps.
            const detail = p.sendPolicy?.rescue && quality.adaptive && quality.mode === 'balanced' &&
                bitrate >= 120_000 && bitrate < 390_000;
            const profile = videoProfile(quality, bitrate, capture, detail);
            const recovery = p.videoRecovery;
            if (recovery && quality.adaptive && quality.mode !== 'detail') {
                profile.fps = Math.min(30, profile.fps);
                const shortSide = Math.min(profile.width, profile.height);
                if (shortSide > recovery.height) {
                    const ratio = shortSide / recovery.height;
                    profile.scale *= ratio;
                    profile.width = Math.floor(profile.width / ratio / 2) * 2;
                    profile.height = Math.floor(profile.height / ratio / 2) * 2;
                }
            }
            return { ...quality, ...profile, bitrate: ceiling / 1_000_000 };
        }
        finishRouteReview(p, after = null) {
            if (!p.routeReview) return;
            const before = p.routeReview.before;
            p.routeResult = { status: routeVerdict(before, after), before, after };
            p.routeReview = null;
            this.emit('route-result', { id:p.id, ...p.routeResult });
        }
        resetPlayback(id) {
            const p = this.peers.get(id);
            p?.playback?.reset(p.tx);
        }
        updatePlayback(p, sample, watching, controlling, now = Date.now(), withSound = true) {
            if (!watching || controlling || sample.state !== 'connected') {
                p.playback?.reset(p.tx);
                sample.playoutTargetMs = null;
                return;
            }
            const video = sample.media.find(m => m.kind === 'screen' && m.direction === 'receive');
            const playback = p.playback ||= new protection.Playback();
            sample.playoutTargetMs = playback.observe(p.tx, video, now, withSound, sample.rttMs);
        }
        async checkScreenRoute(p, sample, now = Date.now(), watching = true) {
            const screen = sample.media.find(m => m.kind === 'screen' && m.direction === 'receive');
            const loss = screen?.windowLoss ?? (screen?.intervalPackets === undefined ||
                screen.intervalPackets >= 30 ? screen?.loss : undefined);
            const point = watching && screen?.lossMeasured && screen.bitrate > 0 && Number.isFinite(loss) &&
                { at:now, fps:screen.fps, freezeMs:screen.freezeMs, loss };
            if (p.routeReview) {
                const review = p.routeReview;
                if (watching && point && now - review.started <= 22000) review.rows.push(point);
                if (!watching || now - review.started >= 20000) this.finishRouteReview(p, watching ? deliveryWindow(review.rows) : null);
            }
            if (!this.canSignal(p) || p.pc.connectionState !== 'connected') {
                p.routeSamples = [];
                return;
            }
            // Only cancel our own unanswered quality probe, never a newer offer.
            if (p.routeOffer && now >= p.routeOffer.expires) {
                const sdp = p.routeOffer.sdp;
                p.routeOffer = null;
                p.queue = p.queue.catch(() => {}).then(async () => {
                    if (this.canSignal(p) && !p.makingOffer && p.pc.signalingState === 'have-local-offer' && p.pc.localDescription?.sdp === sdp) {
                        await p.pc.setLocalDescription({ type: 'rollback' });
                        p.localOfferAt = null;
                    }
                });
                await p.queue;
            }
            if (now < (p.nextRouteCheck || 0) || p.makingOffer || p.pc.signalingState !== 'stable') return;
            if (!point) {
                p.routeSamples = [];
                return;
            }
            // Allow a few good samples in a bad run. A slow RTT by itself is normal on long-haul calls.
            const count = p.polite ? 16 : 12;
            const history = p.routeSamples ||= [];
            if (history.length && now - history[history.length - 1].at > 5000) history.length = 0;
            // A low ping can coexist with severe loss. A frozen frame alone can
            // also be a static desktop or local decoder pressure, so require
            // independent evidence of a network problem for this path.
            const stalled = screen.freezeMs >= 400 && (loss >= 2 || screen.jitterMs >= 60);
            const severeLoss = loss >= 5 &&
                (sample.rttMs >= 250 || loss >= 8 || screen.freezeMs >= 150 ||
                    (Number.isFinite(screen.fps) && screen.fps < 15));
            history.push({ ...point, bad: stalled || severeLoss });
            if (history.length > count) history.shift();
            if (history.length < count || now - history[0].at < (count - 1) * 1500
                || history.filter(s => s.bad).length < Math.ceil(count * 2 / 3)) return;

            p.routeReview = { before:deliveryWindow(history.filter(row => now - row.at <= 20000)), started:now, rows:[] };
            p.routeResult = null;
            history.length = 0;
            const repeated = p.nextRouteCheck && now < p.nextRouteCheck + 180000;
            p.routeRetryDelay = repeated ? Math.min(720000, (p.routeRetryDelay || 90000) * 2) : 180000;
            p.nextRouteCheck = now + p.routeRetryDelay;
            p.pc.setConfiguration({ ...p.pc.getConfiguration(), iceServers: p.allIce });
            p.pc.restartIce();
            this.emit('connection', { id: p.id, state: 'route-probe' });
            await this.negotiate(p);
            if (p.pc.signalingState === 'have-local-offer') {
                p.routeOffer = { sdp: p.pc.localDescription.sdp, expires: now + 15000 };
            }
        }
        updateVideoRecovery(p, outgoing, loss, now = Date.now(), allocated = Infinity) {
            if (this.quality.mode === 'detail') {
                p.videoRecovery = null;
                p.stalls = 0;
                p.lastDelivery = p.delivered;
                return;
            }
            const settings = this.tracks.screen.getSettings();
            const full = Math.min(settings.width || this.quality.width, settings.height || this.quality.height);
            const desired = videoProfile(this.quality, Math.min(allocated, p.videoBudget.bps), settings);
            const height = Math.min(desired.height, desired.width);
            let recovery = p.videoRecovery;
            // Start recovery at a size where 30 fps can fit a modest budget.
            const startHeight = Math.min(full, Math.max(height, 360));
            if (height < full && (!recovery || startHeight < recovery.height)) {
                recovery = p.videoRecovery = { height:startHeight, good:0 };
            }
            const delivered = p.screenFeedback ? (now - p.delivered?.at < 5500 ? p.delivered : null) : outgoing;
            // Consume a distinct receiver interval for each recovery step.
            if (delivered && p.screenFeedback && delivered === p.lastDelivery) return;
            p.lastDelivery = delivered;
            const moving = outgoing.captureFps >= 24 || outgoing.fps >= 24;
            p.stalls = delivered?.freezeMs >= 400 && moving ? (p.stalls || 0) + 1 : 0;
            if (!recovery && p.stalls >= 2 && desired.fps > 30)
                recovery = p.videoRecovery = {height:full, good:0};
            if (!recovery) return;
            if (delivered?.freezeMs >= 150) { recovery.good=0; return; }
            const target = Math.min(30, this.quality.fps, settings.frameRate || 30);
            const nearTarget = delivered && delivered.fps >= target * .88 && Math.min(delivered.width || delivered.height, delivered.height) >= recovery.height * .9;
            // Static content has no 30 distinct frames to confirm. Use sustained spare capacity instead.
            const quiet = outgoing.captureFps > 0 && outgoing.captureFps < target * .8 && loss < 1
                && delivered && delivered.fps > 0 && delivered.fps >= outgoing.captureFps * .85;
            recovery.good = (nearTarget || quiet) && loss < 2 && p.videoBudget.goodSince !== null ? recovery.good + 1 : 0;
            if (recovery.good < (quiet && !nearTarget ? 6 : 3) || height < recovery.height) return;
            if (recovery.height >= full) { p.videoRecovery = null; return; }
            if (height === recovery.height) return;
            recovery.height = Math.min(height, full, recovery.height < 720 ? 720 : full);
            recovery.good = 0;
        }
        async adaptVideo(stats) {
            const screen = this.tracks.screen;
            if (!screen) return;
            const now = Date.now();
            const before = videoRates(this.peers.values(), this.quality, now);
            const samples = new Map(stats.map(sample => [sample.id, sample]));
            const observations = new Map();
            const maximum = this.quality.bitrate * 1_000_000;
            // First measure all paths, then apply a single coherent allocation.
            for (const [p, allocatedBps] of before) {
                const sample = samples.get(p.id);
                if (!this.quality.adaptive || !allocatedBps || !sample?.protocol || p.pc.connectionState !== 'connected') continue;
                const sent = sample.media.filter(m => m.direction === 'send' && m.kind !== 'camera');
                const outgoing = sent.find(m => m.kind === 'screen');
                if (!outgoing?.width || !outgoing.height) continue;
                const soundRate = sent.find(m => m.kind === 'sound')?.bitrate ?? SOUND_BITRATE;
                const feedback = now - p.delivered?.at < 5500 && p.delivered !== p.lastDelivery ? p.delivered : null;
                const policy = p.sendPolicy ||= new protection.SendPolicy();
                const videoLoss = feedback?.loss ?? (outgoing.remoteLossFresh ? outgoing.remoteLoss : undefined);
                // The original voice sender stays active during alternate-route monitoring.
                // RED can roughly double the Opus payload. Account for measured bytes
                // without charging peers using ordinary Opus for a second copy.
                const voiceRate = sample.primaryVoiceBps ?? sent.find(m => m.kind === 'voice')?.bitrate;
                const voiceReserve = Number.isFinite(voiceRate) ? Math.min(144_000, Math.max(VOICE_BITRATE, voiceRate)) : VOICE_BITRATE;
                policy.observe({now, mbps:sample.availableMbps, rtt:sample.rttMs, loss:videoLoss, feedback,
                    voiceReserve:this.tracks.voice?.enabled ? voiceReserve : 0,
                    outgoing, auto:this.quality.codec === 'auto', sound:this.tracks.sound?.enabled});
                const soundLimit = p.soundRejected ? SOUND_BITRATE : policy.sound;
                const audioReserve = (this.tracks.voice?.enabled ? voiceReserve : 0)
                    + (this.tracks.sound?.enabled ? Math.min(soundLimit, Math.max(128_000, soundRate * 1.15)) : 0);
                const remoteLoss = Math.max(feedback?.loss ?? 0, ...sent.map(m =>
                    m.remoteLossFresh && Number.isFinite(m.remoteLoss) && !(sample.voiceRoute && m.kind === 'voice') ? m.remoteLoss : 0));
                const deliveryStable = p.videoRecovery?.good >= 2 && remoteLoss < 2 && this.quality.mode !== 'detail';
                p.videoBudget.update({ ...sample, allocatedBps, remoteLoss, audioReserve, deliveryStable,
                    longLoss: policy.longLoss,
                    receiverProgress: feedback?.fps > 0 && feedback.freezeMs < 150,
                    sentVideoBps: outgoing.bitrate }, maximum, now);
                observations.set(p, { outgoing, remoteLoss });
            }
            const rates = videoRates(this.peers.values(), this.quality, now);
            const viewers = [...rates.values()].filter(Boolean).length;
            const changes = [];
            for (const [p, rate] of rates) {
                const sample = samples.get(p.id);
                const data = observations.get(p);
                if (data) this.updateVideoRecovery(p, data.outgoing, data.remoteLoss, now, rate);
                if (data || before.get(p) !== rate) changes.push(this.applySenderQuality(p, 'screen'));
                if (!sample) continue;
                sample.videoViewers = viewers;
                sample.videoCeilingMbps = rate / 1_000_000;
                if (!rate) {
                    sample.videoBudgetReason = 'paused';
                    continue;
                }
                const profile = this.encodingQuality(p);
                sample.videoBudgetReason = !this.quality.adaptive ? 'manual' :
                    rate < p.videoBudget.bps ? 'shared' : p.videoBudget.reason;
                sample.videoTargetFps = profile.fps;
                sample.videoTargetWidth = profile.width;
                sample.videoTargetHeight = profile.height;
                sample.audioReserveKbps = p.videoBudget.audioReserve / 1000;
                sample.soundLimitKbps = this.tracks.sound?.enabled ? this.soundLimit(p)/1000 : undefined;
                sample.repairRequested = !!p.sendPolicy?.protect;
                if (now - p.delivered?.at < 5500) {
                    sample.deliveredFps = p.delivered.fps;
                    sample.deliveredHeight = p.delivered.height;
                    sample.deliveredLoss = p.delivered.loss;
                    sample.deliveredFreezeMs = p.delivered.freezeMs;
                }
            }
            await Promise.all(changes);
        }
        attachData(p, channel) {
            if (this.peers.get(p.id) !== p) { channel.close(); return; }
            if(/^friends-file-v1:[a-f0-9-]{36}$/.test(channel.label)){this.emit('filechannel',{id:p.id,name:p.name,channel});return;}
            if (channel.label === 'friends-chat-image-v1') {
                this.emit('imagechannel', { id: p.id, name: p.name, channel });
                return;
            }
            if (channel.label !== 'friends-chat') return;
            p.channel = channel;
            channel.onopen = () => {
                if (this.peers.get(p.id) !== p) return;
                channel.send(JSON.stringify({
                    type: 'hello', version: '2.5.0', identity: this.uuid, // Compatibility level.
                    productVersion: this.productVersion, chatSession: this.chatSession, chatAck: 1,
                    camera: 1, screenFeedback: 1, participants: MAX_PARTICIPANTS, control: 2, chatImage: 1, friendRequests: 1,
                    lanSummary: this.networkHealth?.probe ? 1 : 0,
                    voiceRoute: this.voiceRoutes ? 1 : 0, voiceRouteSignal: this.voiceRoutes ? 2 : 0,
                    voiceRouteRelief: this.voiceRoutes ? 1 : 0,
                }));
                this.emit('dataready', { id: p.id });
            };
            channel.onmessage = event => {
                if (this.peers.get(p.id) !== p || typeof event.data !== 'string' || event.data.length > 10000) return;
                let data;
                try { data = JSON.parse(event.data); } catch { return; }
                if (!data) return;
                if (data.type === 'hello' && typeof data.version === 'string' && data.version.length < 32) {
                    p.clientVersion = data.version;
                    p.productVersion = typeof data.productVersion==='string' ? data.productVersion.slice(0,32) : null;
                    p.chatSession = data.chatAck===1 ? stableIdentity(data.chatSession) : null;
                    p.screenFeedback = data.screenFeedback === 1;
                    p.controlProtocol = data.control;
                    p.chatImage = data.chatImage === 1;
                    p.friendRequests = data.friendRequests === 1;
                    p.lanCapable = data.lanSummary === 1;
                    p.voiceRouteCapable = data.voiceRoute === 1;
                    p.voiceRouteSignal ||= data.voiceRouteSignal === 2;
                    p.voiceRouteRelief = data.voiceRouteRelief === 1;
                    // Older clients provide their room identity only over the data channel.
                    p.identity ||= stableIdentity(data.identity);
                    if (p.identity && !this.keepLatestPeer(p)) return;
                    p.cameraCapable = data.camera === 1 && !!p.tx.camera;
                    if (p.tx.camera && this.tracks.camera) this.syncCamera(p).catch(e=>this.fail(e));
                    this.emit('compatibility', { id: p.id, version: data.version, control: data.control });
                } else if (data.type === 'lan-summary') {
                    this.networkHealth?.receive(p, data.summary);
                } else if (data.type === 'screen-feedback' && Number.isFinite(data.fps) && data.fps >= 0 && data.fps <= 240
                    && Number.isFinite(data.height) && data.height > 0 && data.height <= 16384) {
                    if (!this.tracks.screen || p.remoteVideoEnabled === false) return;
                    p.delivered = { fps:data.fps, height:data.height, at:Date.now(),
                        loss: Number.isFinite(data.loss) && data.loss >= 0 && data.loss <= 100 ? data.loss : undefined,
                        freezeMs: Number.isFinite(data.freezeMs) && data.freezeMs >= 0 && data.freezeMs <= 60000 ? data.freezeMs : undefined };
                } else if (data.type === 'voice-route') {
                    void this.voiceRoutes?.receive(p, data).catch(() => this.voiceRoutes?.failed(p, undefined, 'negotiation-error'));
                } else if (data.type === 'peer-leaving') {
                    if (this.peers.get(p.id) === p) this.removePeer(p.id);
                } else if (data.type === 'viewer' && typeof data.video === 'boolean') {
                    if (p.remoteVideoEnabled === data.video) return;
                    p.remoteVideoEnabled = data.video;
                    p.sendPolicy?.reset();
                    p.delivered = p.lastDelivery = null;
                    p.stalls = 0;
                    if (p.videoRecovery) p.videoRecovery.good = 0;
                    this.emit('viewer-request', { id:p.id, reason:data.video ? 'watching' : data.reason });
                    for (const other of this.peers.values()) {
                        this.applySenderQuality(other, 'screen').catch(error => this.fail(error));
                    }
                } else if (['chat', 'chat-ack', 'state', 'control', 'friend-request'].includes(data.type)) {
                    this.emit('data', { id: p.id, name: p.name, data });
                }
            };
        }
        keepLatestPeer(p) {
            const matching = [...this.peers.values()].filter(peer => peer.identity === p.identity);
            const newest = matching.reduce((latest, peer) => peer.sequence > latest.sequence ? peer : latest, p);
            for (const peer of matching) {
                if (p.identity === this.uuid || peer !== newest) this.removePeer(peer.id);
            }
            return this.peers.get(p.id) === p;
        }
        sendData(data) {
            const value=JSON.stringify(data);if(value.length>10000)throw new Error('消息过长');
            let sent=false;for(const p of this.peers.values())if(p.channel?.readyState==='open'){p.channel.send(value);sent=true;}return sent;
        }
        requestPeerVideo(id, enabled, reason) {
            return this.sendPeerData(id, { type: 'viewer', video: enabled, reason });
        }
        sendPeerData(id, payload) {
            const channel = this.peers.get(id)?.channel;
            if (channel?.readyState !== 'open') return false;
            try {
                const value = JSON.stringify(payload);
                if (value.length > 10000) return false;
                channel.send(value);
                return true;
            } catch {
                return false;
            }
        }
        sendVoiceRouteSignal(p, payload) {
            if (!p.voiceRouteSignal || !this.canSignal(p)) return false;
            this.socket.emit('relaySDP', { peer_id:p.id, session_description:{ type:VOICE_ROUTE_DESCRIPTION, payload } });
            return true;
        }
        openImageChannel(id) {
            const peer = this.peers.get(id);
            if (!peer?.chatImage || peer.channel?.readyState !== 'open') {
                throw new Error('此成员尚未连接图片聊天');
            }
            return peer.pc.createDataChannel('friends-chat-image-v1', { ordered: true });
        }
        sendControl(peer,payload){
            const channel=this.peers.get(peer)?.channel;
            if(channel?.readyState!=='open')return false;
            const inputType=payload.input?.type;
            const transient=(payload.action==='pointers'&&payload.cursors?.length>0)||
                (payload.action==='input'&&(inputType==='move'||inputType==='ping'))||payload.action==='busy';
            if(channel.bufferedAmount>16384&&transient)return false;
            const value=JSON.stringify({type:'control',payload});
            if(value.length>2000)return false;
            try{channel.send(value);return true;}catch{return false;}
        }
        openFileChannel(peer,id){
            const p=this.peers.get(peer);if(!p||p.pc.connectionState!=='connected')throw new Error('请等朋友连接成功后再发送文件');
            if(!/^[a-f0-9-]{36}$/.test(id))throw new Error('无效的文件编号');
            return p.pc.createDataChannel('friends-file-v1:'+id,{ordered:true});
        }
        async negotiate(p) {
            if (!this.canSignal(p)) return;
            try {
                p.makingOffer = true;
                const offer = await p.pc.createOffer();
                if (!this.canSignal(p)) return;
                await p.pc.setLocalDescription({ type: offer.type, sdp: tuneSdp(offer.sdp, this.encodingQuality(p)) });
                p.localOfferAt = Date.now();
                if (this.canSignal(p)) this.socket.emit('relaySDP', { peer_id: p.id, session_description: p.pc.localDescription.toJSON() });
            } finally { p.makingOffer = false; }
        }
        receiveDescription({ peer_id, session_description }) {
            const p = this.peers.get(peer_id);
            if (!p) return Promise.resolve();
            if (session_description?.type === VOICE_ROUTE_DESCRIPTION) {
                if (!p.voiceRouteSignal || session_description.payload?.type !== 'voice-route') return Promise.resolve();
                return this.voiceRoutes?.receive(p, session_description.payload)
                    .catch(() => this.voiceRoutes?.failed(p, undefined, 'negotiation-error')) ?? Promise.resolve();
            }
            p.queue = p.queue.catch(() => {}).then(async () => {
                const pc = p.pc, d = session_description;
                if (p.retiring || this.peers.get(peer_id) !== p || !d || !['offer', 'answer'].includes(d.type)) return;
                if (d.type === 'answer' && pc.signalingState !== 'have-local-offer') return;
                // The remote viewer may detect loss that our own statistics cannot see.
                const previousIce = pc.remoteDescription?.sdp?.match(/^a=ice-ufrag:(.+)$/m)?.[1];
                if (d.type === 'offer' && previousIce && d.sdp?.match(/^a=ice-ufrag:(.+)$/m)?.[1] !== previousIce
                    && pc.connectionState === 'connected') {
                    p.nextRouteCheck = Date.now() + 180000;
                    p.routeSamples = [];
                    pc.setConfiguration({ ...pc.getConfiguration(), iceServers: p.allIce });
                }
                const ready = !p.makingOffer && (pc.signalingState === 'stable' || p.settingAnswer);
                const collision = d.type === 'offer' && !ready;
                p.ignoreOffer = !p.polite && collision;
                if (p.ignoreOffer) return;
                p.settingAnswer = d.type === 'answer';
                try { await pc.setRemoteDescription(d); }
                finally { p.settingAnswer = false; }
                p.localOfferAt = null;
                p.routeOffer = null;
                for (const candidate of p.ice.splice(0)) await pc.addIceCandidate(candidate);
                if (d.type === 'offer') {
                    // Reuse the offer's transceivers on the answerer. Preallocating
                    // addTransceiver() slots here would produce extra m-lines.
                    const slots = pc.getTransceivers();
                    for (let i = 0; i < KINDS.length; i++) {
                        const kind = KINDS[i];
                        p.tx[kind] = slots.find(t => t.mid === String(i));
                        if (kind === 'camera' && !p.tx[kind]) continue; // 2.8.4 and earlier
                        if (!p.tx[kind]) throw new Error('音轨布局不兼容，请双方都使用增强版。');
                        p.tx[kind].direction = 'sendrecv';
                        if (kind === 'camera') {
                            await this.syncCamera(p);
                            continue;
                        }
                        await p.tx[kind].sender.replaceTrack(this.tracks[kind]);
                        if (this.streams[kind]) p.tx[kind].sender.setStreams(this.streams[kind]);
                    }
                    this.setCodecs(p);
                    const answer = await pc.createAnswer();
                    await pc.setLocalDescription({ type: answer.type, sdp: tuneSdp(answer.sdp, this.encodingQuality(p)) });
                    if (this.canSignal(p)) this.socket.emit('relaySDP', { peer_id: p.id, session_description: pc.localDescription.toJSON() });
                }
                await this.applySenderQuality(p);
                await this.restartForRelay(p);
            });
            return p.queue;
        }
        async receiveIce({ peer_id, ice_candidate }) {
            const p = this.peers.get(peer_id);
            if (!p || p.retiring || p.ignoreOffer) return;
            if (!p.pc.remoteDescription) { p.ice.push(ice_candidate); return; }
            await p.pc.addIceCandidate(ice_candidate);
        }
        syncCamera(p) {
            // A late hello, renegotiation or fast device switch must never
            // reattach an old track after the owner has turned capture off.
            p.cameraQueue = (p.cameraQueue || Promise.resolve()).catch(()=>{}).then(async()=>{
                if (this.peers.get(p.id) !== p || !p.tx.camera) return;
                const track = p.cameraCapable ? this.tracks.camera : null;
                const sender = p.tx.camera.sender;
                if (sender.track !== track) await sender.replaceTrack(track);
                if (track) await this.applySenderQuality(p, 'camera');
            });
            return p.cameraQueue;
        }
        async adaptCameras(stats) {
            if (!this.tracks.camera) return;
            await Promise.all(stats.map(async sample=>{
                const p = this.peers.get(sample.id);
                if (!p?.cameraCapable || p.pc.connectionState !== 'connected') return;
                const tier = cameraTier(sample, this.tracks.screen && p.remoteVideoEnabled !== false);
                const current = p.cameraTier ?? 3;
                p.cameraGood = tier > current ? (p.cameraGood || 0)+1 : 0;
                if (tier < current || p.cameraGood >= 3) {
                    p.cameraTier = Math.min(tier, current+1);
                    p.cameraGood = 0;
                    await this.applySenderQuality(p,'camera');
                }
            }));
        }
        async setTrack(kind, track, stream = null) {
            if (!KINDS.includes(kind)) throw new Error('Unknown media kind');
            if (kind === 'screen' && this.tracks.screen !== track) {
                for (const p of this.peers.values()) {
                    p.videoRecovery = p.delivered = p.lastDelivery = null;
                    p.sendPolicy?.reset();
                    p.videoBudget = new VideoBudget();
                    p.stalls = 0;
                }
            }
            this.tracks[kind] = track || null;
            this.streams[kind] = track ? (stream || new MediaStream([track])) : null;
            if (track && 'contentHint' in track) track.contentHint = kind === 'camera' ? 'motion' : kind === 'screen' ? videoHint(this.quality.mode) : kind === 'sound' ? 'music' : 'speech';
            await Promise.all([...this.peers.values()].map(async p => {
                if (kind === 'camera') return this.syncCamera(p);
                if (kind === 'voice') await this.voiceRoutes?.updateTrack(p);
                if (!p.tx[kind]) return;
                await p.tx[kind].sender.replaceTrack(track || null);
                if (track) await this.applySenderQuality(p);
                else if (kind === 'screen') await this.applySenderQuality(p, 'screen');
            }));
        }
        applySenderQuality(p, onlyKind) {
            p.qualityQueue = (p.qualityQueue || Promise.resolve()).catch(() => {}).then(() => this.setSenderQuality(p, onlyKind));
            return p.qualityQueue;
        }
        soundLimit(p) {
            return this.quality.adaptive && this.tracks.screen && p.remoteVideoEnabled !== false &&
                !p.soundRejected ? p.sendPolicy?.sound ?? SOUND_BITRATE : SOUND_BITRATE;
        }
        async setSenderQuality(p, onlyKind) {
            if (this.peers.get(p.id) !== p || p.pc.connectionState === 'closed') return;
            const kinds = onlyKind === 'screen' ? ['sound','screen','camera'] : onlyKind ? [onlyKind] : KINDS;
            for (const kind of kinds) {
                const sender = p.tx[kind]?.sender;
                if (!sender) continue;
                if (!sender.track || p.pc.signalingState !== 'stable') continue;
                const params = sender.getParameters();
                if (!params.encodings?.length) continue;
                if (kind === 'camera') {
                    const sharing = this.tracks.screen && p.remoteVideoEnabled !== false;
                    const limit = Math.min(p.cameraTier ?? 3, sharing ? 2 : this.peers.size > 1 ? 3 : 4);
                    const tier = cameraProfiles[limit];
                    const {width,height,frameRate} = sender.track.getSettings();
                    const scaleResolutionDownBy = Math.max(1,(Math.min(width,height) || 0)/tier.height);
                    const target = {priority:'very-low', maxBitrate:tier.bitrate, maxFramerate:Math.min(frameRate || 30,tier.fps), scaleResolutionDownBy};
                    if (params.encodings.every(enc=>Object.keys(target).every(k=>enc[k] === target[k]))) continue;
                    for (const enc of params.encodings) Object.assign(enc,target);
                    params.degradationPreference = 'balanced';
                    try { await sender.setParameters(params); }
                    catch { if (!p.cameraWarning) this.emit('warning',{message:'摄像头暂时使用系统默认画质'}); p.cameraWarning=true; }
                    continue;
                }
                const profile = kind === 'screen' ? this.encodingQuality(p) : null;
                const active = p.remoteVideoEnabled !== false;
                const bitrate = profile ? Math.round(profile.bitrate * 1_000_000) : kind === 'sound' ? this.soundLimit(p) : VOICE_BITRATE;
                const policy = profile && p.sendPolicy;
                const desired = policy && policy.codec(params, this.quality.codec);
                const switchCodec = desired && params.encodings.some(enc => enc.codec?.mimeType !== desired.mimeType);
                const sameEncodings = params.encodings.every(enc => enc.maxBitrate === bitrate
                    && (!profile || ((enc.active !== false) === active && enc.maxFramerate === profile.fps && enc.scaleResolutionDownBy === profile.scale)));
                if (!switchCodec && sameEncodings && (!profile || params.degradationPreference === profile.degradation)) continue;
                for (const enc of params.encodings) {
                    if (switchCodec) enc.codec = desired;
                    enc.maxBitrate = bitrate;
                    if (profile) {
                        enc.active = active;
                        enc.maxFramerate = profile.fps;
                        enc.scaleResolutionDownBy = profile.scale;
                    }
                }
                if (profile) params.degradationPreference = profile.degradation;
                try {
                    await sender.setParameters(params);
                    if (switchCodec) {
                        const applied = sender.getParameters().encodings[0]?.codec;
                        if (applied?.mimeType !== desired.mimeType) throw new Error('编码切换未生效');
                        policy.override = true;
                    }
                } catch (error) {
                    if (switchCodec) {
                        // Retry with a fresh transaction ID and the current codec.
                        policy.protect = policy.override = false;
                        policy.blocked = true;
                        return this.setSenderQuality(p, 'screen');
                    }
                    if (kind === 'sound') p.soundRejected = true;
                    this.emit('warning', { message: '浏览器未接受部分编码参数：' + error.message });
                }
            }
        }
        async updateQuality(quality) {
            const codecChanged = quality.codec && quality.codec !== this.quality.codec;
            this.quality = { ...this.quality, ...quality };
            const screen = this.tracks.screen;
            if (screen) {
                screen.contentHint = videoHint(this.quality.mode);
                await screen.applyConstraints(displayConstraints(this.quality).video);
            }
            for (const p of this.peers.values()) {
                if (codecChanged || !this.quality.adaptive) p.sendPolicy?.reset();
                await this.applySenderQuality(p);
                // Only renegotiate when changing codec, not on every bitrate change.
                if (codecChanged) { this.setCodecs(p); if (p.pc.signalingState === 'stable') await this.negotiate(p); }
            }
        }
        retirePeer(id) {
            const p = this.peers.get(id);
            if (!p || p.retiring) return;
            if (!p.wasConnected && p.pc.connectionState !== 'connected') {
                this.removePeer(id);
                return;
            }
            p.retiring = true;
            if (!p.voiceRoute?.active) this.voiceRoutes?.end(p, 'unchanged', false, false);
            clearTimeout(p.recoveryTimer);
            const checkMedia = () => {
                if (this.peers.get(id) !== p) return;
                const live = p.pc.connectionState === 'connected' && ['connected', 'completed'].includes(p.pc.iceConnectionState);
                if (live) p.retireTimer = setTimeout(checkMedia, this.peerGraceMs);
                else this.removePeer(id);
            };
            p.retireTimer = setTimeout(checkMedia, this.peerGraceMs);
            this.emit('peer-detached', { id });
        }
        removePeer(id, replaced=false) {
            const p = this.peers.get(id); if (!p) return;
            this.finishRouteReview(p);
            this.voiceRoutes?.end(p, 'returned', false, false);
            clearTimeout(p.fallbackTimer);
            clearTimeout(p.recoveryTimer);
            clearTimeout(p.retireTimer);
            p.pc.onconnectionstatechange = null;
            p.pc.close(); this.peers.delete(id); this.previous.delete(id);
            for(const other of this.peers.values())this.applySenderQuality(other).catch(error=>this.fail(error));
            this.emit('peerleft', { id, replaced });
        }
        resetPeers() { for (const id of [...this.peers.keys()]) this.removePeer(id); }
        leave() {
            for (const id of this.peers.keys()) this.sendPeerData(id, { type:'peer-leaving' });
            const socket = this.socket; this.socket = null;
            this.signalState = 'idle';
            socket?.removeAllListeners(); socket?.disconnect();
            this.resetPeers(); this.chatSession=crypto.randomUUID(); this.emit('left', {});
        }
        async stats() {
            const output = [];
            for (const p of this.peers.values()) {
                let reports;
                try { reports = await p.pc.getStats(); }
                catch (error) { if (this.peers.get(p.id) !== p) continue; throw error; }
                if (this.peers.get(p.id) !== p) continue;
                const {now,media,pair} = measureRtc(reports, this.previous.get(p.id) || new Map(),
                    mid => KINDS.find(kind => p.tx[kind]?.mid === mid));
                this.previous.set(p.id, now);
                const local = pair && reports.get(pair.localCandidateId), remote = pair && reports.get(pair.remoteCandidateId);
                if (p.selectedPair && pair?.id && p.selectedPair !== pair.id) {
                    p.videoBudget = new VideoBudget();
                    p.sendPolicy?.reset();
                    p.playback?.reset(p.tx);
                    p.delivered = p.lastDelivery = p.videoRecovery = null;
                    p.stalls = 0;
                    p.routeSamples = [];
                }
                p.selectedPair = pair?.id;
                const sample = { id: p.id, name: p.name, state: p.pc.connectionState,
                    iceState: p.pc.iceConnectionState, relayProtocol: local?.relayProtocol || remote?.relayProtocol,
                    path: !pair ? '等待连接' : local?.candidateType === 'relay' || remote?.candidateType === 'relay' ? 'TURN 中继' : 'P2P 直连',
                    protocol: local?.protocol || '', rttMs: pair?.currentRoundTripTime === undefined ? null : pair.currentRoundTripTime * 1000,
                    availableMbps: pair?.availableOutgoingBitrate === undefined ? null : pair.availableOutgoingBitrate / 1000000,
                    videoCeilingMbps: p.videoBudget?.bps / 1_000_000,
                    videoBudgetReason: p.videoBudget?.reason,
                    media };
                const job = p.voiceRoute;
                this.voiceRoutes?.observe(p, sample, Date.now());
                if (job?.active && p.voiceRoute === job) {
                    let voiceReports;
                    try { voiceReports = await job.pc.getStats(); } catch {}
                    if (voiceReports && p.voiceRoute === job) {
                        const route = measureRtc(voiceReports, job.previous || new Map(), () => 'voice');
                        job.previous = route.now;
                        const routeRtt = route.pair?.currentRoundTripTime === undefined ? null : route.pair.currentRoundTripTime * 1000;
                        if (route.pair && this.voiceRoutes.reviewActive(p, job, { media:route.media, rttMs:routeRtt }, sample, Date.now())) {
                            const from = voiceReports.get(route.pair.localCandidateId);
                            const to = voiceReports.get(route.pair.remoteCandidateId);
                            sample.voiceRoute = { path:from?.candidateType === 'relay' || to?.candidateType === 'relay' ? 'TURN 中继' : 'P2P 直连',
                                rttMs:routeRtt };
                            sample.primaryVoiceBps = media.find(m => m.kind === 'voice' && m.direction === 'send')?.bitrate;
                            sample.media = [...media.filter(row => row.kind !== 'voice'), ...route.media];
                        }
                    }
                }
                if (this.peers.get(p.id) === p) output.push(sample);
            }
            return output;
        }
    }
    return { Conference, cameraTier, tuneSdp, displayConstraints, codecOrder, defaults, KINDS,videoHint,degradationFor,directIceServers,MAX_PARTICIPANTS,peerVideoBudget,videoRates,VideoBudget,videoFrameTarget,videoProfile };
});
