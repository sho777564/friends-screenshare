'use strict';
let phoneController=null;
let phoneTone=null;
let phoneToneTimer=null;
let alertedPhoneCall=null;
let phoneMicSocket=null;
let lastPhonePhase='idle';
const historyLabels={accepted:'已接听',missed:'未接来电',unanswered:'无人接听',declined:'已拒绝',busy:'忙线',cancelled:'已取消',failed:'连接失败'};
const callTime=new Intl.DateTimeFormat('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'});

function renderCallHistory(phone){
    const recent=$('phoneRecent');
    recent.hidden=!phone.history.length;
    const missed=phone.history[0]?.outcome==='missed';
    $('phoneRecentLabel').textContent=missed?'最近通话 · 未接来电':'最近通话';
    const dialog=$('phoneHistoryDialog');
    if(!dialog.open)return;
    const items=$('phoneHistoryItems');
    const focusedId=items.contains(document.activeElement)?document.activeElement.dataset.redial:null;
    items.replaceChildren(...phone.history.map(entry=>{
        const row=document.createElement('div');
        row.className='phone-contact history-contact';
        const contact=phone.contacts.get(entry.friendId);
        const name=contact?.name||entry.name;
        const text=document.createElement('div');
        const title=document.createElement('strong');title.textContent=name;
        const status=document.createElement('small');
        status.textContent=(entry.incoming?'来电':'去电')+' · '+historyLabels[entry.outcome]+' · '+callTime.format(entry.at);
        if(entry.outcome==='missed')status.classList.add('missed-call');
        text.append(title,status);
        const redial=document.createElement('button');
        redial.type='button';redial.dataset.redial=entry.id;redial.textContent='重拨';
        redial.setAttribute('aria-label','重拨 '+name);
        redial.disabled=!contact||!phone.online(contact.id)||!!phone.pending;
        redial.title=contact?(redial.disabled?'当前无法呼叫':'重拨 '+name):'添加此联系人后可以重拨';
        redial.onclick=()=>{dialog.close();run(()=>phone.dial(contact.id),'phone');};
        row.append(makeAvatar(name),text,redial);
        return row;
    }));
    if(focusedId)items.querySelector('[data-redial="'+focusedId+'"]')?.focus();
}
$('phoneRecent').onclick=()=>{
    if(!phoneController?.history.length)return;
    $('phoneHistoryDialog').showModal();
    renderCallHistory(phoneController);
};

function stopPhoneTone() {
    clearInterval(phoneToneTimer);phoneToneTimer=null;
    const context=phoneTone;phoneTone=null;
    if(context)void context.close().catch(()=>{});
}
async function startPhoneTone(incoming) {
    if(phoneTone)return;
    const context=phoneTone=new AudioContext();
    try {await context.resume();}catch{}
    if(phoneTone!==context||context.state==='closed')return;
    function pulse() {
        if(context.state==='closed')return;
        const oscillator=context.createOscillator(),gain=context.createGain();
        oscillator.frequency.value=incoming?660:440;
        oscillator.type='sine';gain.gain.setValueAtTime(0,context.currentTime);
        gain.gain.linearRampToValueAtTime(.045,context.currentTime+.02);
        gain.gain.setValueAtTime(.045,context.currentTime+.25);
        gain.gain.linearRampToValueAtTime(0,context.currentTime+.3);
        oscillator.connect(gain).connect(context.destination);oscillator.start();oscillator.stop(context.currentTime+.32);
    }
    pulse();phoneToneTimer=setInterval(pulse,incoming?1600:2400);
}
function renderPhone() {
    const phone=phoneController;
    $('phoneContacts').replaceChildren();
    $('phoneAdd').disabled=!phone;$('phoneCopy').disabled=!phone;
    if(!phone)return;
    renderCallHistory(phone);
    if(!phone.contacts.size){const hint=document.createElement('p');hint.className='phone-hint';hint.textContent='添加朋友的好友码，以后点名字旁的呼叫即可。';$('phoneContacts').append(hint);}
    for(const contact of phone.contacts.values()) {
        const row=document.createElement('div');row.className='phone-contact';row.classList.toggle('online',phone.online(contact.id));
        row.dataset.friendId=contact.id;
        const avatar=makeAvatar(contact.name);
        avatar.dataset.friendId=contact.id;
        avatar.tabIndex=0;
        avatar.setAttribute('role','button');
        avatar.setAttribute('aria-haspopup','menu');
        avatar.onclick=()=>openFriendMenu(avatar,avatar.getBoundingClientRect().left,avatar.getBoundingClientRect().bottom+4);
        avatar.setAttribute('aria-label','管理联系人 '+contact.name);
        avatar.title='右键管理联系人';
        const label=document.createElement('div');const nameLine=document.createElement('div');nameLine.className='contact-name';
        const title=document.createElement('strong');title.textContent=contact.name;
        const badge=document.createElement('span');badge.className='direct-unread';badge.hidden=true;
        badge.setAttribute('aria-label','未读私信');
        const status=document.createElement('small');status.textContent=!phone.connected?'连接状态未知':phone.online(contact.id)?'在线':'离线';nameLine.append(title,badge);label.append(nameLine,status);
        const dial=document.createElement('button');dial.textContent='呼叫';dial.title='呼叫 '+contact.name;
        dial.disabled=!phone.online(contact.id)||!!phone.pending;
        dial.onclick=()=>run(()=>phone.dial(contact.id),'phone');
        const remove=document.createElement('button');remove.textContent='×';remove.title='移除 '+contact.name;remove.className='phone-remove';
        remove.setAttribute('aria-label',remove.title);dial.setAttribute('aria-label',dial.title);
        remove.disabled=!!phone.pending;remove.onclick=()=>run(async()=>{
            const id=contact.id;
            if((activeDirect===id && directInput.value)||directDrafts.get(id)||
                [...(directController?.sends.values()||[])].some(task=>task.id===id)){
                return toast('请先处理与这位好友的私信草稿或等待消息发送完成。');
            }
            await phone.remove(id);
        });
        row.append(avatar,label,dial,remove);$('phoneContacts').append(row);
    }
    updateDirectBadges();
    if (typeof refreshRoomContactNames === 'function') refreshRoomContactNames();
    const pending=phone.pending;
    const phase=pending?.recovering?'recovering':pending?.phase||'idle';
    if(phase!==lastPhonePhase){lastPhonePhase=phase;diagnostic('phone','state',null,{state:phase});}
    if(!pending) {
        if($('phoneCallDialog').open)$('phoneCallDialog').close();
        stopPhoneTone();
        if(alertedPhoneCall){void native?.callAlert?.(false,'');alertedPhoneCall=null;}
        return;
    }
    const incoming=pending.phase==='incoming';
    $('phoneCallAvatar').textContent=Array.from(pending.friend.name||'同')[0];
    $('phoneCallTitle').textContent=pending.recovering?'正在恢复呼叫…':incoming?pending.friend.name+' 正在呼叫你':pending.phase==='outgoing'?'正在呼叫 '+pending.friend.name:'正在连接通话…';
    $('phoneCallText').textContent=pending.recovering?'正在重新联系对方，连接恢复后会继续当前呼叫。':incoming?(pending.unknown?'这是新联系人。添加并接听后，对方会保存在你的联系人中。':'接听后自动进入同一个房间并开启语音。')
        :pending.phase==='outgoing'?'等待对方接听…'
        :pending.phase==='waiting'?'你已进房，正在等待对方加入…':'正在加入房间，请稍候。';
    $('phoneAccept').hidden=!incoming;$('phoneAccept').disabled=!!pending.recovering;$('phoneAccept').textContent=pending.unknown?'添加并接听':'接听';
    $('phoneCancel').textContent=incoming?'拒绝':'取消';
    if($('phoneHistoryDialog').open)$('phoneHistoryDialog').close();
    if(!$('phoneCallDialog').open)$('phoneCallDialog').showModal();
    if(!pending.recovering&&(incoming||pending.phase==='outgoing'))void startPhoneTone(incoming);else stopPhoneTone();
    if(incoming&&alertedPhoneCall!==pending.id){alertedPhoneCall=pending.id;void native?.callAlert?.(true,pending.friend.name);}
}

async function joinPhoneRoom(room,signal) {
    if(signal.aborted)throw new Error('呼叫已取消');
    if(joined){if(call.room===room)return;throw new Error('正在其他房间通话');}
    if(call.socket)throw new Error('正在连接房间，请稍后再试');
    await mediaCleanup;await roomBoot;
    if(signal.aborted)throw new Error('呼叫已取消');
    const cleanup=()=>{
        if(call.room!==room||!call.socket)return;
        if(phoneMicSocket===call.socket)phoneMicSocket=null;
        void leaveRoom().catch(error=>console.warn(error));
    };
    signal.addEventListener('abort',cleanup,{once:true});
    try {
        $('room').value=room;
        const pin=$('pinRoom').checked;$('pinRoom').checked=false;
        try {await joinRoom('contact-call');}finally{$('pinRoom').checked=pin;}
        await new Promise((resolve,reject)=>{
            const started=Date.now();
            const timer=setInterval(()=>{
                if(signal.aborted){clearInterval(timer);reject(new Error('呼叫已取消'));}
                else if(joined&&call.room===room){clearInterval(timer);resolve();}
                else if(roomJoinFailure||!call.socket){clearInterval(timer);reject(new Error(roomJoinFailure||'已退出房间，请重试。'));}
                else if(Date.now()-started>20000){clearInterval(timer);reject(new Error('连接房间超时'));}
            },50);
        });
        if(signal.aborted)throw new Error('呼叫已取消');
        if(!rawMic)phoneMicSocket=call.socket;
    } catch(error) {
        signal.removeEventListener('abort',cleanup);
        if(call.room===room&&call.socket)await leaveRoom();
        throw error;
    }
}

function phoneConnected({detail:{friend}}){
    const socket=phoneMicSocket;
    phoneMicSocket=null;
    const hasMedia=()=>[...call.peers.values()].some(peer=>peer.identity===friend.id&&peer.pc.connectionState==='connected');
    if(hasMedia())toast('通话已接通，可以开始共享屏幕。');
    else {
        toast('双方已加入房间，正在建立语音连接。');
        const started=performance.now();
        const wait=new AbortController();
        const timeout=setTimeout(()=>{
            wait.abort();
            if(joined)toast('还在等待对方的语音连接，可点左下角查看恢复状态。',true);
        },12000);
        call.addEventListener('left',()=>{clearTimeout(timeout);wait.abort();},{once:true,signal:wait.signal});
        const check=()=>{
            if(!hasMedia())return;
            clearTimeout(timeout);
            wait.abort();
            diagnostic('phone','ready',null,{state:'connected',elapsedMs:performance.now()-started});
            toast('通话已接通，可以开始共享屏幕。');
        };
        for(const type of ['connection','compatibility'])call.addEventListener(type,check,{signal:wait.signal});
    }
    if(!socket||call.socket!==socket||!joined||rawMic)return;
    micMuted=false;
    void acquireMic(socket).catch(error=>{
        if(call.socket!==socket||!joined)return;
        console.warn('Phone microphone unavailable',error);
        micMuted=true;
        applyMute();
        const detail=error.name==='NotAllowedError'?'麦克风权限未开启。':'麦克风暂时不可用。';
        toast('已加入房间。'+detail+'请检查权限和输入设备，再点开麦。',true);
    });
}

function openContactForm(alias = '') {
    $('contactCode').value = '';
    $('contactAlias').value = alias;
    $('phoneAddDialog').showModal();
}
$('phoneAdd').onclick=()=>openContactForm();
$('contactForm').onsubmit=event=>{event.preventDefault();run(async()=>{await phoneController.add($('contactCode').value,$('contactAlias').value);$('phoneAddDialog').close();toast('联系人已保存。在线时可以呼叫，对方首次接听会把你添加为联系人。');});};
$('phoneCopy').onclick=()=>run(async()=>{await native.clipboard(phoneController.code());toast('好友码已复制，发给朋友添加一次即可。');});
$('phoneAccept').onclick=()=>run(()=>phoneController.accept(),'phone');
$('phoneCancel').onclick=()=>run(()=>phoneController.cancel(),'phone');
$('phoneCallDialog').addEventListener('cancel',event=>{event.preventDefault();run(()=>phoneController.cancel(),'phone');});
window.addEventListener('pagehide',()=>{stopPhoneTone();phoneController?.stop();});

async function startPhone() {
    try {
        phoneController=await FriendsPhone.Phone.create({storage:localStorage,identity:call.uuid,socketFactory:window.io,
            getName:()=>$('name').value||'同学',context:()=>({room:joined?call.room:null,members:joined?call.peers.size+1:1}),join:joinPhoneRoom});
        phoneController.addEventListener('state',renderPhone);
        setupDirect(phoneController);
        phoneController.addEventListener('notice',event=>reportError('phone',event.detail.message));
        phoneController.addEventListener('connected',phoneConnected);
        phoneController.addEventListener('outcome',({detail})=>diagnostic('phone','outcome',null,detail));
        if(!restartForUpdate)phoneController.start();
        renderPhone();
        if(phoneController.recoveredContacts)toast('已保留可读取的好友并备份原名单。若有缺失，请到「关于与更新」恢复升级前配置。',true);
    } catch(error){
        renderPhone();
        reportError('phone',error,error.message?.startsWith('好友身份') ? error.message : '呼叫初始化失败，原数据已保留。请检查本机存储。');
    }
}
if(native&&location.pathname==='/')void startPhone();
else { $('phoneAdd').disabled=true;$('phoneCopy').disabled=true; }
