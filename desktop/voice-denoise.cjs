'use strict';

const fs = require('node:fs');
const path = require('node:path');
const assets = path.join(__dirname, '..', 'native', 'voice-denoise');
const model = path.join(assets, 'dpdfnet2-48k.onnx');
const addonPath = path.join(assets, 'sherpa-onnx.node');
const frameSize = 480;

function attachVoiceDenoiser({ ipcMain, trusted, utilityProcess }) {
    let current = null;
    let cancelledId;
    const available = () => process.platform === 'win32' && process.arch === 'x64'
        && fs.existsSync(model) && fs.existsSync(addonPath);
    const stop = (id) => {
        if (!current || id !== undefined && current.id !== id) return;
        const { process: child } = current;
        current = null;
        child.kill();
    };
    ipcMain.handle('voice-noise:available', event => trusted(event) && available());
    ipcMain.handle('voice-noise:stop', (event, id) => {
        if (!trusted(event) || typeof id !== 'string') return;
        cancelledId = id;
        stop(id);
    });
    ipcMain.on('voice-noise:connect', (event, id) => {
        const [port] = event.ports;
        if (!port) return;
        if (!trusted(event) || !available() || typeof id !== 'string' || id === cancelledId || !/^[a-f0-9-]{36}$/.test(id)) {
            port.postMessage({ type:'failed' });
            port.close();
            return;
        }
        if (current) {
            port.postMessage({ type:'failed' });
            port.close();
            return;
        }
        try {
            const child = utilityProcess.fork(__filename, [], { serviceName:'同屏语音降噪', stdio:'ignore' });
            const session = { id, process:child };
            current = session;
            child.once('exit', () => { if (current === session) current = null; });
            child.once('error', () => { if (current === session) stop(id); });
            child.postMessage({ type:'connect' }, [port]);
        } catch {
            stop(id);
            port.postMessage({ type:'failed' });
            port.close();
        }
    });
    return { stop };
}

function runDenoiser(port) {
    try {
        const addon = require(addonPath);
        const handle = addon.createOnlineSpeechDenoiser({
            model:{ dpdfnet:{ model }, numThreads:1, provider:'cpu' },
        });
        if (!handle || addon.onlineSpeechDenoiserGetSampleRateWrapper(handle) !== 48000
            || addon.onlineSpeechDenoiserGetFrameShiftInSamplesWrapper(handle) !== frameSize) throw new Error('Invalid denoiser');
        let sequence = 0;
        port.on('message', ({ data }) => {
            if (!(data instanceof Float32Array) || data.length !== frameSize) return;
            try {
                const output = addon.onlineSpeechDenoiserRunWrapper(handle, {
                    samples:data, sampleRate:48000, enableExternalBuffer:false,
                });
                port.postMessage({ type:'frame', sequence:sequence++, samples:output?.samples });
            } catch {
                port.postMessage({ type:'failed' });
                port.close();
            }
        });
        port.start();
        port.postMessage({ type:'ready' });
    } catch {
        port.postMessage({ type:'failed' });
        port.close();
    }
}

if (process.parentPort) process.parentPort.once('message', ({ data, ports }) => {
    if (data?.type === 'connect' && ports.length === 1) runDenoiser(ports[0]);
});
module.exports = { attachVoiceDenoiser };
