'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { ShareLogs } = require('../desktop/share-logs.cjs');

test('a share log persists ordered events with only anonymous, allowlisted fields', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'friends-share-log-test-'));
    t.after(async () => {
        for (const name of await fs.readdir(dir)) await fs.unlink(path.join(dir, name));
        await fs.rmdir(dir);
    });
    const logs = new ShareLogs(dir, 'test');
    const id = randomUUID();
    const secret = 'private-window-title@192.0.2.24';
    await Promise.all([
        logs.write([{ type: 'start', id, direction: 'receive', shareId: secret, capture: { surface: 'window', name: secret } }]),
        logs.write([{ type: 'sample', id, roomMembers: 2, peers: [{ peer: 1, name: secret, path: 'TURN 中继', relayProtocol: 'udp', rttMs: 42,
            remoteLan:{kind:'wifi',bars:2,count:9,missed:2,ms:10,peak:35,ssid:secret},
            playoutTargetMs:200, soundLimitKbps:96, repairRequested:true,
            videoViewers:2, videoBudgetReason:'shared', deliveredFps:29.6, deliveredLoss:7, deliveredHeight:540, deliveredFreezeMs:560,
            media: [{ kind: 'screen', direction: 'receive', fps: 59, windowLoss:12.3, jitterBufferMs: 38, retransmitted:18, nack:6, fecReceived:4, codec: 'video/H264', fmtp: secret }] }] }]),
        logs.write([{ type: 'mark', id, message: secret }]),
        logs.write([{type:'watch',id,peer:1,reason:'minimized'}, {type:'watch',id,peer:1,reason:'watching'},
            {type:'route-result',id,peer:1,status:'poor',before:{fps:6,loss:12,name:secret},after:{fps:5,loss:10}}]),
        logs.finishAll('app-quit'),
    ]);
    await logs.write([{ type: 'start', id: '../outside', direction: 'send' }]);
    const files = await fs.readdir(dir);
    assert.equal(files.length, 1);
    const output = await fs.readFile(path.join(dir, files[0]), 'utf8');
    assert(!output.includes(secret));
    const entries = output.trim().split('\n').map(JSON.parse);
    assert.deepEqual(entries.map(entry => entry.type), ['start', 'sample', 'mark', 'watch', 'watch', 'route-result', 'end']);
    assert.equal(entries[1].peers[0].media[0].jitterBufferMs, 38);
    const sample=entries[1].peers[0], video=sample.media[0];
    assert.deepEqual([sample.playoutTargetMs,sample.soundLimitKbps,sample.repairRequested],[200,96,true]);
    assert.deepEqual([video.retransmitted,video.nack,video.fecReceived],[18,6,4]);
    assert.equal(entries[1].peers[0].rttMs, 42);
    assert.equal(entries[1].peers[0].media[0].windowLoss,12.3);
    assert.deepEqual(entries[1].peers[0].remoteLan,{kind:'wifi',bars:2,count:9,missed:2,ms:10,peak:35});
    const {videoViewers,videoBudgetReason,deliveredFps,deliveredLoss,deliveredHeight,deliveredFreezeMs}=entries[1].peers[0];
    assert.deepEqual([videoViewers,videoBudgetReason,deliveredFps,deliveredLoss,deliveredHeight,deliveredFreezeMs],
        [2,'shared',29.6,7,540,560]);
    assert.deepEqual(entries.slice(3,5).map(e=>e.reason), ['minimized','watching']);
    assert.equal(entries[5].before.fps,6);
    assert.equal(entries.at(-1).reason, 'app-quit');
});
