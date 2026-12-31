(function (root, factory) {
    const api = factory(typeof module === 'object' && module.exports ? require('./network-health.js') : root.FriendsNetworkHealth);
    if (typeof module === 'object' && module.exports) module.exports = api;
    else {
        root.FriendsDiagnostics = api;
        root.addEventListener('error', event => api.record('renderer', 'error', event.error || event.message));
        root.addEventListener('unhandledrejection', event => api.record('renderer', 'error', event.reason));
    }
})(typeof window === 'object' ? window : globalThis, function (network) {
    'use strict';

    const areas = new Set(['application', 'renderer', 'native', 'ui', 'room', 'phone', 'signal', 'peer',
        'audio-output', 'microphone', 'screen', 'file', 'remote', 'update']);
    const events = new Set(['start', 'ready', 'error', 'fallback', 'joined', 'left', 'state', 'quality', 'cancel', 'stop', 'outcome']);
    const modes = new Set(['manual', 'invite', 'contact-call', 'saved-device', 'default-device']);
    const states = new Set(['idle', 'incoming', 'outgoing', 'connecting', 'joining', 'waiting', 'connected', 'completed',
        'new', 'disconnected', 'failed', 'closed', 'recovering', 'route-probe', 'crashed', 'killed', 'oom', 'launch-failed',
        'abnormal-exit', 'integrity-failure', 'clean-exit',
        'voice-route-checking', 'voice-route-active', 'voice-route-unchanged', 'voice-route-returned']);
    const voiceProbeStates = new Set(['voice-route-checking', 'voice-route-active', 'voice-route-unchanged', 'voice-route-returned']);
    const probeOptions = {
        mode:new Set(['direct', 'relay']),
        transport:new Set(['signal', 'data']),
        stage:new Set(['gathering', 'waiting-answer', 'connecting', 'measuring', 'waiting-result', 'activating', 'active']),
        reason:new Set(['timeout', 'ice-failed', 'signal-unavailable', 'negotiation-error', 'no-relay', 'probe-error',
            'superseded', 'peer-ended', 'primary-recovered', 'loss-too-high', 'delay-too-high', 'no-audio-track', 'quality-degraded']),
    };
    const signalCauses = new Set(['ping timeout', 'transport close', 'transport error', 'io server disconnect', 'io client disconnect', 'parse error']);
    const errorNames = new Set(['Error', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError', 'AbortError',
        'NotFoundError', 'NotAllowedError', 'NotReadableError', 'OverconstrainedError', 'InvalidStateError',
        'NotSupportedError', 'OperationError', 'SecurityError', 'TimeoutError', 'TransportError']);
    const codes = new Set(['EADDRINUSE', 'EACCES', 'EPERM', 'ENOENT', 'ENOSPC', 'EBUSY', 'ECONNRESET',
        'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'ERR_NAME_NOT_RESOLVED', 'ERR_CONNECTION_TIMED_OUT',
        'ERR_CONNECTION_REFUSED', 'ERR_CONNECTION_RESET', 'ERR_INTERNET_DISCONNECTED', 'ERR_PROXY_CONNECTION_FAILED',
        'ERR_TUNNEL_CONNECTION_FAILED', 'ERR_CERT_DATE_INVALID', 'ERR_CERT_AUTHORITY_INVALID', 'ERR_NETWORK_CHANGED']);
    const reasons = new Set(['device-not-found', 'device-busy', 'permission-denied', 'room-timeout',
        'room-locked', 'room-full', 'room-rejected', 'lobby', 'already-joining', 'call-timeout', 'cancelled',
        'remote-room-failed', 'contact-busy', 'contact-offline',
        'network', 'timeout', 'disk-full', 'checksum', 'port-in-use', 'unsupported', 'application-error']);
    const remoteReasons = new Set(['parent-exit','parent-watch-failed','helper-pipe','helper-exit','helper-spawn',
        'helper-start-timeout','helper-version','invalid-helper','invalid-message','invalid-utf8','pipe-read-failed',
        'reader-failed','invalid-input','invalid-bounds','hook-failed','cursor-overlay-unsupported','heartbeat-timeout',
        'session-locked','grant-timeout','grant-ready','window-hidden','quit']);
    const callOutcomes = new Set(['accepted','missed','unanswered','declined','busy','cancelled','failed']);
    const noiseModes = new Set(['advanced', 'rnnoise', 'balanced', 'browser', 'off']);
    const voicePaths = new Set(['P2P 直连', 'TURN 中继']);
    const voiceMetrics = {
        rttMs: 60000, jitterMs: 60000, jitterBufferMs: 60000,
        receiveLossPct: 100, sendLossPct: 100, concealedSamples: 4800000, concealedPct: 100,
    };
    const sources = new Set(['app.js', 'stage-ui.js', 'room-chat.js', 'preferences.js', 'phone-ui.js', 'phone.js', 'media.js', 'audio.js', 'files.js', 'file-ui.js',
        'remote.js', 'remote-ui.js', 'update-ui.js', 'share-log.js', 'main.cjs', 'updates.cjs', 'remote-ipc.cjs',
        'file-ipc.cjs', 'file-store.cjs', 'server.cjs', 'share-logs.cjs']);
    const locationPattern = /(?:[\\/]|^)([\w.-]+\.(?:js|cjs)):(\d{1,6}):(\d{1,6})(?=[)\s]|$)/g;

    function errorFields(error) {
        if (!error) return {};
        const message = typeof error === 'string' ? error.slice(0, 2048) : String(error.message || '').slice(0, 2048);
        const errorName = errorNames.has(error.name) ? error.name : 'Error';
        const embeddedCode = message.match(/\bERR_[A-Z_]+\b/)?.[0];
        const code = codes.has(error.code) ? error.code : codes.has(embeddedCode) ? embeddedCode : undefined;
        let reason = 'application-error';
        if (errorName === 'NotFoundError' || errorName === 'OverconstrainedError' || /setsinkid[^\n]*not found/i.test(message)) reason = 'device-not-found';
        else if (errorName === 'NotReadableError' || code === 'EBUSY') reason = 'device-busy';
        else if (errorName === 'NotAllowedError' || errorName === 'SecurityError' || ['EACCES', 'EPERM'].includes(code)) reason = 'permission-denied';
        else if (/连接房间超时/.test(message)) reason = 'room-timeout';
        else if (/房间已满|最多 4 人/.test(message)) reason = 'room-full';
        else if (/房间.*锁定|roomIs(?:Join)?Locked/.test(message)) reason = 'room-locked';
        else if (/正在连接房间|已经在房间/.test(message)) reason = 'already-joining';
        else if (/无人接听|通话连接超时/.test(message)) reason = 'call-timeout';
        else if (errorName === 'AbortError' || /呼叫已取消|取消了呼叫/.test(message)) reason = 'cancelled';
        else if (/对方未能进入房间/.test(message)) reason = 'remote-room-failed';
        else if (/对方忙线|正在其他房间通话/.test(message)) reason = 'contact-busy';
        else if (/对方已离线|对方暂不在线/.test(message)) reason = 'contact-offline';
        else if (/呼叫信令已断开/.test(message)) reason = 'network';
        else if (code === 'EADDRINUSE') reason = 'port-in-use';
        else if (code === 'ENOSPC' || /磁盘空间/.test(message)) reason = 'disk-full';
        else if (/校验失败|签名无效|checksum/i.test(message)) reason = 'checksum';
        else if (errorName === 'TimeoutError' || code === 'ETIMEDOUT' || /超时|timeout/i.test(message)) reason = 'timeout';
        else if (errorName === 'NotSupportedError') reason = 'unsupported';
        else if (errorName === 'TransportError' || code?.startsWith('ERR_') || ['ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND'].includes(code)) reason = 'network';

        const stack = typeof error.stack === 'string' ? error.stack.slice(0, 8192) : '';
        const frame = [...stack.matchAll(locationPattern)].find(match => sources.has(match[1]));
        return { errorName, reason, code, source: frame ? `${frame[1]}:${frame[2]}:${frame[3]}` : undefined };
    }

    function clean(record) {
        if (!record || !areas.has(record.area) || !events.has(record.event)) return null;
        const entry = { area: record.area, event: record.event };
        if(record.area==='update' && ['check','download','verify','install','boot','cleanup'].includes(record.phase))entry.phase=record.phase;
        if (modes.has(record.mode)) entry.mode = record.mode;
        if (record.area === 'microphone' && noiseModes.has(record.noiseMode)) entry.noiseMode = record.noiseMode;
        if (states.has(record.state)) entry.state = record.state;
        if (record.area === 'signal' && signalCauses.has(record.signalCause)) entry.signalCause = record.signalCause;
        if (record.area === 'phone' && ['outcome','ready'].includes(record.event)) {
            if (record.event === 'outcome' && callOutcomes.has(record.outcome)) entry.outcome = record.outcome;
            if (Number.isFinite(record.elapsedMs) && record.elapsedMs >= 0 && record.elapsedMs <= 120000) entry.elapsedMs = Math.round(record.elapsedMs);
        }
        if (reasons.has(record.reason) || record.area === 'remote' && remoteReasons.has(record.reason)) entry.reason = record.reason;
        if (errorNames.has(record.errorName)) entry.errorName = record.errorName;
        if (codes.has(record.code)) entry.code = record.code;
        if (Number.isInteger(record.attempt) && record.attempt > 0 && record.attempt <= 1_000_000) entry.attempt = record.attempt;
        if (Number.isInteger(record.exitCode) && Math.abs(record.exitCode) <= 0xffffffff) entry.exitCode = record.exitCode;
        if (record.area === 'peer' && record.event === 'quality' && record.voice) {
            for (const side of ['localLan','remoteLan']) {
                const summary = network?.clean(record[side]);
                if (summary) entry[side] = summary;
            }
            const voice = {};
            if (voicePaths.has(record.voice.path)) voice.path = record.voice.path;
            for (const [key, maximum] of Object.entries(voiceMetrics)) {
                const value = record.voice[key];
                if (Number.isFinite(value) && value >= 0 && value <= maximum) voice[key] = Math.round(value * 100) / 100;
            }
            if (Object.keys(voice).length) entry.voice = voice;
        }
        if (record.area === 'peer' && record.event === 'state' && voiceProbeStates.has(record.state) && record.voiceProbe) {
            const voiceProbe = {};
            for (const [key, values] of Object.entries(probeOptions)) {
                if (values.has(record.voiceProbe[key])) voiceProbe[key] = record.voiceProbe[key];
            }
            for (const key of ['localRelay', 'remoteRelay']) {
                if (typeof record.voiceProbe[key] === 'boolean') voiceProbe[key] = record.voiceProbe[key];
            }
            for (const side of ['local', 'remote']) {
                const { loss, rtt } = record.voiceProbe[side] || {};
                if (Number.isFinite(loss) && loss >= 0 && loss <= 100 && Number.isFinite(rtt) && rtt >= 0 && rtt <= 3000) {
                    voiceProbe[side] = { loss:Math.round(loss * 100) / 100, rtt:Math.round(rtt) };
                }
            }
            if (Object.keys(voiceProbe).length) entry.voiceProbe = voiceProbe;
        }
        if (typeof record.source === 'string' && record.source.length <= 64) {
            const frame = /^([\w.-]+\.(?:js|cjs)):\d{1,6}:\d{1,6}$/.exec(record.source);
            if (frame && sources.has(frame[1])) entry.source = record.source;
        }
        return entry;
    }

    function record(area, event, error, context = {}) {
        const entry = clean({ ...errorFields(error), ...context, area, event });
        if (entry && typeof window === 'object') {
            void window.friendsDesktop?.diagnostics?.record(entry).catch(() => {});
        }
    }

    return { clean, errorFields, record };
});
