'use strict';

const FRAME = 480;
const RING = 8192;
// The native stream includes a 40 ms analysis delay. Allow another 30 ms for
// submitting a full frame, CPU inference, and scheduling before playout.
const MODEL_DELAY = 1920;
const PLAYOUT_DELAY = 3360;
const PENDING_LIMIT = 6;

class VoiceDenoiseProcessor extends AudioWorkletProcessor {
    constructor() {
        super();
        this.raw = new Float32Array(RING);
        this.clean = new Float32Array(RING);
        this.positions = new Float64Array(RING).fill(-1);
        this.frame = new Float32Array(FRAME);
        this.cursor = 0;
        this.nextOutput = -MODEL_DELAY;
        this.sent = 0;
        this.received = 0;
        this.missingSamples = 0;
        this.mix = 0;
        this.correction = 0;
        this.ready = false;
        this.failed = false;
        this.port.onmessage = ({ data, ports }) => {
            if (data === 'stop') {
                this.stopped = true;
                this.worker?.close();
            } else if (data === 'connect' && !this.worker && ports.length === 1) {
                this.worker = ports[0];
                this.worker.onmessage = event => this.receive(event.data);
                this.worker.start();
            }
        };
    }
    receive(data) {
        if (this.stopped || this.failed) return;
        if (data?.type === 'ready') {
            this.ready = true;
            this.port.postMessage('ready');
        } else if (data?.type === 'failed' || data?.sequence !== this.received) {
            this.fail();
        } else if (data.type === 'frame') {
            this.received++;
            const samples = data.samples;
            if (!samples?.length) return;
            if (!(samples instanceof Float32Array) || samples.length > FRAME) return this.fail();
            for (const sample of samples) {
                const position = this.nextOutput++;
                if (position < 0) continue;
                const slot = position % RING;
                this.clean[slot] = Number.isFinite(sample) ? sample : 0;
                this.positions[slot] = position;
            }
        }
    }
    fail() {
        if (this.failed) return;
        this.failed = true;
        this.worker?.close();
        this.port.postMessage('failed');
    }
    process(inputs, outputs) {
        if (this.stopped) return false;
        const output = outputs[0]?.[0];
        const input = inputs[0]?.[0];
        if (!output) return true;
        if (!this.ready) {
            output.fill(0);
            return true;
        }
        for (let i = 0; i < output.length; i++) {
            const dry = input?.[i] || 0;
            this.raw[this.cursor % RING] = dry;
            const offset = this.cursor % FRAME;
            if (!this.failed) {
                this.frame[offset] = dry;
                if (offset === FRAME - 1) {
                    if (this.sent - this.received >= PENDING_LIMIT) this.fail();
                    else {
                        this.worker.postMessage(this.frame);
                        this.sent++;
                    }
                }
            }

            const position = this.cursor++ - PLAYOUT_DELAY;
            if (position < 0) {
                output[i] = 0;
                continue;
            }
            const slot = position % RING;
            if (!this.failed && this.positions[slot] === position) {
                this.mix = Math.min(1, this.mix + 1 / 192);
                this.correction = (this.clean[slot] - this.raw[slot]) * this.mix;
                this.missingSamples = 0;
            } else {
                this.correction *= 0.99;
                this.mix = 0;
                if (++this.missingSamples >= FRAME * 6) this.fail();
            }
            output[i] = this.raw[slot] + this.correction;
        }
        return true;
    }
}

registerProcessor('friends-voice-denoise', VoiceDenoiseProcessor);
