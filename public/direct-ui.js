'use strict';
let directController=null;
let activeDirect=null;
const directDrafts=new Map();
const directInput=$('directInput');
const directMessages=$('directMessages');
let composingDirect=false;
directInput.addEventListener('compositionstart',()=>{composingDirect=true;});
directInput.addEventListener('compositionend',()=>{composingDirect=false;});
function directBusy(){
    return composingDirect || !!directController?.sends?.size || !!directInput.value ||
        [...directDrafts.values()].some(Boolean);
}
const directTime=new Intl.DateTimeFormat('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'});

function updateDirectBadges(){
    for(const row of $('phoneContacts').children){
        const badge=row.querySelector('.direct-unread');
        if(!badge)continue;
        const unread=directController?.unread(row.dataset.friendId)||0;
        badge.hidden=!unread;
        badge.textContent=unread;
        badge.setAttribute('aria-label',unread+' 条未读私信');
        badge.title=unread+' 条未读私信';
    }
}

function setupDirect(phone){
    directController=new FriendsDirect.Messages(phone,localStorage);
    directController.addEventListener('change',({detail:{id,received}})=>{
        if(activeDirect===id){
            if(received&&document.hasFocus()&&!$('directSection').hidden&&sidebarVisible()){
                try{directController.markRead(id);}catch{}
            }
            renderDirect(received);
        }
        updateDirectBadges();
    });
    phone.addEventListener('state',()=>{if(activeDirect)renderDirect();});
}

function closeDirectConversation(){
    if(!activeDirect)return;
    directDrafts.set(activeDirect,directInput.value);
    directInput.value='';
    activeDirect=null;
    $('directSection').hidden=true;
    $('chatSection').hidden=stageView.panel!=='messages';
    directMessages.replaceChildren();
}
function openDirectConversation(id){
    if(!directController?.phone.contacts.has(id))return;
    closeDirectConversation();
    activeDirect=id;
    $('chatSection').hidden=true;
    $('directSection').hidden=false;
    setSidebar(true,'messages');
    directInput.value=directDrafts.get(id)||'';
    directDrafts.delete(id);
    renderDirect(true);
    directInput.focus();
    readActiveDirect();
}
function readActiveDirect(){
    if(activeDirect&&!$('directSection').hidden&&sidebarVisible()&&document.hasFocus()){
        try{directController.markRead(activeDirect);}catch{}
    }
}
window.addEventListener('focus',readActiveDirect);
$('directSection').addEventListener('pointerdown',readActiveDirect);
$('closeDirect').onclick=()=>{closeDirectConversation();if(joined)openRoomChat();else setSidebar(false);};

function syncDirectComposer(){
    const online=activeDirect&&directController.phone.online(activeDirect);
    $('sendDirect').disabled=!online||!directInput.value.trim();
}
directInput.oninput=syncDirectComposer;

function renderDirect(scrollToEnd=false){
    const phone=directController.phone;
    const contact=phone.contacts.get(activeDirect);
    if(!contact){$('closeDirect').click();return;}
    $('directTitle').textContent=contact.name;
    const recipient='私信给 '+contact.name;
    $('directRecipient').textContent=recipient;
    $('directRecipient').title=recipient;
    directInput.setAttribute('aria-label',recipient);
    const online=phone.online(activeDirect);
    $('directStatus').textContent=online?'在线 · 私信':'暂不在线 · 私信';
    $('directInput').placeholder=online?'发条私信…':'对方在线后可发送';
    if(!online)$('sendDirect').title='对方在线后可发送';
    else $('sendDirect').title='发送私信';
    syncDirectComposer();

    const follow=scrollToEnd||directMessages.scrollHeight-directMessages.scrollTop-directMessages.clientHeight<40;
    const oldTop=directMessages.scrollTop;
    const rows=directController.rows(activeDirect);
    const id=activeDirect;
    if(!rows.length){
        const empty=document.createElement('p');
        empty.className='muted direct-empty';
        empty.textContent='暂无私信';
        directMessages.replaceChildren(empty);
        return;
    }
    directMessages.replaceChildren(...rows.map(row=>{
        const message=document.createElement('article');
        message.className='message';
        const sender=document.createElement('strong');
        sender.className='message-author';
        sender.textContent=row.own?'你':contact.name;
        const time=document.createElement('time');
        time.dateTime=new Date(row.at).toISOString();
        time.textContent=directTime.format(row.at);
        const content=document.createElement('p');
        content.textContent=row.text;
        message.append(sender,time,content);
        if(row.own&&row.status!=='sent'){
            const status=document.createElement('div');
            status.className='direct-delivery';
            status.textContent=row.status==='sending'?'发送中…':'发送失败';
            if(row.status==='failed'){
                const retry=document.createElement('button');
                retry.type='button';retry.textContent='重试';retry.disabled=!online;
                retry.onclick=()=>run(()=>directController.send(id,row.text,row.id));
                status.append(retry);
            }
            message.append(status);
        }
        return message;
    }));
    directMessages.scrollTop=follow?directMessages.scrollHeight:oldTop;
}
directInput.addEventListener('keydown',event=>{
    if(event.key==='Enter'&&(event.isComposing||event.keyCode===229))event.preventDefault();
});
$('directForm').onsubmit=event=>{
    event.preventDefault();
    const id=activeDirect;
    const text=directInput.value.trim();
    if(composingDirect||restartForUpdate||!id||!text||!directController.phone.online(id))return;
    directInput.value='';
    syncDirectComposer();
    void run(async()=>{
        try{await directController.send(id,text);}
        catch(error){
            if(!directController.rows(id).some(row=>row.own&&row.text===text)){
                if(activeDirect===id&&!directInput.value){directInput.value=text;syncDirectComposer();}
                else if(!directDrafts.get(id))directDrafts.set(id,text);
            }
            throw error;
        }
    });
};
