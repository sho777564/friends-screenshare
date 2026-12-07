'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const script = fs.readFileSync(path.join(__dirname, '../public/noiseSuppressionProcessor.js'), 'utf8');

function fixture() {
    const scope = { AudioWorkletProcessor: class {}, registerProcessor() {} };
    vm.createContext(scope);
    const mix = vm.runInContext(script + '\nnew BalancedNoiseMix()', scope);
    return function frame(amplitude, speech) {
        const raw = new Float32Array(480).fill(amplitude);
        const cleaned = new Float32Array(480);
        mix.process(raw, cleaned, speech);
        return cleaned;
    };
}

test('balanced noise reduction leaves isolated typing spikes and idle background to the denoiser', () => {
    const frame = fixture();
    frame(.03, .05);
    frame(.03, .08);
    frame(.7, .95);
    for (let n = 0; n < 12; n++) assert(frame(.03, .07).every(value => value === 0));
});

test('balanced noise reduction blends only the aligned original speech with a smooth tail', () => {
    const frame = fixture();
    frame(.2, .9);
    frame(.8, .9);
    const third = frame(.1, .9);
    assert(third.at(-1) > .04 && third.at(-1) < .05);
    const tail = frame(.1, .1);
    assert(tail.at(-1) > .16 && tail.at(-1) < .194);
    for (let n = 0; n < 35; n++) frame(.05, .1);
    assert(frame(.05, .1).at(-1) < .00002);
});

test('balanced noise reduction resets speech hold when the denoiser cannot return a probability', () => {
    const frame = fixture();
    frame(.3, .9);
    frame(.3, .9);
    assert(frame(.3, .9).at(-1) > .05);
    assert(frame(.3, null).every(value => value === 0));
    assert(frame(.3, .9).every(value => value === 0));
});
