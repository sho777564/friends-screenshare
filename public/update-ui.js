'use strict';
let updateState={state:'idle'};
let automaticCheckRunning=false;
let automaticInstallTimer=null;
let automaticInstallFailed='';
let postponeUntil=0;
const updateHasDraft=()=> (typeof directBusy==='function' && directBusy()) ||
    (typeof chatBusy==='function' && chatBusy());
const autoUpdateEnabled=()=>localStorage.getItem('friendsAutoUpdate')!=='off';
const automaticReady=status=>status.state==='ready'&&status.automatic&&autoUpdateEnabled()&&status.version!==automaticInstallFailed;

function renderUpdate(status) {
    updateState=status;
    const busy=['checking','downloading','installing'].includes(status.state);
    const messages={idle:'启动后自动检查更新，也可以手动检查。',unconfigured:'设置更新地址后，启动时会自动检查。也可以直接选择轻量更新包。',
        checking:'正在检查更新…',latest:'已是最新版本',available:'发现新版本 '+status.version,
        downloading:'正在下载 '+Math.round((status.received||0)/(status.total||1)*100)+'%',
        ready:automaticReady(status)?status.version+' 已下载，空闲时自动安装并重启。':status.version+' 已准备好，安装后会重新打开同屏。',
        installing:'正在退出同屏并安装更新…',error:status.message||'检查更新失败，稍后可以重试。'};
    const operation={check:'检查更新',download:'下载更新',verify:'校验更新',install:'安装更新'}[status.phase];
    $('updateStatus').textContent=status.retry ? '网络暂时不可用，准备第 '+status.retry+'/2 次重试…' :
        (status.state==='error'&&operation?operation+'失败 · ':'')+(messages[status.state]||'');
    $('updateNotes').textContent=status.notes||'';
    $('updateCheck').disabled=busy;$('updateLocal').disabled=busy;$('updateSourceSave').disabled=busy;
    $('updateInstall').disabled=restartForUpdate;
    $('updateDownload').hidden=status.state!=='available';$('updateInstall').hidden=status.state!=='ready';
    $('updateBanner').hidden=!['available','ready'].includes(status.state);
    $('updateBannerText').textContent=automaticReady(status)?'更新已下载，空闲后自动安装':status.state==='ready'?'新版已准备好':'同屏 '+status.version+' 可以更新';
    $('updateBannerAction').textContent=status.state==='ready'?'安装并重启':'更新并重启';
    $('updateLater').hidden=!automaticReady(status);
    if(automaticReady(status)&&Date.now()<postponeUntil)$('updateBanner').hidden=true;
    if(typeof status.source==='string')$('updateSource').value=status.source;
}
function safeToRestart(preparing=false) {
    return !updateHasDraft() && Date.now()>=postponeUntil &&
        (preparing||!restartForUpdate)&&!roomJoinInProgress&&!joined&&!call.socket&&!display&&!rawMic&&!microphoneRequest&&
        !phoneController?.pending&&!document.querySelector('dialog[open]')&&
        ![...transfers.items.values()].some(transfer=>!transfer.terminal)&&
        !remoteSession.control&&!remoteSession.hosts.size&&!remoteSession.requests.size&&!remoteSession.requested&&!remoteSession.authorizing;
}
async function installPreparedUpdate(automatic=false) {
    if(updateState.state!=='ready'||restartForUpdate||(automatic&&(!automaticReady(updateState)||!safeToRestart())))return;
    if(updateHasDraft())return toast('请先发送或清空聊天草稿，并等待消息发送完成。');
    if(!automatic&&(joined||call.socket||phoneController?.pending)&&
        !confirm('安装更新将结束通话、共享和传输。现在重启同屏吗？'))return;
    // An update snapshot replaces the previous local recovery point.
    const unreadable=!!phoneController?.recoveredContacts ||
        (!phoneController && !!localStorage.getItem('friendsPhoneIdentity'));
    if(unreadable && !automatic && !confirm('好友资料未能完整读取。继续安装将保留上次备份，跳过本次备份。确定继续吗？'))return;
    const version=updateState.version;
    restartForUpdate=true;
    $('updateInstall').disabled=true;
    try {
        if(unreadable&&automatic)throw new Error('好友资料读取异常，自动安装已暂停。请先检查好友名单或恢复升级前配置。');
        if(native.profile&&!unreadable)await native.profile.beforeUpdate(FriendsProfile.capture(localStorage,true));
        if(updateHasDraft()||automatic&&(!automaticReady(updateState)||!safeToRestart(true))){
            restartForUpdate=false;
            renderUpdate(updateState);
            return;
        }
        if(!automatic){
            await phoneController?.cancel();
            if(joined||call.socket)await leaveRoom();
        }
        if(updateHasDraft())throw new Error('消息尚未发完，已暂停安装。');
        $('directInput').disabled=true;
        $('chatInput').disabled=true;
        phoneController?.stop();
        renderUpdate(await native.updates.install());
    }catch(error){
        if(automatic)automaticInstallFailed=version;
        restartForUpdate=false;
        $('updateInstall').disabled=false;
        $('directInput').disabled=false;
        $('chatInput').disabled=false;
        phoneController?.start();
        renderUpdate(updateState);
        throw error;
    }
}
async function applyAvailableUpdate() {
    if(updateState.state==='available')renderUpdate(await native.updates.download());
    if(updateState.state==='ready')await installPreparedUpdate();
}
async function checkAutomaticUpdate() {
    if(automaticCheckRunning||restartForUpdate)return;
    automaticCheckRunning=true;
    try {
        const status=await native.updates.check();
        renderUpdate(status);
        if(status.state==='available'&&autoUpdateEnabled())renderUpdate(await native.updates.download(true));
    } finally { automaticCheckRunning=false; }
}
function scheduleAutomaticInstall() {
    if(!automaticReady(updateState)||!safeToRestart()){
        if(automaticInstallTimer!==null)renderUpdate(updateState);
        clearTimeout(automaticInstallTimer);
        automaticInstallTimer=null;
        return;
    }
    if(automaticInstallTimer!==null)return;
    $('updateBanner').hidden=false;
    $('updateBannerText').textContent='新版已下载，4 秒后重启';
    $('updateLater').hidden=false;
    automaticInstallTimer=setTimeout(()=>{
        automaticInstallTimer=null;
        void run(()=>installPreparedUpdate(true),'update');
    },4000);
}
$('updateLater').onclick=()=>{
    postponeUntil=Date.now()+30*60*1000;
    clearTimeout(automaticInstallTimer);
    automaticInstallTimer=null;
    renderUpdate(updateState);
    toast('已推迟 30 分钟，期间可在设置中手动安装。');
};
$('updateBannerAction').onclick=()=>run(applyAvailableUpdate);
$('updateCheck').onclick=()=>run(async()=>renderUpdate(await native.updates.check()));
$('updateDownload').onclick=()=>run(applyAvailableUpdate);
$('updateLocal').onclick=()=>run(async()=>renderUpdate(await native.updates.local()));
$('updateSourceSave').onclick=()=>run(async()=>{renderUpdate(await native.updates.configure($('updateSource').value));if($('updateSource').value)renderUpdate(await native.updates.check());});
$('updateInstall').onclick=()=>run(()=>installPreparedUpdate());
if(native?.updates){
    $('updateAuto').checked=autoUpdateEnabled();
    $('updateAuto').onchange=()=>{
        localStorage.setItem('friendsAutoUpdate',$('updateAuto').checked?'on':'off');
        renderUpdate(updateState);
        if($('updateAuto').checked)void checkAutomaticUpdate().catch(()=>{});
    };
    native.updates.onStatus(renderUpdate);
    void native.updates.status().then(renderUpdate).catch(error=>renderUpdate({state:'error',message:error.message}));
    if(location.pathname==='/'){
        if(native.booted)window.addEventListener('load',()=>void roomBoot.then(()=>{
            if(typeof roomChat!=='undefined' && typeof stageView!=='undefined' && typeof remoteSession!=='undefined')
                return native.booted?.();
        }).catch(()=>{}),{once:true});
        setTimeout(()=>void checkAutomaticUpdate().catch(()=>{}),1000);
        setInterval(()=>void checkAutomaticUpdate().catch(()=>{}),6*60*60*1000);
        setInterval(scheduleAutomaticInstall,1000);
    }
}else{$('updatePanel').hidden=true;}

async function showInstalledRelease() {
    if (!native?.info) return;
    const { version } = await native.info();
    const dismissalKey = 'friendsDismissedRelease-' + version;
    if (localStorage.getItem(dismissalKey)) return;
    const response = await fetch('release-notes.json', { cache: 'no-store' });
    if (!response.ok) return;
    const release = await response.json();
    if (release.version !== version || !Array.isArray(release.changes) || !release.changes.length) return;
    $('installedReleaseTitle').textContent = version + ' 本次更新';
    $('installedReleaseChanges').replaceChildren(...release.changes.map(change => {
        const item = document.createElement('li');
        item.textContent = change;
        return item;
    }));
    $('dismissInstalledRelease').onclick = () => {
        $('installedRelease').hidden = true;
        localStorage.setItem(dismissalKey, '1');
    };
    $('installedRelease').hidden = false;
}
void showInstalledRelease().catch(error => console.warn('Could not show installed release notes', error));
