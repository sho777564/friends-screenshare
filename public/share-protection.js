(function (root, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.FriendsShareProtection = api;
})(typeof window === 'object' ? window : globalThis, function () {
    'use strict';

    const targets = [null, 100, 200, 400, 800];
    // At 180p a two-second report can contain only a handful of packets.
    // Accumulate small reports by packet count, never as a mean of percentages.
    class LossWindow {
        constructor() { this.samples = []; }
        add(video, now) {
            const n = video?.intervalPackets;
            if (!video?.lossMeasured || !(video.bitrate > 0) || !(n > 0) || !Number.isFinite(video.loss)) return;
            if (n >= 30) {
                if (video.loss < 4) this.samples.length = 0;
                return video.loss;
            }
            this.samples = this.samples.filter(s => now >= s.at && now - s.at < 8000);
            if (this.samples.at(-1)?.at !== now) this.samples.push({at:now, n, lost:Math.round(n*video.loss/100)});
            const total = this.samples.reduce((sum,s)=>sum+s.n,0);
            if (total >= 30) return this.samples.reduce((sum,s)=>sum+s.lost,0)*100/total;
        }
    }

    function severity(video, rtt) {
        const loss = video.windowLoss ?? 0;
        const jitter = video.jitterMs || 0;
        const stalled = video.freezeMs >= 150;
        if (stalled && (jitter >= 180 || loss >= 18)) return 4;
        // A retransmission needs at least one RTT. High RTT by itself isn't loss.
        const repairs = video.nack > 0 || video.retransmitted > 0;
        const late = stalled && repairs || (video.nack > 0 && Number.isFinite(video.fps) && video.fps <= 8);
        if (rtt >= 210 && (loss >= 5 || late)) return 3;
        if (jitter >= 100 || (stalled && loss >= 8)) return 3;
        if (jitter >= 45 || loss >= 5 || (stalled && loss >= 2)) return 2;
        return jitter >= 22 || loss >= 2 ? 1 : 0;
    }

    // This state belongs to one remote screen, never the microphone.
    class Playback {
        constructor() {
            this.level = this.rising = this.falling = 0;
            this.window = new LossWindow();
        }
        apply(tx, level) {
            const receivers = [tx.screen?.receiver, tx.sound?.receiver].filter(Boolean);
            if (receivers.length !== 2 || !receivers.every(r => 'jitterBufferTarget' in r)) return;
            if (this.level === level && this.video === receivers[0] && this.audio === receivers[1]) return;
            try {
                for (const receiver of receivers) receiver.jitterBufferTarget = targets[level];
                [this.video, this.audio] = receivers;
                this.level = level;
            } catch {
                for (const receiver of receivers) {
                    try { receiver.jitterBufferTarget = null; } catch {}
                }
                this.level = 0;
            }
        }
        reset(tx) {
            this.rising = this.falling = this.last = this.lastEvidence = 0;
            this.window.samples.length = 0;
            if (this.level) this.apply(tx, 0);
        }
        observe(tx, video, now, withSound = true, rtt) {
            if (this.last && now - this.last > 6500) this.reset(tx);
            this.last = now;
            // Very deep targets can diverge between NetEq audio and the video
            // decoder. Reserve the last tier for silent viewing only.
            const cap = withSound ? 3 : 4;
            if (this.level > cap) this.apply(tx, cap);
            if (video) video.windowLoss = this.window.add(video, now);
            const next = video && video.bitrate > 0 ? Math.min(cap, severity(video, rtt)) : 0;
            if (next || Number.isFinite(video?.windowLoss)) this.lastEvidence = now;
            // Missing evidence for a few seconds is not evidence of recovery.
            else if (this.level && now-this.lastEvidence < 8000) return targets[this.level];
            this.rising = next > this.level ? this.rising + 1 : 0;
            this.falling = next < this.level ? this.falling + 1 : 0;
            if (this.rising >= 2 || this.falling >= 3) {
                this.apply(tx, this.rising ? Math.min(next, this.previous) : this.level - 1);
                this.rising = this.falling = 0;
            }
            this.previous = next;
            return targets[this.level];
        }
    }

    const fullSound = 256000;
    function soundLimit(mbps) {
        return mbps < .56 ? 64000 : mbps < 1.15 ? 96000 : mbps < 2.1 ? 160000 : fullSound;
    }
    const find = (list, name) => list?.find(c => c.mimeType?.toLowerCase() === 'video/'+name);

    // One policy per viewer. No SDP changes, no global capture/volume changes.
    class SendPolicy {
        constructor() {
            this.reset();
        }
        reset() {
            this.sound = fullSound;
            this.down = this.up = this.bad = this.good = this.pressure = this.last = 0;
            this.protect = false;
            this.cooldown = this.longLoss = this.lastDamage = this.lastNack = this.minRtt = this.previousRtt = 0;
            this.rescue = false;
        }
        observe({now, mbps, rtt, loss, outgoing, auto, sound, feedback, voiceReserve = 144000}) {
            if (this.last && now - this.last > 6500) this.reset();
            this.last = now;
            const measured = Number.isFinite(mbps) && mbps >= 0;
            // This branch needs actual receiver trouble, not just a distant peer.
            // Estimate room for both audio tracks and repair overhead before
            // attempting a smaller VP8 stream. Stop at the first sign of a queue.
            const stable = rtt >= 210 && rtt <= 420 && this.previousRtt > 0 &&
                rtt <= this.previousRtt+35 && (!this.minRtt || rtt <= this.minRtt+55);
            if (rtt > 0) this.minRtt = this.minRtt ? Math.min(rtt, this.minRtt + 1) : rtt;
            this.previousRtt = rtt;
            const cpu = outgoing.limitation === 'cpu' || outgoing.encodeMs > 30;
            const trouble = !cpu && feedback && (feedback.freezeMs >= 200 || feedback.height <= 360 && feedback.fps < 18);
            const safe = measured && mbps >= .32 && mbps*1e6*.80 >= voiceReserve + (sound ? 64000 : 0) + 125000;
            // Successful retries can mask loss while too few frames arrive on time.
            // Require a moving source and recent repair requests, never fps alone.
            if (outgoing.nack > 0) this.lastNack = now;
            const starved = this.lastNack > 0 && now-this.lastNack <= 4500 &&
                outgoing.captureFps >= 12 && feedback?.height <= 270 && feedback.fps <= 8 &&
                feedback.fps <= outgoing.captureFps/2;
            // Stay in recovery through moderate loss rather than oscillating
            // between 180p and 360p on either side of the entry threshold.
            const damagedVideo = loss >= (this.rescue ? 2 : 4) || starved;
            const impaired = stable && safe && trouble && damagedVideo && !(loss >= 25);
            this.longLoss = impaired ? this.longLoss+1 : 0;
            if (impaired) this.lastDamage = now;
            if (this.longLoss >= 2) this.rescue = true;
            if (!stable || !safe || cpu || loss >= 25 || now-this.lastDamage >= 12000 ||
                (!impaired && this.good >= 4 && loss < 1.5)) this.rescue = false;
            const wanted = this.rescue ? Math.min(soundLimit(mbps),96000) : measured ? soundLimit(mbps) : this.sound;
            this.down = wanted < this.sound ? this.down+1 : 0;
            this.up = measured && wanted > this.sound && soundLimit(mbps*.85) > this.sound && !(loss >= 3) ? this.up+1 : 0;
            if (!sound || this.down >= 2 || this.up >= 3) {
                this.sound = sound ? wanted : fullSound;
                this.down = this.up = 0;
            }
            // Chromium can protect VP8 with RED/ULPFEC alongside retransmission.
            // Leave hardware H.264 alone on clean, saturated or CPU-limited paths.
            const room = measured && mbps >= 1.4 && outgoing.bitrate > 0 &&
                mbps*1e6 > outgoing.bitrate*1.25 + this.sound + 144000;
            const lowRateRoom = (impaired || this.rescue) && outgoing.bitrate > 0 &&
                outgoing.bitrate*1.35 + voiceReserve + (sound ? this.sound : 0) < mbps*1e6*.93;
            const usable = rtt > 0 && (rtt < 320 || lowRateRoom) && !cpu;
            const damaged = (loss >= 3 && loss < 25) || impaired;
            this.bad = usable && (room || lowRateRoom) && damaged ? this.bad+1 : 0;
            this.good = !impaired && Number.isFinite(loss) && loss < 1.5 ? this.good+1 : 0;
            const full = measured && ((mbps < .95 && !this.rescue) || outgoing.bitrate > mbps*900000);
            this.pressure = cpu || full || rtt >= 450 || loss >= 25 ? this.pressure+1 : 0;
            if (!auto || this.blocked || (this.protect && (this.pressure >= 2 || this.good >= 15))) {
                if (this.protect) this.cooldown = now+60000;
                this.protect = false;
                this.bad = 0;
            } else if (this.bad >= 3 && now >= this.cooldown) this.protect = true;
        }
        // Only select an already negotiated payload. Returning to H.264 requires
        // an explicit codec; merely removing encodings[].codec leaves VP8 active.
        codec(params, preference) {
            const codecs = params.codecs;
            if (this.protect && preference === 'auto') {
                const vp8 = find(codecs,'vp8');
                if (vp8 && find(codecs,'h264') && find(codecs,'red') && find(codecs,'ulpfec') && find(codecs,'rtx')) {
                    return vp8;
                }
                this.protect = false;
            }
            if (!this.override) return;
            return find(codecs, preference === 'auto' ? 'h264' : preference.toLowerCase()) || codecs?.[0];
        }
    }
    return {Playback, SendPolicy, fullSound};
});
