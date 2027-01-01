(function (root, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.FriendsShareProtection = api;
})(typeof window === 'object' ? window : globalThis, function () {
    'use strict';

    const targets = [null, 100, 200, 400, 800];
    function severity(video) {
        // A still desktop or a single lost packet in a small sample is not a stall.
        const loss = video.lossMeasured && video.intervalPackets >= 30 ? video.loss : 0;
        const jitter = video.jitterMs || 0;
        const stalled = video.freezeMs >= 150;
        if (stalled && (jitter >= 180 || loss >= 18)) return 4;
        if (jitter >= 100 || (stalled && loss >= 8)) return 3;
        if (jitter >= 45 || loss >= 5 || (stalled && loss >= 2)) return 2;
        return jitter >= 22 || loss >= 2 ? 1 : 0;
    }

    // This state belongs to one remote screen, never the microphone.
    class Playback {
        constructor() {
            this.level = this.rising = this.falling = 0;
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
            this.rising = this.falling = this.last = 0;
            if (this.level) this.apply(tx, 0);
        }
        observe(tx, video, now, withSound = true) {
            if (this.last && now - this.last > 6500) this.reset(tx);
            this.last = now;
            // Very deep targets can diverge between NetEq audio and the video
            // decoder. Reserve the last tier for silent viewing only.
            const cap = withSound ? 3 : 4;
            if (this.level > cap) this.apply(tx, cap);
            const next = video && video.bitrate > 0 ? Math.min(cap, severity(video)) : 0;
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
            this.cooldown = 0;
        }
        observe({now, mbps, rtt, loss, outgoing, auto, sound}) {
            if (this.last && now - this.last > 6500) this.reset();
            this.last = now;
            const measured = Number.isFinite(mbps) && mbps >= 0;
            const wanted = measured ? soundLimit(mbps) : this.sound;
            this.down = wanted < this.sound ? this.down+1 : 0;
            this.up = measured && soundLimit(mbps*.85) > this.sound && !(loss >= 3) ? this.up+1 : 0;
            if (!sound || this.down >= 2 || this.up >= 3) {
                this.sound = sound ? wanted : fullSound;
                this.down = this.up = 0;
            }
            // Chromium can protect VP8 with RED/ULPFEC alongside retransmission.
            // Leave hardware H.264 alone on clean, saturated or CPU-limited paths.
            const cpu = outgoing.limitation === 'cpu' || outgoing.encodeMs > 30;
            const room = measured && mbps >= 1.4 && outgoing.bitrate > 0 &&
                mbps*1e6 > outgoing.bitrate*1.25 + this.sound + 144000;
            const usable = rtt > 0 && rtt < 320 && !cpu;
            this.bad = usable && room && loss >= 3 && loss < 25 ? this.bad+1 : 0;
            this.good = Number.isFinite(loss) && loss < 1.5 ? this.good+1 : 0;
            const full = measured && (mbps < .95 || outgoing.bitrate > mbps*900000);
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
