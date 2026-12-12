/* Audio processors are confined to voice. Shared music has its own untouched path. AGPL-3.0-only. */
(function(root,factory){const api=factory();if(typeof module==='object'&&module.exports)module.exports=api;else root.FriendsAudio=api;})(typeof window==='object'?window:globalThis,function(){
    'use strict';
    const gainValue=percent=>Math.max(0,Math.min(4,Number(percent)/100||0));
    function waitForWorklet(node, receive, timeout) {
        return new Promise((resolve, reject) => {
            const finish = (error) => {
                clearTimeout(timer);
                node.port.onmessage = null;
                node.onprocessorerror = null;
                if (error) reject(error); else resolve();
            };
            const timer = setTimeout(() => finish(new Error('降噪初始化超时')), timeout);
            node.onprocessorerror = () => finish(new Error('降噪处理器异常'));
            node.port.onmessage = async event => {
                try {
                    if (await receive(event)) finish();
                } catch (error) { finish(error); }
            };
        });
    }

    async function createRnNoise(context, mode) {
        await context.audioWorklet.addModule('noiseSuppressionProcessor.js');
        const node = new AudioWorkletNode(context, 'noiseSuppressionProcessor', {
            numberOfInputs:1, numberOfOutputs:1, outputChannelCount:[1], processorOptions:{ balanced:mode === 'balanced' },
        });
        try {
            await waitForWorklet(node, async ({data}) => {
                if (data.type === 'request-wasm') {
                    const response = await fetch('rnnoise.wasm');
                    if (!response.ok) throw new Error('无法加载本地降噪模型');
                    const bytes = await response.arrayBuffer();
                    node.port.postMessage({ type:'wasm-module', wasmBytes:bytes }, [bytes]);
                } else if (data.type === 'wasm-error') throw new Error('轻量降噪初始化失败');
                return data.type === 'wasm-ready';
            }, 12000);
            node.port.postMessage({ type:'enable', enabled:true });
            return node;
        } catch (error) {
            node.port.postMessage({ type:'destroy' });
            node.disconnect();
            throw error;
        }
    }

    class VoicePipeline {
        constructor() {
            this.context = null;
            this.raw = null;
            this.output = null;
            this.mode = 'off';
            this.muted = false;
        }

        async start(raw, { mode='rnnoise', gain=150, muted=false, onFallback } = {}) {
            await this.stop();
            this.raw = raw;
            this.fallback = false;
            const context = new AudioContext({ sampleRate:48000, latencyHint:'interactive' });
            this.context = context;
            await context.resume();
            this.source = context.createMediaStreamSource(raw);
            this.gain = context.createGain();
            this.gain.gain.value = gainValue(gain);
            this.analyser = context.createAnalyser();
            this.analyser.fftSize = 512;
            const limiter = context.createDynamicsCompressor();
            limiter.threshold.value = -1;
            limiter.knee.value = 0;
            limiter.ratio.value = 20;
            limiter.attack.value = .003;
            limiter.release.value = .1;
            const destination = context.createMediaStreamDestination();
            destination.channelCount = 1;
            destination.channelCountMode = 'explicit';
            this.gain.connect(limiter);
            limiter.connect(this.analyser);
            this.analyser.connect(destination);
            this.output = destination.stream;
            this.setMuted(muted);

            const bridge = typeof window === 'object' && window.friendsDesktop?.voiceNoise;
            if (mode === 'auto' && bridge && context.sampleRate === 48000 && await bridge.available().catch(() => false)) {
                try {
                    await this.startAdvanced(context, bridge, onFallback);
                    return this.output;
                } catch {
                    this.fallback = true;
                    await this.stopAdvanced();
                }
            }
            if (mode === 'auto') mode = 'rnnoise';
            if (mode === 'rnnoise' || mode === 'balanced') await this.startRnNoise(context, mode);
            else {
                this.mode = mode;
                this.setProcessor(null);
            }
            if (this.context !== context) throw new Error('麦克风已关闭');
            return this.output;
        }

        setProcessor(node) {
            this.source.disconnect();
            this.worklet?.disconnect();
            this.worklet = node;
            if (node) {
                this.source.connect(node);
                node.connect(this.gain);
            } else this.source.connect(this.gain);
        }

        async startAdvanced(context, bridge, onFallback) {
            await context.audioWorklet.addModule('voice-denoise-worklet.js');
            if (this.context !== context) throw new Error('麦克风已关闭');
            const node = new AudioWorkletNode(context, 'friends-voice-denoise', {
                numberOfInputs:1, numberOfOutputs:1, outputChannelCount:[1],
            });
            const id = crypto.randomUUID();
            const session = { id, node, bridge };
            this.advanced = session;
            const channel = new MessageChannel();
            const ready = waitForWorklet(node, ({ data }) => {
                if (data === 'failed') throw new Error('智能降噪启动失败');
                return data === 'ready';
            }, 4200);
            node.port.postMessage('connect', [channel.port1]);
            window.postMessage({ type:'friends-voice-noise', id }, window.location.origin, [channel.port2]);
            await ready;
            if (this.advanced !== session) throw new Error('麦克风已关闭');
            this.mode = 'advanced';
            const fallback = () => {
                if (this.advanced !== session || session.recovering) return;
                session.recovering = true;
                this.fallback = true;
                void this.startRnNoise(context, 'rnnoise').then(async () => {
                    if (this.advanced !== session) return;
                    await this.stopAdvanced();
                    if (this.context === context) onFallback?.(this.mode);
                }).catch(() => {});
            };
            node.port.onmessage = ({ data }) => { if (data === 'failed') fallback(); };
            node.onprocessorerror = () => {
                if (this.advanced === session) this.setProcessor(null);
                fallback();
            };
            this.setProcessor(node);
        }

        async startRnNoise(context, mode) {
            if (this.context !== context) return;
            try {
                const node = await createRnNoise(context, mode);
                if (this.context !== context) {
                    node.port.postMessage({ type:'destroy' });
                    node.disconnect();
                    return;
                }
                this.mode = mode;
                this.setProcessor(node);
            } catch {
                if (this.context !== context) return;
                this.fallback = true;
                const track = this.raw.getAudioTracks()[0];
                this.mode = 'browser';
                try { await track.applyConstraints({ ...track.getConstraints(), noiseSuppression:true }); }
                catch { if (this.context === context) this.mode = 'off'; }
                if (this.context === context) this.setProcessor(null);
            }
        }

        async stopAdvanced() {
            const session = this.advanced;
            if (!session) return;
            this.advanced = null;
            session.node.port.postMessage('stop');
            session.node.disconnect();
            await session.bridge.stop(session.id).catch(() => {});
        }

        setGain(value) { this.gain?.gain.setTargetAtTime(gainValue(value), this.context.currentTime, .015); }
        setMuted(value) {
            this.muted = !!value;
            this.output?.getAudioTracks().forEach(track => { track.enabled = !this.muted; });
            this.raw?.getAudioTracks().forEach(track => { track.enabled = !this.muted; });
        }
        level() {
            if (!this.analyser || this.muted) return 0;
            const samples = new Float32Array(this.analyser.fftSize);
            this.analyser.getFloatTimeDomainData(samples);
            return Math.sqrt(samples.reduce((sum, value) => sum + value * value, 0) / samples.length);
        }
        async stop() {
            const context = this.context;
            this.context = null;
            const pending = this.stopAdvanced();
            this.worklet?.port.postMessage({ type:'destroy' });
            this.worklet?.disconnect();
            this.source?.disconnect();
            this.output?.getTracks().forEach(track => track.stop());
            this.raw = null;
            this.output = null;
            this.source = null;
            this.worklet = null;
            this.analyser = null;
            this.gain = null;
            if (context && context.state !== 'closed') await context.close();
            await pending;
        }
    }
    class OutputMixer {
        constructor(){this.context=null;this.entries=new Map();this.levels=new Map();this.deafened=false;this.master=1;}
        async ready(){if(!this.context)this.context=new AudioContext({sampleRate:48000,latencyHint:'interactive'});if(this.context.state==='suspended')await this.context.resume();return this.context;}
        async attach(key,stream,{volume=100,isCurrent}={}){
            const context=await this.ready();
            if(isCurrent&&!isCurrent())return null;
            this.remove(key);
            // The HTML element primes Chromium's WebRTC receiver, but playback is
            // exclusively through this per-track WebAudio path (no double sound).
            const audio=document.createElement('audio');audio.autoplay=true;audio.volume=0;audio.srcObject=stream;audio.hidden=true;document.body.append(audio);
            audio.play().catch(()=>{});
            const source=context.createMediaStreamSource(stream), gain=context.createGain();
            source.connect(gain);gain.connect(context.destination);
            const entry={audio,source,gain,volume:this.levels.get(key)??gainValue(volume)};this.entries.set(key,entry);this.apply(entry);return entry;
        }
        apply(entry){entry.gain.gain.setTargetAtTime(this.deafened?0:entry.volume*this.master,this.context.currentTime,.01);}
        volume(key,value){const level=gainValue(value);this.levels.set(key,level);const entry=this.entries.get(key);if(entry){entry.volume=level;this.apply(entry);}}
        deafen(value){this.deafened=!!value;for(const entry of this.entries.values())this.apply(entry);}
        masterVolume(value){this.master=gainValue(value);for(const entry of this.entries.values())this.apply(entry);}
        async sink(id){const context=await this.ready();if(context.setSinkId)await context.setSinkId(id||'');else if(id)throw new Error('当前音频引擎不能选择输出设备');}
        forget(key){this.remove(key);this.levels.delete(key);}
        remove(key){const entry=this.entries.get(key);if(!entry)return;entry.source.disconnect();entry.gain.disconnect();entry.audio.pause();entry.audio.srcObject=null;entry.audio.remove();this.entries.delete(key);}
        async stop(){for(const key of [...this.entries.keys()])this.remove(key);this.levels.clear();this.deafened=false;if(this.context&&this.context.state!=='closed')await this.context.close();this.context=null;}
    }
    return {VoicePipeline,OutputMixer,gainValue};
});
