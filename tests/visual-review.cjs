'use strict';
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const electron = require('electron');
const { app, BrowserWindow } = electron;
app.disableHardwareAcceleration();
app.getVersion = () => require('../package.json').version;
const release = require('../public/release-notes.json');
const reviewRoot = path.resolve(__dirname, '../.run/ui-review');
const directory = path.join(reviewRoot, process.argv.includes('--baseline') ? 'before' : 'review');
fs.mkdirSync(directory, { recursive: true });
const profile = fs.mkdtempSync(path.join(reviewRoot, 'visual-profile-'));
const setPath = app.setPath.bind(app);
app.setPath = (name, value) => setPath(name, ['userData', 'sessionData'].includes(name) ? profile : value);
const productionMain = path.resolve(__dirname, '../desktop/main.cjs');
process.argv.push('--test-ui');
const load = Module._load;
Module._load = function (name, parent, ...args) {
    const original = load.call(this, name, parent, ...args);
    if (name !== 'electron' || parent?.filename !== productionMain) return original;
    return { ...original, BrowserWindow: new Proxy(BrowserWindow, {
        construct(Target, [options]) {
            const win = new Target({ ...options, show: false });
            win.webContents.setBackgroundThrottling(false);
            const loadURL = win.loadURL.bind(win);
            win.loadURL = url => loadURL(url.replace(/\/ui-test.html(?:\?[^]*)?$/, '/'));
            return win;
        },
    }) };
};
require(productionMain);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function run() {
    await app.whenReady();
    let win;
    for (let i = 0; i < 100; i++) {
        win = BrowserWindow.getAllWindows()[0];
        if (win && !win.webContents.isLoading() &&
            await win.webContents.executeJavaScript("typeof roomBoot !== 'undefined' && typeof phoneController !== 'undefined'").catch(() => false)) break;
        await pause(100);
    }
    const evaluate = code => win.webContents.executeJavaScript(code);
    const checks=[];
    const check=async(name,code)=>{const pass=await evaluate(code);checks.push({name,pass:!!pass});if(!pass)throw new Error(name);};

    await evaluate("localStorage.setItem('friendsAutoUpdate','off')");
    await evaluate("roomBoot.then(() => { phoneController?.stop(); })");
    await win.webContents.insertCSS('*,*::before,*::after{animation:none!important;transition:none!important}');
    async function shot(name, width = 1450, height = 940) {
        win.setContentSize(width, height);
        await pause(250);
        for(let attempt=0; ; attempt++){
            try{
                const image=await win.webContents.capturePage(undefined,{stayHidden:true,stayAwake:true});
                if(image.isEmpty())throw new Error('Empty screenshot: '+name);
                fs.writeFileSync(path.join(directory,name+'.png'),image.toPNG());
                break;
            }catch(error){
                if(attempt>=2 || !error.message.includes('UnknownVizError'))throw error;
                await pause(500);
                win.webContents.invalidate();
            }
        }
    }
    await evaluate('showInstalledRelease()');
    await check('Installed release notes are in the lower left with a dismiss button', "(() => { const notice=$('installedRelease'); const box=notice.getBoundingClientRect(); return !notice.hidden && box.left<40 && innerHeight-box.bottom<100 && $('installedReleaseChanges').children.length==="+release.changes.length+"; })()");
    await shot('26-release-notes');
    await evaluate("$('dismissInstalledRelease').click();showInstalledRelease()");
    await check('Dismissing release notes persists for the exact version', "$('installedRelease').hidden && localStorage.getItem('friendsDismissedRelease-"+release.version+"')==='1'");

    await evaluate(`window.countLitBars=()=>[...$('connectionDetails').children].filter(bar=>getComputedStyle(bar).backgroundColor===getComputedStyle($('connectionDetails')).color).length;void 0`);
    await check('Waiting for a call leaves all signal bars dim', "countLitBars()===0");
    await shot('01-idle');
    await evaluate(`(async()=>{
        window.previousInput=settings.input;
        settings.input='removed-input';
        navigator.mediaDevices.enumerateDevices=async()=>[];
        openSettings('audio');
        await enumerate();
    })()`);
    await check('Missing microphone is not silently switched to a different device',
        "$('input').value===settings.input && !$('inputNotice').hidden && !rawMic");
    await shot('37-missing-mic');
    await evaluate("$('useDefaultMic').click()");
    await check('Default microphone requires an explicit choice and stays closed until unmute',
        "settings.input==='' && $('inputNotice').hidden && !rawMic");
    await evaluate(`(async()=>{
        delete navigator.mediaDevices.enumerateDevices;
        settings.input=previousInput;save();await enumerate();
        $('settingsDialog').close();$('toast').hidden=true;
        directInput.dispatchEvent(new Event('compositionstart'));
    })()`);
    await check('IME composition blocks automatic restart','directBusy() && !safeToRestart()');
    await evaluate("directInput.dispatchEvent(new Event('compositionend'));directDrafts.set('hidden','unsent')");
    await check('A draft in another conversation blocks restart','directBusy() && !safeToRestart()');
    await evaluate("directDrafts.clear();directController.sends.set('pending',{})");
    await check('In-flight private messages block restart','directBusy() && !safeToRestart()');
    await evaluate("directController.sends.clear()");
    await check('Quiescent inbox permits restart','!directBusy()');
    await evaluate("chatInput.value='draft'");
    await check('Unsent room chat also guards manual and automatic restarts','updateHasDraft() && !safeToRestart()');
    await evaluate("chatInput.value='';renderUpdate({state:'ready',version:'test',automatic:false})");
    await check('Manual updates do not advertise automatic restart',"$('updateLater').hidden");
    await evaluate("renderUpdate({state:'idle'})");


    await check('Waiting UI removes duplicate room, invitation and chat text',
        "!$('roomLabel') && !$('networkSummary') && $('emptyPeer').textContent.trim()==='复制邀请链接' && !$('messages').textContent.trim()");
    await evaluate(`(async()=>{
        const uuid=crypto.randomUUID();
        const add=id=>call.addPeer({peer_id:id,peers:{[id]:{peer_name:'小林',extras:{friends_room_identity:uuid}}},should_create_offer:false});
        joined=true;syncControls();
        await add('preview-old-socket');
        await add('preview-new-socket');
        call.retirePeer('preview-old-socket');
    })()`);
    await check('A returning member keeps one tile and one row in each member list',
        "cards.size===1 && cards.has('preview-new-socket') && $('memberCount').textContent==='2' && $('members').children.length===2 && $('channelMembers').children.length===2");
    await evaluate("call.removePeer('preview-new-socket');joined=false;syncControls()");
    await check('Idle primary action and invitation are visible',"!$('joinOpen').hidden && $('emptyInvite').getBoundingClientRect().height>0");
    await check('Icon-only call dock retains accessible button names', "['mic','deafen','share','shareSound','leave'].every(id=>$(id).getAttribute('aria-label')) && !document.querySelector('.control-item > span, .controls-labels, #phoneStatus, .header-subtitle, .tips-line')");
    await evaluate("$('lobbyVideo').click()");
    await check('Lobby opens the matching quality preferences', "$('settingsDialog').open && !document.querySelector('[data-settings=video]').hidden && $('lobbyQuality').textContent.includes('1080p')");
    await evaluate("$('settingsDialog').close()");
    await pause(180);
    await evaluate("$('settingsOpen').click()");
    await check('Audio preferences open with device and microphone status', "$('settingsDialog').open && $('myAudioStatus').offsetWidth>0 && $('input').offsetWidth>0");
    win.webContents.invalidate();
    await shot('02-settings');
    await check('All four settings destinations remain available',"document.querySelectorAll('.settings-nav [data-tab]').length===4");
    await check('Balanced denoising is available in the audio settings', "Array.from($('noiseMode').options).some(option=>option.value==='balanced' && option.textContent.includes('均衡'))");
    await check('Balanced denoising initializes a real RNNoise microphone worklet', `(async()=>{
        const context = new AudioContext({sinkId:{type:'none'}});
        const source = context.createMediaStreamDestination();
        const pipeline = new FriendsAudio.VoicePipeline();
        try {
            const cleaned = await pipeline.start(source.stream, {mode:'balanced',gain:100});
            return pipeline.mode==='balanced' && !pipeline.fallback && Boolean(pipeline.worklet) && cleaned.getAudioTracks().length===1;
        } finally {
            await pipeline.stop();
            source.stream.getTracks().forEach(track=>track.stop());
            await context.close();
        }
    })()`);
    await evaluate("document.getElementById('settingsDialog').close()");
    if (process.argv.includes('--baseline')) { app.quit(); return; }
    await evaluate("openSettings('video')");await shot('03-video-settings');
    await check('Video shortcuts use the existing encoder settings and keep custom quality',`(()=>{
        const mode=settings.mode, adaptive=settings.adaptive, quality=settings.quality;
        const preset=key=>document.querySelector('[data-scene='+key+']').click();
        preset('motion');const motion=settings.mode==='motion'&&settings.adaptive;
        preset('detail');const detail=settings.mode==='detail'&&settings.adaptive;
        preset('custom');
        $('adaptive').checked=adaptive;$('mode').value=mode;$('mode').dispatchEvent(new Event('change'));
        return motion&&detail&&settings.quality===quality;
    })()`);
    await evaluate("settingsTab('shortcuts')");await shot('04-shortcuts');
    await check('Switching settings resets scroll and exposes only the selected section',"[...document.querySelectorAll('[data-settings]')].filter(s=>!s.hidden).length===1 && !document.querySelector('[data-settings=shortcuts]').hidden && document.querySelector('.settings-content').scrollTop===0");
    await evaluate("settingsTab('about')");await shot('05-updates');
    await check('Profile export, import and pre-update restore are visible in settings',
        "['backupExport','backupImport','backupRestore'].every(id=>$(id).getBoundingClientRect().height>0)");
    await check('The guarded native upgrade backup encrypts and reopens the current profile', `(async()=>{
        const saved=FriendsProfile.capture(localStorage,true);
        await native.profile.beforeUpdate(saved);
        const restored=await native.profile.restore();
        return JSON.stringify(restored)===JSON.stringify(saved)
            && restored.identity?.id===phoneController.self.id;
    })()`);
    await evaluate(`window.testHistoryId=crypto.randomUUID();
        phoneController.history=[{id:testHistoryId,friendId:crypto.randomUUID(),name:'小林',at:Date.now(),incoming:true,outcome:'missed'}];
        renderPhone();$('settingsDialog').close();$('phoneRecent').click();`);
    await check('Missed calls are visible in a recents entry with redial availability',
        "$('phoneRecentLabel').textContent.includes('未接来电') && $('phoneHistoryDialog').open && $('phoneHistoryItems').textContent.includes('小林') && $('phoneHistoryItems').querySelector('button').disabled");
    await shot('33-recent-calls');
    await evaluate("$('phoneHistoryDialog').close();phoneController.history=[];renderPhone();openSettings('about')");
    await evaluate("$('settingsDialog').close();joinDialog(true)");await shot('06-join');
    await evaluate("$('roomDialog').close();$('phoneAdd').click()");await shot('07-add-contact');
    await check('Contact form retains code validation',"$('contactCode').required && $('phoneAddDialog').open");
    await evaluate("$('phoneAddDialog').close()");
    await evaluate(`
        window.previewLink={rttMs:32,media:[{loss:0,lossMeasured:true}]};
        call.stats=async()=>[...call.peers.values()].map(p=>({id:p.id,name:p.name,state:'connected',path:'P2P 直连',protocol:'udp',...previewLink}));call.sendData=()=>true;
        phoneController.connected=true;
        phoneController.contacts=new Map([['preview-lin',{id:'preview-lin',name:'小林'}],['preview-qing',{id:'preview-qing',name:'阿青'}],['preview-yuan',{id:'preview-yuan',name:'小远'}]]);
        phoneController.online=id=>id!=='preview-yuan';renderPhone();
        $('name').value='我';joined=true;syncControls();
        $('connectionLabel').textContent='语音已连接';document.querySelector('.connection-panel').classList.add('connected');
        $('welcomeTitle').textContent='好朋友，都在这里。';$('welcomeText').textContent='正在和小林一起看 · 语音与共享声音独立调节';
        window.previewCanvas=document.createElement('canvas');previewCanvas.width=1280;previewCanvas.height=720;
        const paint=previewCanvas.getContext('2d');
        paint.fillStyle='#dfe4e7';paint.fillRect(0,0,1280,720);paint.fillStyle='#f8f9f9';paint.fillRect(24,24,1232,672);
        paint.fillStyle='#232c35';paint.font='600 28px Segoe UI';paint.fillText('A place to build, together.',65,92);
        paint.fillStyle='#8d979f';paint.font='16px Segoe UI';paint.fillText('Project notes  /  Today',65,126);
        paint.fillStyle='#e9edef';paint.fillRect(65,164,1150,1);
        ['01   Collect the ideas','02   Make something useful','03   Share it with friends'].forEach((text,i)=>{paint.fillStyle='#c5ced1';paint.fillRect(65,205+i*135,34,34);paint.fillStyle='#36434b';paint.font='22px Segoe UI';paint.fillText(text,120,231+i*135);paint.fillStyle='#a4afb3';paint.font='15px Segoe UI';paint.fillText('A little progress, every day.',120,266+i*135);});
        paint.fillStyle='#354d47';paint.fillRect(884,203,330,394);paint.fillStyle='#8ca59a';paint.beginPath();paint.arc(1050,398,100,0,Math.PI*2);paint.fill();paint.fillStyle='#d6ded5';paint.font='italic 36px Georgia';paint.fillText('Less, but better.',924,550);
        window.previewStream=previewCanvas.captureStream(30);
        display=previewStream;$('localVideo').srcObject=previewStream;$('welcomeTitle').textContent='已加入「一起看」';
        syncControls();renderNetworkStatus();
    `);
    await check('Solo sharing retains the invitation action and usable chat composer',
        "!$('localLive').hidden && $('emptyInvite').getBoundingClientRect().height>0 && !$('chatInput').disabled && $('connectionLabel').textContent==='等待朋友加入'");
    await shot('34-clean-solo-share');
    await evaluate(`
        display=null;$('localVideo').srcObject=null;syncControls();
        call.peers.set('preview-lin',{id:'preview-lin',name:'小林',identity:'preview-lin',controlProtocol:2,pc:{close(){}}});call.emit('peer',{id:'preview-lin',name:'小林'});
        call.emit('track',{id:'preview-lin',name:'小林',kind:'screen',stream:previewStream});call.emit('data',{id:'preview-lin',name:'小林',data:{type:'state',screen:true,sound:true,mic:true}});
        appendMessage('小林','我把刚刚的资料发给你，等会儿一起看。',Date.now()-80000);appendMessage('我','好，画面和声音都收到了。',Date.now()-40000);
    `);
    await evaluate(`(async()=>{recentStats=await call.stats();renderNetworkStatus()})()`);
    await check('Lower left connection status shows measured RTT, loss and path', `$('connectionDetails').title.includes('良好 · 32 ms · 丢包 0.0%') && $('connectionLabel').textContent.includes('直连')`);
    await check('Good media lights all four bars', "countLitBars()===4");
    await evaluate("$('connectionDetails').click()");
    await check('Signal button opens network details', "!$('statsPanel').hidden && $('connectionDetails').getAttribute('aria-expanded')==='true'");
    await evaluate("$('connectionDetails').click()");
    await check('Signal button collapses details', "$('statsPanel').hidden && $('connectionDetails').getAttribute('aria-expanded')==='false'");
    await evaluate(`window.sampleTrend=async()=>{const p=call.peers.get('preview-lin');for(const delay of [4000,2000]) signalTrend(p,(await call.stats())[0],Date.now()-delay);recentStats=await call.stats();renderNetworkStatus()};void 0`);
    await evaluate('sampleTrend()');
    await shot('08-call');
    await evaluate("openSettings('about');$('diagnosticsOpen').click()");
    await check('Audio status preserves the call and hides the standalone test',
        "joined && $('audioHealth').open && $('fullAudioTest').hidden && $('healthRows').children.length===14");
    await shot('38-live-health');
    await evaluate("$('healthSettings').click();$('settingsDialog').close()");

    await evaluate("call.signal('disconnected',{cause:'transport close'})");
    await check('Reconnecting status keeps the room and shared screen', `$('connectionLabel').textContent==='信令重连中' && joined && cards.get('preview-lin').video.srcObject===previewStream && !$('leave').disabled`);
    await shot('30-network-reconnecting');
    await evaluate(`(async()=>{previewLink={rttMs:195,media:[{loss:5.2,lossMeasured:true}]};recentStats=await call.stats();call.signal('connected')})()`);
    await check('One bad measurement does not collapse a healthy signal', 'countLitBars()>=3');
    await evaluate("signalHistory.delete(call.peers.get('preview-lin'));sampleTrend()");
    await check('High RTT and loss are visible after reconnect', `$('connectionDetails').title.includes('较差 · 195 ms · 丢包 5.2%') && document.querySelector('.connection-panel').dataset.network==='poor'`);
    await check('Poor media lights only one bar', "countLitBars()===1");
    await check('Sustained impairment takes precedence over route type', "$('connectionLabel').textContent==='网络较差' && $('connectionDetails').title.includes('直连')");
    await shot('31-network-poor');
    await evaluate(`previewLink.media=[
        {kind:'screen',direction:'receive',width:1280,height:720,bitrate:900000,fps:21,loss:5.2,lossMeasured:true,freezeMs:700},
        {kind:'voice',direction:'send',bitrate:28000,remoteLossFresh:true,remoteLoss:0}];
        call.peers.get('preview-lin').routeResult={status:'improved',before:{fps:7,loss:12,freezeMs:900},after:{fps:21,loss:5.2,freezeMs:700}};
        $('connectionDetails').click()`);
    await pause(2200);
    await check('Details separate received video from remote voice feedback and show recovery evidence',
        `$('stats').textContent.includes('的画面 · 卡顿') && $('stats').textContent.includes('接收你的语音 · 良好') && $('stats').textContent.includes('7.0 → 21.0')`);
    await check('Explicit inbound video loss names the affected participant', "$('connectionLabel').textContent==='收到小林的画面不稳'");
    await shot('32-directional-quality');
    await evaluate(`
        display=previewStream;$('localVideo').srcObject=previewStream;syncControls();
        previewLink={rttMs:52,availableMbps:3,videoTargetWidth:1280,videoTargetHeight:720,
            videoTargetFps:30,videoCeilingMbps:2.25,videoBudgetReason:'loss',deliveredLoss:9.4,deliveredFreezeMs:600,
            media:[{kind:'screen',direction:'send',width:1280,height:720,fps:30,bitrate:2050000,codec:'video/H264'}]};
        const livePeer=call.peers.get('preview-lin');
        livePeer.routeResult=null;
        livePeer.delivered={height:540,fps:16.5,freezeMs:600,loss:9.4,at:Date.now()};void 0`);
    await pause(2200);
    await check('Outgoing video identifies the actual receiver image, not the local encoder output',
        `['对方画面卡顿','实收 540p / 16.5 fps','丢包 9.4%','冻结 600 ms','丢包降速'].every(text=>$('stats').textContent.includes(text))`);
    await check('The network summary reflects measured receiver loss even without an RTCP update',
        `document.querySelector('.stat-peer[data-quality=poor] strong').textContent.includes('丢包 9.4%') &&
         $('advice').textContent.includes('对方实收') && countLitBars()===1`);
    await evaluate("$('statsPanel').scrollIntoView({block:'end'})");
    await check('Explicit outbound loss identifies the receiving participant', "$('connectionLabel').textContent==='发给小林的画面不稳'");
    await shot('40-viewer-quality');
    await evaluate("call.peers.get('preview-lin').delivered=null;display=null;$('localVideo').srcObject=null;syncControls()");

    await evaluate(`$('connectionDetails').click();call.peers.get('preview-lin').routeResult=null`);
    for (const [rttMs,loss,level] of [[68,0,3],[32,2.5,2]]) {
        await evaluate(`(async()=>{previewLink={rttMs:${rttMs},media:[{loss:${loss},lossMeasured:true}]};recentStats=await call.stats();renderNetworkStatus()})()`);
        await evaluate("signalHistory.delete(call.peers.get('preview-lin'));sampleTrend()");
        await check('Visible bars reflect RTT or loss: '+level, 'countLitBars()==='+level);
    }
    await evaluate(`(async()=>{previewLink={rttMs:32,media:[]};recentStats=await call.stats();renderNetworkStatus()})()`);
    await evaluate("signalHistory.delete(call.peers.get('preview-lin'));sampleTrend()");
    await check('Missing packet loss data is not presented as zero', `$('connectionDetails').title.includes('良好 · 32 ms') && !$('connectionDetails').title.includes('丢包')`);
    await evaluate("$('mixToggle').click()");
    await check('Both volume controls fit above the call dock',
        `$('mixPanel').querySelectorAll('.volume-control').length===2 &&
        [...$('mixPanel').querySelectorAll('.volume-control')].every(el=>el.offsetHeight>0 &&
          el.getBoundingClientRect().bottom<document.querySelector('.call-controls').getBoundingClientRect().top)`);
    await evaluate("$('mixClose').click()");
    await evaluate(`(async()=>{
        window.previewAudio=new AudioContext();window.previewDest=previewAudio.createMediaStreamDestination();
        await mixer.attach('preview-lin:voice',previewDest.stream);await mixer.attach('preview-lin:sound',previewDest.stream);refreshPeerVolumes('preview-lin');
        const controls=cards.get('preview-lin').card.querySelectorAll('.volume-control');
        controls[0].querySelector('input').value=175;controls[0].querySelector('input').dispatchEvent(new Event('input'));
        controls[1].querySelector('input').value=40;controls[1].querySelector('input').dispatchEvent(new Event('input'));
        controls[0].querySelector('button').click();
    })()`);
    await check('Independent mute reaches the real audio mixer without changing media volume',"mixer.entries.get('preview-lin:voice').volume===0 && mixer.entries.get('preview-lin:sound').volume===.4");
    await evaluate("cards.get('preview-lin').card.querySelector('.volume-control button').click()");
    await check('Unmute restores the selected voice gain',"mixer.entries.get('preview-lin:voice').volume===1.75");
    await evaluate(`(() => {
        window.voiceAlternative = previewAudio.createMediaStreamDestination();
        const peer = call.peers.get('preview-lin');
        call.emitVoiceTrack(peer, previewDest.stream);
        call.emitVoiceTrack(peer, voiceAlternative.stream);
    })()`);
    await check('Switching voice routes keeps the active voice volume and the original shared audio',
        "mixer.entries.get('preview-lin:voice').audio.srcObject===voiceAlternative.stream && mixer.entries.get('preview-lin:voice').volume===1.75 && mixer.entries.get('preview-lin:sound').audio.srcObject===previewDest.stream && mixer.entries.get('preview-lin:sound').volume===.4");
    win.emit('blur');
    await evaluate("window.dispatchEvent(new Event('blur'))");
    await pause(850);
    await check('A window losing focus keeps playing the remote video', "cards.get('preview-lin').video.srcObject===previewStream");
    win.webContents.send('desktop:viewer-window', { minimized: true });
    await check('Minimizing detaches video and preserves both audio gains', "!cards.get('preview-lin').video.srcObject && mixer.entries.get('preview-lin:voice').volume===1.75 && mixer.entries.get('preview-lin:sound').volume===.4");
    win.webContents.send('desktop:viewer-window', { minimized: false });
    await check('Restoring the window resumes on the same stream', "cards.get('preview-lin').video.srcObject===previewStream");
    await check('Shared audio cannot exceed 100 percent',"cards.get('preview-lin').card.querySelectorAll('input')[1].max==='100'");
    await evaluate("cards.get('preview-lin').watch.click()");
    win.webContents.send('desktop:viewer-window', { minimized: true });
    win.webContents.send('desktop:viewer-window', { minimized: false });
    await check('Restoring the window leaves explicitly exited shares stopped', "cards.get('preview-lin').watchPaused && !cards.get('preview-lin').video.srcObject");
    await check('Pausing detaches video and mutes shared audio while voice and room stay active', "(()=>{const item=cards.get('preview-lin');return joined && item.watchPaused && !item.video.srcObject && item.watch.textContent==='观看共享' && mixer.entries.get('preview-lin:voice').volume===1.75 && mixer.entries.get('preview-lin:sound').volume===0;})()");
    await shot('21-paused-view');
    await check('The paused participant has a centered and clickable resume button',
        `(()=>{const {row,action}=stageView.people.get('preview-lin');
          const area=row.getBoundingClientRect(), button=action.getBoundingClientRect();
          return Math.abs((button.left+button.right)-(area.left+area.right))<2 && button.height>0 &&
            action.contains(document.elementFromPoint(button.x+button.width/2,button.y+button.height/2));})()`);
    await evaluate("call.emit('track',{id:'preview-lin',name:'小林',kind:'screen',stream:previewStream});call.emit('data',{id:'preview-lin',name:'小林',data:{type:'state',screen:true,sound:true,mic:true}})");
    await check('New track and state updates respect the paused view', "cards.get('preview-lin').watchPaused && !cards.get('preview-lin').video.srcObject");
    await evaluate("stageView.people.get('preview-lin').action.click()");
    await check('Resume uses the current stream and restores saved shared audio gain', "cards.get('preview-lin').video.srcObject===previewStream && mixer.entries.get('preview-lin:sound').volume===.4 && !cards.get('preview-lin').watchPaused");
    await evaluate("remoteSession.showCursors('preview-lin',[{id:'host',name:'共享方',x:.2,y:.4,color:'#31d5e7'}])");
    await check('The viewer renders a collaborator cursor',"remoteTiles.get('preview-lin').list.length===1");
    await evaluate("call.emit('peer-detached',{id:'preview-lin'})");
    await check('Detaching the sharer clears the cursor without dropping the room',"remoteTiles.get('preview-lin').list.length===0 && joined && cards.has('preview-lin')");
    await evaluate("cards.get('preview-lin').tools.querySelector('.tile-action').click()");await pause(300);await shot('16-fullscreen');
    await check('Fullscreen uses the original live stream and fills the viewport',"fullscreenArea && cards.get('preview-lin').video.srcObject===previewStream && Math.abs(fullscreenArea.getBoundingClientRect().width-innerWidth)<2 && Math.abs(fullscreenArea.getBoundingClientRect().height-innerHeight)<2");
    await evaluate("document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))");await pause(300);
    await check('Escape restores the same video without reconnecting',"!fullscreenArea && cards.get('preview-lin').video.srcObject===previewStream");
    await evaluate("cards.get('preview-lin').tools.querySelector('.tile-action').click()");await pause(200);
    await evaluate("cards.get('preview-lin').watch.click()");await pause(200);
    await check('Pausing from fullscreen returns to the room with a resume button', "!fullscreenArea && cards.get('preview-lin').watchPaused && !cards.get('preview-lin').watch.hidden");
    await evaluate("call.emit('data',{id:'preview-lin',name:'小林',data:{type:'state',screen:false,mic:true}})");
    await check('A stopped share clears the pause control and a later share can play', "cards.get('preview-lin').watch.hidden && !cards.get('preview-lin').watchPaused");
    await evaluate("call.emit('data',{id:'preview-lin',name:'小林',data:{type:'state',screen:true,sound:true,mic:true}})");
    await evaluate(`
        for(const [id,name] of [['preview-qing','阿青'],['preview-yuan','小远']]){call.peers.set(id,{id,name,identity:id,pc:{close(){}}});call.emit('peer',{id,name});call.emit('data',{id,name,data:{type:'state',screen:false,mic:true}});}
        $('welcomeText').textContent='4 位朋友在线 · 拖文件到头像，即可发送';
    `);
    await shot('09-group');
    await check('A single shared screen has the full stage width', "Math.abs(cards.get('preview-lin').card.offsetWidth-$('screens').clientWidth)<2");
    await check('The mixer paints the restored system-audio level', "cards.get('preview-lin').card.querySelectorAll('input')[1].style.getPropertyValue('--fill')==='40%'");
    await check('Four-person member lists stay in sync',"$('memberCount').textContent==='4' && document.querySelectorAll('#members .member').length===4 && cards.size===3");
    await evaluate("for(const id of ['preview-qing','preview-yuan']){call.emit('track',{id,name:call.peers.get(id).name,kind:'screen',stream:previewStream});call.emit('data',{id,name:call.peers.get(id).name,data:{type:'state',screen:true,sound:true,mic:true}});}display=previewStream;currentSource={type:'screen'};$('localVideo').srcObject=previewStream;syncControls()");
    await shot('17-four-shares');
    await check('The focused stream remains larger than the other active streams',
        "cards.get('preview-lin').video.offsetWidth>cards.get('preview-qing').video.offsetWidth*2 && cards.get('preview-qing').video.offsetWidth>0");
    await evaluate("stageView.people.get('preview-qing').action.click()");
    await check('Selecting a presenter changes the focus without replacing video',
        "stageView.primary==='preview-qing' && cards.get('preview-qing').video.srcObject===previewStream && cards.get('preview-qing').video.offsetWidth>cards.get('preview-lin').video.offsetWidth");
    await evaluate("$('layoutToggle').click()");
    await shot('41-grid');
    await check('Each remote view labels its own five controls',"[...cards.values()].every(it=>it.tools.children.length===5&&[...it.tools.children].every(btn=>btn.getAttribute('aria-label').includes(it.username.textContent)))");
    await evaluate("setSidebar(true,'messages');stageView.people.get('preview-lin').name.click();cards.get('preview-yuan')?.area.focus()");
    await shot('51-grid-mix',1000,680);
    await evaluate("cards.get('preview-yuan').tools.querySelector('.tile-action').focus()");
    await shot('55-tile-controls',1000,680);
    await check('Each target fits its own video, including narrow roster buttons', `(()=>{
        const buttons=[...document.querySelectorAll('.on-stage .view-tools button,#participants button:not([hidden])')];
        return buttons.every(button=>{
            const r=button.getBoundingClientRect();
            const parent=button.closest('.video-area,#participants').getBoundingClientRect();
            return r.width>=24 && r.height>=24 && r.x>=parent.x && r.right<=parent.right+1 && r.bottom<=parent.bottom+1;
        });
    })()`);
    await check('Inline mix leaves every tile clear',"[...document.querySelectorAll('.on-stage video')].every(v=>v.getBoundingClientRect().bottom<=$('mixPanel').getBoundingClientRect().top)");
    await evaluate("$('mixPin').click()");
    await evaluate("$('mixPin').focus()");
    await shot('52-pinned',1000,680);
    await check('Long names do not push member actions out of the compact footer',`(()=>{
        const roster=$('participants');
        const labels=[...roster.querySelectorAll('.person-name')];
        const original=labels.map(b=>b.textContent);
        labels.forEach(b=>{if(!b.closest('.own'))b.textContent='南京的朋友abcdefgh0123456789'});
        const fits=roster.scrollWidth<=roster.clientWidth+1 && [...roster.querySelectorAll('.person-share')].every(b=>b.offsetWidth>=24);
        labels.forEach((b,i)=>b.textContent=original[i]);return fits;
    })()`);
    await check('Closing and reopening chat keeps the pinned mixer accessible',`(()=>{
        $('closeSide').click();
        const inDock=$('mixPanel').offsetHeight>0&&!$('rightSidebar').contains($('mixPanel'));
        $('chatToggle').click();
        return inDock && stageView.mixing==='preview-lin' && $('mixPanel').offsetHeight>0;
    })()`);
    await check('The pinned mixer docks beside video and keeps chat visible', "$('rightSidebar').contains($('mixPanel')) && $('chatInput').offsetWidth>0 && $('screens').getBoundingClientRect().right<=$('mixPanel').getBoundingClientRect().left");
    await evaluate("$('mixPin').click();$('mixClose').click();document.querySelector('.shell').classList.remove('sidebar-open')");
    win.setContentSize(1450,940);await pause(200);
    await check('Every tiled share has a visible and named focus action',
        "[...document.querySelectorAll('.on-stage .focus-tile')].filter(b=>b.offsetWidth>0&&b.textContent).length===4");
    await check('Even grid keeps all four live sources visible',
        `[...$('screens').querySelectorAll('.on-stage video')].every(v=>v.offsetHeight>100 &&
          Math.abs(v.offsetWidth-cards.get('preview-lin').video.offsetWidth)<=1 && v.srcObject===previewStream)`);
    await evaluate("$('layoutToggle').click()");
    await check('Four shared screens retain separate controls',"document.querySelectorAll('.media-card.has-screen').length===3 && !$('localLive').hidden && $('screens').classList.contains('self-sharing') && document.querySelectorAll('.volume-control').length===6");
    await evaluate("cards.get('preview-qing').watch.click()");
    await check('Pausing one share leaves other shares playing', "!cards.get('preview-qing').video.srcObject && cards.get('preview-lin').video.srcObject===previewStream && cards.get('preview-yuan').video.srcObject===previewStream && $('localVideo').srcObject===previewStream");
    await evaluate("cards.get('preview-qing').watch.click()");
    await evaluate("display=null;currentSource=null;$('localVideo').srcObject=null;for(const id of ['preview-qing','preview-yuan'])call.emit('data',{id,name:call.peers.get(id).name,data:{type:'state',screen:false,mic:true}});syncControls()");
    await evaluate("call.emit('data',{id:'preview-lin',name:'小林',data:{type:'state',screen:false,mic:true}})");
    await shot('42-voice');
    await check('Share audio preference stays separate from local listening', `(()=>{
        const before=deafened, initial=settings.shareAudioDefault;
        $('shareSound').click();
        const changed=deafened===before && settings.shareAudioDefault!==initial && $('shareAudioDefault').checked===!initial;
        $('shareSound').click();
        return changed && settings.shareAudioDefault===initial && $('shareSound').title.includes('下次');
    })()`);
    await check('Own name opens audio settings without toggling the microphone',`(()=>{
        let clicks=0;const block=e=>{clicks++;e.stopImmediatePropagation()};
        $('mic').addEventListener('click',block,true);
        stageView.people.get('me').name.click();
        $('mic').removeEventListener('click',block,true);
        return !clicks&&$('settingsDialog').open&&$('micGain').offsetWidth>0;
    })()`);
    await shot('54-own-audio');
    await evaluate("$('settingsDialog').close()");
    await evaluate("call.emit('data',{id:'preview-lin',name:'小林',data:{type:'state',screen:true,mic:true,sound:true}})");
    await shot('10-compact',1000,680);
    await evaluate("$('chatToggle').click()");await shot('11-compact-chat',1000,680);
    await check('Compact window can open chat without covering the call controls',"sidebarVisible() && $('chatToggle').getAttribute('aria-expanded')==='true' && $('rightSidebar').getBoundingClientRect().bottom<=document.querySelector('.call-controls').getBoundingClientRect().top+1");
    await check('Compact chat uses space alongside the shared screen', "cards.get('preview-lin').card.getBoundingClientRect().right<=$('rightSidebar').getBoundingClientRect().left");
    await check('The visible 16:9 video measures at least 650px even with four members and chat',
        `(()=>{const v=cards.get('preview-lin').video;return Math.min(v.clientWidth,v.clientHeight*16/9)>=650 &&
           $('participants').children.length===4 && $('memberSection').hidden && !$('chatSection').hidden})()`);
    await evaluate("stageView.people.get('preview-lin').name.click()");
    await shot('43-mixer',1000,680);
    await evaluate("cards.get('preview-lin').tools.querySelector('.tile-action').focus()");
    await check('Open mixer leaves all shared screen controls reachable',
        `['.tile-action','.watch-toggle','.tile-mini','.send-file','.request-control'].every(selector=>{
            const el=cards.get('preview-lin').tools.querySelector(selector),r=el.getBoundingClientRect();
            return r.width>0&&el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
        })`);
    await check('Name opens the right pair of independent controls',
        "stageView.mixing==='preview-lin' && $('mixPanel').querySelectorAll('input')[1].value==='40'");
    await evaluate("$('mixPin').click();$('messages').dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}))");
    await check('Pinned mixer stays open', "!$('mixPanel').hidden");
    await evaluate("$('mixPerson').value='preview-qing';$('mixPerson').dispatchEvent(new Event('change'));$('mixPin').click()");
    await check('Mixer changes member without replacing saved controls',
        "stageView.mixing==='preview-qing' && cards.get('preview-lin').card.querySelectorAll('input')[1].value==='40'");
    await evaluate("document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))");
    await check('First Escape closes the mixer only', "$('mixPanel').hidden && sidebarVisible()");
    await evaluate("$('membersTab').click()");
    await shot('44-members',1000,680);
    await check('Member tab replaces the chat and contains every member',
        "!$('memberSection').hidden && $('chatSection').hidden && $('members').children.length===4");
    await check('Keyboard volume adjustment from members returns focus after closing',`(()=>{
        const name=document.querySelector('#members [data-member=preview-lin] .member-name');
        name.click();
        const opened=stageView.mixing==='preview-lin'&&document.activeElement.matches('#mixPanel input');
        $('mixClose').click();
        return opened&&document.activeElement===name;
    })()`);
    // Hidden test windows need Chromium focus emulation to produce native Tab/focusin events.
    const keyboard=win.webContents.debugger;
    keyboard.attach('1.3');
    try{
        await keyboard.sendCommand('Emulation.setFocusEmulationEnabled',{enabled:true});
        await evaluate("$('navToggle').click()");
        await shot('45-nav',1000,680);
        await check('Overlay navigation takes keyboard focus', "document.activeElement===$('newRoom')");
        let exited=false;
        for(let n=0;n<32;n++){
            for(const type of ['rawKeyDown','keyUp']){
                await keyboard.sendCommand('Input.dispatchKeyEvent',{type,key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
            }
            if(await evaluate("!$('navigation').contains(document.activeElement)")){
                exited=true;
                break;
            }
        }
        if(!exited)throw Error('Unable to tab out of navigation');
        await check('Leaving navigation cannot hide the new focus',`(()=>{
            const button=stageView.people.get('preview-lin').name;
            button.focus();
            const r=button.getBoundingClientRect();
            return $('navToggle').getAttribute('aria-expanded')==='false'&&button.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
        })()`);
        await evaluate("$('navToggle').click()");
    }finally{
        await keyboard.sendCommand('Emulation.setFocusEmulationEnabled',{enabled:false});
        keyboard.detach();
    }
    await evaluate("document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))");
    await check('Closing navigation keeps the selected member panel and video running',
        "document.activeElement===$('navToggle') && $('navToggle').getAttribute('aria-expanded')==='false' && sidebarVisible() && !$('memberSection').hidden && cards.get('preview-lin').video.srcObject===previewStream");
    await evaluate("$('membersTab').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowLeft',bubbles:true}))");
    await check('Left arrow returns to room messages', "!$('chatSection').hidden && $('memberSection').hidden");

    await evaluate("document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))");
    await check('Escape dismisses the compact panel',"!sidebarVisible() && $('chatToggle').getAttribute('aria-expanded')==='false'");
    await evaluate("$('filesToggle').click()");
    await evaluate(`
        for(const t of [{id:'preview-file',peer:'preview-lin',direction:'send',name:'项目资料.zip',size:50000000,bytes:32000000,speed:1800000,status:'transferring',terminal:false},{id:'preview-done',peer:'preview-qing',direction:'receive',name:'周末计划.pdf',size:2000000,bytes:2000000,status:'complete',terminal:true}]){transfers.items.set(t.id,t);transfers.dispatchEvent(new CustomEvent('update',{detail:t}));}
    `);
    await shot('12-transfers',1450,940);
    await check('Transfer progress and completed state render from real transfer events',"transferRows.get('preview-file').progress.value===64 && transferRows.get('preview-done').box.dataset.status==='complete'");
    await evaluate("$('closeTransfers').click();remoteSession.requests.set('preview-lin',{peer:'preview-lin',name:'小林'});renderRemote();layoutMedia()");
    await shot('19-collaboration-request');
    await check('Collaboration request requires explicit allow or decline',"!$('remotePanel').hidden && [...$('remoteRequests').querySelectorAll('button')].map(b=>b.textContent).join(',')==='允许,拒绝' && !remoteSession.hosts.size");
    await evaluate(`(async()=>{
        remoteSession.requests.clear();
        const originalSend=call.sendControl;
        const inputs=[];
        try{
            call.sendControl=(peer,payload)=>{if(payload.action==='input')inputs.push(payload.input);return true;};
            remoteSession.request('preview-lin');
            await remoteSession.receive({id:'preview-lin', data:{payload:{v:2,action:'granted',id:remoteSession.requested.id}}});
            const surface=remoteTiles.get('preview-lin').area;
            const rect=surface.getBoundingClientRect();
            const at={pointerId:19,clientX:rect.left+rect.width/2,clientY:rect.top+rect.height/2,button:0,bubbles:true};
            for(const type of ['pointerdown','pointerup'])surface.dispatchEvent(new PointerEvent(type,at));
            window.remotePreviewInputs=inputs;
            const visibleStop=()=>{
                const button=surface.querySelector('.overlay-stop'), rect=button.getBoundingClientRect();
                return rect.width>0&&document.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2)===button;
            };
            await toggleFullscreen(surface);
            // Native resize acknowledgements may precede the first frame at the new size.
            const stopReachable=async()=>{
                for(let i=0;i<20;i++){
                    if(visibleStop())return true;
                    await new Promise(resolve=>setTimeout(resolve,25));
                }
                return false;
            };
            window.fullscreenStopAccessible=await stopReachable();
            await exitFullscreen();
            await enterMini('preview-lin');
            window.miniStopAccessible=await stopReachable();
            await native.mini(false);
            restoreMiniView();
            await remoteSession.stopControl();
        }finally{call.sendControl=originalSend;}
    })()`);
    await check('Ending collaboration remains reachable in fullscreen','fullscreenStopAccessible');
    await check('Ending collaboration remains reachable in mini view','miniStopAccessible');
    await check('Ending collaboration hides all stop buttons',"[...document.querySelectorAll('.overlay-stop')].every(b=>b.hidden)");
    await check('The first click after approval reaches the remote input channel',"remotePreviewInputs.filter(input=>input.type==='button').map(input=>input.action).join(',')==='down,up'");
    await evaluate("toast('未找到保存的输出设备，已切换为系统默认设备。',true)");
    await shot('20-device-feedback');
    await evaluate("$('toast').hidden=true;clearTimeout(toastTimer)");
    await evaluate("$('closeTransfers').click();setSidebar(true);alertedPhoneCall='preview-call';startPhoneTone=async()=>{};phoneController.pending={id:'preview-call',phase:'incoming',friend:{id:'preview-lin',name:'小林'},unknown:false};renderPhone()");
    await shot('13-incoming');
    await check('Incoming call exposes a named avatar and accept/decline actions',"$('phoneCallDialog').open && $('phoneCallAvatar').textContent==='小' && !$('phoneAccept').hidden && $('phoneCancel').textContent==='拒绝'");
    await evaluate("phoneController.pending=null;renderPhone();sourceList=[{id:'screen:preview',type:'screen',name:'屏幕 1 · 1920 × 1080',thumbnail:previewCanvas.toDataURL()}];selectedSource=sourceList[0];sourceType='screen';renderSources();$('startShare').disabled=false;$('shareDialog').showModal()");
    await shot('14-share-picker');
    await check('Share source selection retains default audio and pressed state',"$('shareAudioDefault').checked && document.querySelector('.source-card').getAttribute('aria-pressed')==='true' && !$('startShare').disabled");
    await evaluate("document.querySelector('[data-type=window]').click()");
    await evaluate("document.querySelector('[data-type=window]').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowLeft',bubbles:true}))");
    await check('Source tabs support keyboard navigation and clear a stale selection',"document.querySelector('[data-type=screen]').getAttribute('aria-selected')==='true' && sourceType==='screen' && !selectedSource && $('startShare').disabled");
    await evaluate("$('shareDialog').close();cards.get('preview-lin').tools.querySelector('.tile-mini').click()");await pause(300);
    await shot('15-mini',640,520);
    const bounds=await evaluate(`JSON.stringify({size:[innerWidth,innerHeight],controls:[...cards.get('preview-lin').card.querySelectorAll('.volume-control')].map(el=>{const r=el.getBoundingClientRect();return {width:r.width,top:r.top,bottom:r.bottom}}),body:document.body.className})`);
    fs.writeFileSync(path.join(directory,'layout-check.json'),bounds);
    await check('Floating viewer keeps both volume controls and original video',"document.body.classList.contains('mini-mode') && cards.get('preview-lin').video.srcObject===previewStream && [...cards.get('preview-lin').card.querySelectorAll('.volume-control')].every(el=>{const r=el.getBoundingClientRect();return r.top>0&&r.bottom<innerHeight;})");
    await evaluate("cards.get('preview-lin').watch.click()");await pause(300);
    await check('Pausing from the floating viewer returns to the room', "!document.body.classList.contains('mini-mode') && cards.get('preview-lin').watchPaused && joined");
    await evaluate("cards.get('preview-lin').watch.click()");
    await check('Returning from floating view retains the call and selected volumes',"!document.body.classList.contains('mini-mode') && joined && mixer.entries.get('preview-lin:voice').volume===1.75 && mixer.entries.get('preview-lin:sound').volume===.4");
    await check('Messages replace the empty state and remain text nodes',"!document.querySelector('#messages .chat-start') && document.querySelectorAll('#messages .message').length===2");
    await evaluate(`for(const peer of call.peers.values()){
        peer.channel={readyState:'open',send(value){
            const data=JSON.parse(value);
            if(data.type==='chat' && peer.id==='preview-lin')
                queueMicrotask(()=>call.emit('data',{id:peer.id,name:peer.name,data:{type:'chat-ack',id:data.id}}));
        }};
        peer.identity ||= crypto.randomUUID();
        peer.chatSession=crypto.randomUUID();
    }`);
    await evaluate("$('chatInput').value='收到';$('chatInput').dispatchEvent(new Event('input'));");
    await check('A typed message enables sending', "!$('sendMessage').disabled");
    await evaluate("$('chatForm').requestSubmit()");
    await check('Only confirmed peers count toward delivery', "$('messages').lastElementChild.querySelector('.delivery-status').textContent.includes('已送达 1/3')");
    await check('Send clears the draft and disables the empty composer', "$('sendMessage').disabled && !$('chatInput').value && $('messages').lastElementChild.querySelector('p').textContent==='收到'");
    await evaluate(`(async()=>{
        const blob=await new Promise(resolve=>previewCanvas.toBlob(resolve,'image/png'));
        const files=new DataTransfer();files.items.add(new File([blob],'共享截图.png',{type:blob.type}));
        chatInput.dispatchEvent(new ClipboardEvent('paste',{clipboardData:files,cancelable:true}));
        window.imageFixture=files.files[0];
    })()`);
    await pause(180);
    await check('Clipboard image creates an attachment preview and enables Send', "!chatDraft.hidden && !$('sendMessage').disabled && draftImage.file.name==='共享截图.png'");
    await shot('23-attachment');
    await evaluate(`(async()=>{
        const rtc = new RTCPeerConnection(), remote = new RTCPeerConnection();
        window.imageFixturePeers = [rtc, remote];
        rtc.onicecandidate=e=>e.candidate && remote.addIceCandidate(e.candidate);
        remote.onicecandidate=e=>e.candidate && rtc.addIceCandidate(e.candidate);
        const receiver=call.peers.get('preview-lin');
        receiver.chatImage=true;receiver.channel={readyState:'open',send(){}};
        rtc.ondatachannel=event=>{if(event.channel.label==='friends-chat-image-v1')call.emit('imagechannel',{id:receiver.id,name:receiver.name,channel:event.channel});};
        const received=new Promise(resolve=>remote.ondatachannel=event=>FriendsChatImages.receive(event.channel,(image,meta)=>{window.imageWireName=meta.name;URL.revokeObjectURL(image.url);resolve();},()=>{}));
        const start=remote.createDataChannel('fixture-setup');
        await remote.setLocalDescription(await remote.createOffer());
        await rtc.setRemoteDescription(remote.localDescription);
        await rtc.setLocalDescription(await rtc.createAnswer());
        await remote.setRemoteDescription(rtc.localDescription);
        if(start.readyState!=='open')await new Promise(resolve=>start.onopen=resolve);
        receiver.pc.createDataChannel=(...args)=>rtc.createDataChannel(...args);
        chatForm.requestSubmit();
        await received;
        for(let i=0;sendingImage&&i<50;i++)await new Promise(resolve=>setTimeout(resolve,20));
    })()`);
    await check('Submitting a clipboard image delivers it and shows an inline copy', "imageWireName==='共享截图.png' && !!chatHistory.lastElementChild.querySelector('.chat-image img') && chatDraft.hidden");
    await evaluate(`(async()=>{
        const buffer=await imageFixture.arrayBuffer();
        await FriendsChatImages.send(imageFixturePeers[1].createDataChannel('friends-chat-image-v1'), buffer,
            { size:buffer.byteLength,mime:'image/png',name:'朋友的截图.png',text:'看这里',time:Date.now() }, 1024*1024);
    })()`);
    await check('A received picture appears inline and keeps the sender caption', "chatHistory.lastElementChild.querySelector('p').textContent==='看这里' && chatHistory.lastElementChild.querySelector('img').alt==='朋友的截图.png'");
    await shot('24-chat-pictures');
    await evaluate("chatHistory.lastElementChild.querySelector('.chat-image').click();$('chatImageFull').decode()");
    await check('Clicking an image opens the full preview', "imageViewer.open && $('chatImageFull').naturalWidth===1280");
    await shot('25-image-viewer');
    await evaluate("imageViewer.close();for(const pc of imageFixturePeers)pc.close()");
    await evaluate(`(async()=>{
        phoneController.contacts.clear();
        const peer=call.peers.get('preview-lin');
        window.contactFixture=await FriendsPhone.Phone.create({
            identity:crypto.randomUUID(),
            storage:{getItem:()=>null,setItem(){}},
            getName:()=>peer.name,
        });
        peer.identity=contactFixture.self.id;
        peer.friendRequests=true;
        peer.channel={readyState:'open',send(value){window.contactWire=JSON.parse(value);}};
        const avatar=stageView.people.get(peer.id).avatar;
        avatar.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:500,clientY:400}));
    })()`);
    await check('Context-clicking a remote avatar opens Add Friend', "friendMenu.matches(':popover-open') && $('friendActionLabel').textContent==='添加好友'");
    await shot('27-friend-menu');
    await evaluate("friendAction.click()");
    await check('A friend request is sent to that peer and does not add them before consent', "contactWire.action==='offer' && !phoneController.contacts.has(contactFixture.self.id)");
    await evaluate("(async()=>{await receiveFriendRequest({id:'preview-lin',data:{type:'friend-request',action:'answer',id:contactWire.id,code:contactFixture.code()}})})()");
    await check('The matching friend acceptance stores a callable contact', "phoneController.contacts.get(contactFixture.self.id)?.inbox===contactFixture.self.inbox");
    await evaluate(`{
        const avatar=stageView.people.get('preview-lin').avatar;
        avatar.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:500,clientY:400}));
        friendAction.click();
        $('friendRemark').value='北京同学';
        $('friendRemarkForm').requestSubmit();
    }`);
    await check('Renaming from the avatar updates the room and persisted phone book', "cards.get('preview-lin').username.textContent==='北京同学' && [...document.querySelectorAll('#members .member-name')].some(el=>el.textContent==='北京同学') && JSON.parse(localStorage.getItem('friendsPhoneContacts'))[0].name==='北京同学'");
    await evaluate(`(async()=>{
        const peer=call.peers.get('preview-qing');
        window.incomingContactFixture=await FriendsPhone.Phone.create({identity:crypto.randomUUID(),storage:{getItem:()=>null,setItem(){}},getName:()=>peer.name});
        peer.identity=incomingContactFixture.self.id;
        peer.friendRequests=true;
        peer.channel={readyState:'open',send(value){window.contactWire=JSON.parse(value);}};
        await receiveFriendRequest({id:peer.id,data:{type:'friend-request',action:'offer',id:crypto.randomUUID(),code:incomingContactFixture.code()}});
    })()`);
    await check('Incoming requests explicitly wait for consent', "friendRequestDialog.open && !phoneController.contacts.has(incomingContactFixture.self.id)");
    await shot('28-friend-request');
    await evaluate("$('friendRequestDecline').click()");
    await check('Declining does not save the contact or share a code', "!phoneController.contacts.has(incomingContactFixture.self.id) && contactWire.action==='answer' && !contactWire.code");
    await evaluate("(async()=>{await receiveFriendRequest({id:'preview-qing',data:{type:'friend-request',action:'offer',id:crypto.randomUUID(),code:incomingContactFixture.code()}});$('friendRequestAccept').click();for(let i=0;friendRequestDialog.open&&i<50;i++)await new Promise(resolve=>setTimeout(resolve,20));})()");
    await check('Accepting saves the contact and returns the public friend code', "phoneController.contacts.has(incomingContactFixture.self.id) && FriendsPhone.readContact(contactWire.code).id===phoneController.self.id");
    await evaluate(`{
        const id=contactFixture.self.id;
        directController.save(id,[{id:crypto.randomUUID(),text:'今晚一起看吗？',at:Date.now(),own:false,status:'received',unread:true}],true);
        window.contactRow=$('phoneContacts').querySelector('[data-friend-id="'+id+'"]');
        const label=contactRow.querySelector('strong');
        const rect=label.getBoundingClientRect();
        $('toast').hidden=true;
        label.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:rect.left+9,clientY:rect.top+9}));
    }`);
    await check('Right-clicking the contact name shows both private message and remark actions',
        "friendMenu.matches(':popover-open') && !$('friendDirectAction').hidden && $('friendActionLabel').textContent==='编辑备注' && !contactRow.querySelector('.direct-unread').hidden");
    await check('Keyboard navigation reaches the remark action from Private Message',
        "(() => { $('friendDirectAction').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true,cancelable:true})); return document.activeElement===friendAction; })()");
    await shot('35-contact-actions');
    await evaluate("$('friendDirectAction').click();directController.markRead(contactFixture.self.id)");
    await check('The private conversation opens in the sidebar without leaving the call or changing room messages',
        "!$('directSection').hidden && $('chatSection').hidden && $('directTitle').textContent==='北京同学' && $('directMessages').textContent.includes('今晚一起看吗？') && joined && $('messages').querySelectorAll('.message').length>=2 && contactRow.querySelector('.direct-unread').hidden");
    await shot('36-private-chat');
    await evaluate("directInput.value='私信草稿';directInput.dispatchEvent(new Event('input'));chatInput.value='房间草稿';$('closeSide').click();$('chatToggle').click()");
    await check('Reopening messages restores the private recipient and separate drafts', "document.activeElement===directInput&&directInput.value==='私信草稿'&&$('directRecipient').textContent==='私信给 北京同学'&&chatInput.value==='房间草稿'&&$('chatSection').hidden");
    await shot('53-resume-private');
    await evaluate("$('membersTab').click();$('messagesTab').click()");
    await check('Switching tabs retains the same private conversation', "document.activeElement===directInput&&directInput.value==='私信草稿'");
    await evaluate("directInput.value='';chatInput.value=''");
    await evaluate("$('chatChannel').click()");
    await check('The room chat action returns from private messages to the original room chat',
        "$('directSection').hidden && !$('chatSection').hidden && $('messages').querySelectorAll('.message').length>=2");
    await check('No horizontal page overflow after native window transitions',"document.documentElement.scrollWidth===innerWidth");
    await evaluate(`(async()=>{
        for(const id of [...call.peers.keys()]){
            call.peers.delete(id);
            call.emit('peerleft',{id});
        }
        call.socket={};joined=true;
        window.auditStream=previewCanvas.captureStream(15);
        auditStream.addTrack(previewAudio.createMediaStreamDestination().stream.getAudioTracks()[0]);
        display=auditStream;currentSource={type:'screen'};localShareId=crypto.randomUUID();
        $('localVideo').srcObject=display;soundEnabled=true;
        await attachShare(display,++shareRevision);
        call.emit('peerleft',{id:'first',replaced:true});
    })()`);
    await check('Signaling replacement keeps capture running','!shareHold && !!call.tracks.screen && !!call.tracks.sound');
    await evaluate("call.emit('peerleft',{id:'last'})");
    await check('Empty room immediately unbinds and disables both share tracks',
        "!!shareHold && !call.tracks.screen && !call.tracks.sound && display.getTracks().every(t=>!t.enabled) && !$('shareHold').hidden");
    await shot('39-share-pause',1050,720);
    await check('Open chat does not intercept the pause and stop buttons at narrow widths',
        `['resumeShare','endHeldShare'].every(id=>{
            const r=$(id).getBoundingClientRect();
            return r.width>0 && document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)===$(id);
        })`);

    await evaluate("shareHold.until=Date.now()+1000;$('resumeShare').click()");
    await check('Extending the grace period cannot unmute the share','shareHold.until>Date.now()+55000 && !call.tracks.screen');
    await evaluate(`call.peers.set('late',{id:'late',name:'小林',tx:{},pc:{close(){}}});call.emit('peer',{id:'late',name:'小林'})`);
    await check('Joining during grace cannot receive screen or audio before confirmation',
        "!!shareHold && !call.tracks.screen && !call.tracks.sound && $('resumeShare').textContent==='恢复共享'");
    await evaluate("$('resumeShare').onclick()");
    await check('Explicit resume reattaches both tracks',
        "!shareHold && call.tracks.screen?.enabled && call.tracks.sound?.enabled");
    await evaluate("call.peers.delete('late');call.emit('peerleft',{id:'late'});shareHold.until=Date.now()-1;paintShareHold()");
    await check('Deadline releases capture without hanging up',
        "joined && !display && !shareHold && auditStream.getTracks().every(t=>t.readyState==='ended')");
    await evaluate(`(async()=>{
        window.failedShare=previewCanvas.captureStream(15);
        failedShare.addTrack(previewAudio.createMediaStreamDestination().stream.getAudioTracks()[0]);
        display=failedShare;
        await attachShare(display,++shareRevision);
        const original=call.setTrack;
        call.setTrack=async function(kind,...args){
            await original.call(this,kind,...args);
            if(kind==='screen')throw new Error('simulated sender failure');
        };
        try{await stopShare();}finally{call.setTrack=original;call.socket=null;}
    })()`);
    await check('Sender teardown failure still releases system sound and screen locally',
        "joined && !display && !call.tracks.screen && !call.tracks.sound && failedShare.getTracks().every(t=>t.readyState==='ended')");
    await check('Late capture permission cannot publish into a room emptied during the picker',
        `(async()=>{
            const late=previewCanvas.captureStream(15);
            const audio=previewAudio.createMediaStreamDestination().stream.getAudioTracks()[0];
            late.addTrack(audio);
            try{
                call.socket={};
                navigator.mediaDevices.getDisplayMedia=async()=>{
                    call.emit('peerleft',{id:'during-picker'});
                    return late;
                };
                await capture({id:'screen:preview',type:'screen'},true);
                return !display && !call.tracks.screen && !call.tracks.sound &&
                    late.getTracks().every(t=>t.readyState==='ended');
            }finally{
                delete navigator.mediaDevices.getDisplayMedia;
                late.getTracks().forEach(t=>t.stop());
                call.socket=null;
            }
        })()`);
    await check('Disconnecting the active microphone mutes voice without hanging up or opening another input',
        `(async()=>{
            const previous=settings.noiseMode;
            const stream=previewAudio.createMediaStreamDestination().stream;
            let opens=0;
            try{
                call.socket={};
                settings.noiseMode='off';
                navigator.mediaDevices.getUserMedia=async()=>{opens++;return stream;};
                await toggleMic();
                if(!rawMic||!call.tracks.voice)return false;
                const mic=stream.getAudioTracks()[0];
                mic.stop();mic.dispatchEvent(new Event('ended'));
                return joined && micMuted && !rawMic && !call.tracks.voice && opens===1 && !$('inputNotice').hidden;
            }finally{
                delete navigator.mediaDevices.getUserMedia;
                settings.noiseMode=previous;
                call.socket=null;
                stream.getTracks().forEach(t=>t.stop());
            }
        })()`);
    await check('A missing saved microphone surfaces the recovery choice without trying the default',
        `(async()=>{
            const previous=settings.input;
            let opens=0;
            try{
                call.socket={};settings.input='removed-input';
                navigator.mediaDevices.getUserMedia=async({audio})=>{
                    opens++;
                    if(audio.deviceId?.exact!=='removed-input')throw Error('unexpected fallback');
                    throw new DOMException('not found','NotFoundError');
                };
                await toggleMic();
                return false;
            }catch(e){
                return e.name==='NotFoundError' && opens===1 && joined && !rawMic && $('settingsDialog').open && !$('inputNotice').hidden;
            }finally{
                delete navigator.mediaDevices.getUserMedia;
                settings.input=previous;call.socket=null;
                $('settingsDialog').close();
            }
        })()`);
    await check('Wake refreshes devices without replacing the room or re-opening the mic',`(async()=>{
        const socket={connected:false,active:false,connect(){this.attempts++;},attempts:0};
        let scans=0;
        const before=rawMic;
        try{
            call.socket=socket;
            navigator.mediaDevices.enumerateDevices=async()=>{scans++;return [];};
            wakeCall();
            navigator.mediaDevices.dispatchEvent(new Event('devicechange'));
            await new Promise(resolve=>setTimeout(resolve,650));
            return scans===1 && socket.attempts===1 && call.socket===socket && rawMic===before;
        }finally{delete navigator.mediaDevices.enumerateDevices;call.socket=null;}
    })()`);
    await evaluate("previewAudio.close()");
    await evaluate("for(const peer of [...call.peers.values()])call.emit('peerleft',{id:peer.id});call.peers.clear();joined=false;syncControls();previewStream.getTracks().forEach(t=>t.stop())");
    if(process.argv.includes('--soak')){
        await check('100 repeated room visits release tracks, mixer nodes, chat retries, cursors and participant controls',`(async()=>{
            call.leave();await mediaCleanup;
            call.stats=async()=>[];
            for(let i=0;i<100;i++){
                const id='churn-'+i, name='测试成员';
                const stream=previewCanvas.captureStream(2);
                const track=stream.getVideoTracks()[0];
                joined=true;display=stream;$('localVideo').srcObject=stream;syncControls();
                call.peers.set(id,{id,name,identity:crypto.randomUUID(),chatSession:crypto.randomUUID(),
                    channel:{readyState:'open',send(){}},pc:{close(){}}});
                call.emit('peer',{id,name});
                showMix(id);
                remoteSession.showCursors(id,[{id:'host',name,x:.2,y:.4,color:'#319ecd'}]);
                if(!roomChat.send('test',Date.now(),()=>{}))return false;
                await new Promise(resolve=>setTimeout(resolve,300));
                call.removePeer(id);
                if(mixer.levels.size || volumeWidgets.size || peerVolumes.sessions.size || remoteTiles.size ||
                   stageView.mixing || cards.size || $('mixPanel').querySelector('input'))throw Error('peer leaked at '+i);
                call.leave();await mediaCleanup;
                if(track.readyState!=='ended'||display||shareHold||shareLog.active.size||roomChat.pending.size ||
                    roomChat.timer||remoteSession.hosts.size||stageView.people.size||document.querySelector('.coop-cursor'))
                    throw Error('room leaked at '+i);
            }
            return true;
        })()`);
    }

    await win.loadURL('http://localhost:3038/native-test.html');
    await shot('18-audio-diagnostics');
    fs.writeFileSync(path.join(directory,'verification.json'),JSON.stringify({passed:true,checks},null,2));
    console.log(JSON.stringify({ directory, baseline: false, bounds:JSON.parse(bounds) }));
    app.quit();
}
run().catch(error => { console.error(error); app.exit(1); });
