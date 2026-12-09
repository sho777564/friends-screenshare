'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const script = fs.readFileSync(path.join(__dirname, '../public/voice-denoise-worklet.js'), 'utf8');
function fixture() {
    const messages = [], sent = [];
    class AudioWorkletProcessor {
        constructor() { this.port = { postMessage:data => messages.push(data) }; }
    }
    const processor = vm.runInNewContext(script + '\nnew VoiceDenoiseProcessor()', {
        AudioWorkletProcessor, Float32Array, registerProcessor() {},
    });
    const worker = { start() {}, close() {}, postMessage(data) { sent.push(Float32Array.from(data)); } };
    processor.port.onmessage({ data:'connect', ports:[worker] });
    worker.onmessage({ data:{ type:'ready' } });
    const frame = value => {
        const out = new Float32Array(480);
        processor.process([[new Float32Array(480).fill(value)]], [[out]]);
        return out;
    };
    return { processor, frame, messages, sent, worker };
}

test('smart noise streams in order and phase-aligns raw and processed samples', () => {
    const { frame, messages, worker } = fixture();
    for (let sequence = 0; sequence < 7; sequence++) {
        assert(frame(.2).every(sample => sample === 0));
        worker.onmessage({ data:{ type:'frame', sequence, samples:new Float32Array(480).fill(sequence === 4 ? .1 : .3) } });
    }
    const first = frame(.4);
    assert(Math.abs(first.at(-1) - .1) < 1e-6);
    assert.deepEqual(messages, ['ready']);
});

test('smart noise keeps audio flowing and stops queueing when inference stalls', () => {
    const { processor, frame, messages, sent } = fixture();
    for (let sequence = 0; sequence < 7; sequence++) frame(.25);
    assert.deepEqual(messages, ['ready','failed']);
    assert.equal(sent.length, 6);
    assert.equal(processor.failed, true);
    assert(frame(.25).every(sample => sample === .25));
    assert.equal(sent.length, 6);
});
