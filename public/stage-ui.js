'use strict';
// The live video and audio controls stay attached to their peer across layouts.
const stageView = {
    joined:false, panel:'messages', primary:null, tiled:false,
    mixing:null, pinned:false, names:[], people:new Map()
};
const panelTabs = ['messages','members','files'];
function sidebarVisible(){return getComputedStyle($('rightSidebar')).display!=='none';}
function setNavigation(open){
    document.querySelector('.shell').classList.toggle('nav-hidden',!open);
    $('navToggle').setAttribute('aria-expanded',String(open));
}
function syncSidebarState(){
    const visible=sidebarVisible();
    for(const [i,id] of ['chatToggle','membersToggle','filesToggle'].entries()){
        $(id).setAttribute('aria-expanded',String(visible && stageView.panel===panelTabs[i]));
    }
}
function setSidebar(open,panel='messages'){
    if(open && panel!=='messages')closeDirectConversation();
    stageView.panel=panel;
    const shell=document.querySelector('.shell');
    shell.classList.toggle('no-right',!open);
    shell.classList.toggle('sidebar-open',open);
    for(const key of panelTabs){
        const tab=$(key+'Tab');
        tab.setAttribute('aria-selected',String(panel===key));
        tab.tabIndex=panel===key?0:-1;
    }
    $('fileTransfers').hidden=panel!=='files';
    $('memberSection').hidden=panel!=='members';
    $('chatSection').hidden=panel!=='messages'||!$('directSection').hidden;
    $('messagesTab').setAttribute('aria-controls',$('directSection').hidden?'chatSection':'directSection');
    if(joined && open)setNavigation(false);
    syncSidebarState();
}
function openRoomChat(){
    closeDirectConversation();
    setSidebar(true,'messages');
    $('chatInput').focus();
}
function browseTab(key) {
    if(key==='messages')openRoomChat();
    else setSidebar(true,key);
}
function closeStats(){
    $('statsPanel').hidden=true;
    $('connectionDetails').setAttribute('aria-expanded','false');
}
function closeMix(restore=false){
    const controls=$('mixPanel').querySelector('.tile-mixer');
    const previous=stageView.mixing;
    if(controls) {
        const item=cards.get(previous);
        if(item)item.card.append(controls);
        else controls.remove();
    }
    stageView.mixing=null;
    $('mixPanel').hidden=true;
    $('mixToggle').setAttribute('aria-expanded','false');
    stageView.people.get(previous)?.name.setAttribute('aria-expanded','false');
    const trigger=stageView.mixTrigger;
    stageView.mixTrigger=null;
    if(restore && previous)(trigger?.offsetWidth?trigger:stageView.people.get(previous)?.name || $('mixToggle')).focus();
}
function showMix(id, trigger){
    const item=cards.get(id);
    if(!item)return;
    closeStats();
    closeMix();
    stageView.mixing=id;
    stageView.mixTrigger=trigger?.currentTarget;
    $('mixPanel').append(item.card.querySelector('.tile-mixer'));
    $('mixPanel').hidden=false;
    $('mixPerson').value=id;
    $('mixToggle').setAttribute('aria-expanded','true');
    stageView.people.get(id)?.name.setAttribute('aria-expanded','true');
    if(trigger?.detail===0)$('mixPanel').querySelector('input')?.focus();
}
function stagePerson(person){
    const id=person.id;
    const row=document.createElement('div'), name=document.createElement('button');
    row.className=person.own?'person own':'person';
    name.className='person-name';
    name.setAttribute('aria-controls',person.own?'mic':'mixPanel');
    const avatar=makeAvatar(person.name,true,person.own?null:id);
    const state=document.createElement('span');
    state.className='person-state';
    const action=document.createElement('button');
    action.className='person-share';
    if(!person.own)bindFileTarget(row,id,person.name);
    name.onclick=e=>{
        if(person.own)return $('mic').click();
        if(stageView.mixing===id)closeMix();
        else showMix(id,e);
    };
    action.onclick=()=>{
        const peer=cards.get(id);
        if(peer?.watchPaused)peer.watch.click();
        else focusStage(id);
    };
    row.append(avatar,name,state,action);
    $('participants').append(row);
    return {row,name,avatar,state,action};
}
function updateStage(names){
    const view=stageView;
    if(view.joined!==joined){
        view.joined=joined;
        setNavigation(!joined);
        closeStats();
        closeMix();
        const panel=document.querySelector('.connection-panel');
        if(joined){
            $('headerInvite').before($('emptyPeer'));
            document.querySelector('.call-controls').prepend(panel);
            if($('directSection').hidden){
                setSidebar(true);
                document.querySelector('.shell').classList.remove('sidebar-open');
            }
        }else{
            document.querySelector('.call-welcome').append($('emptyPeer'));
            document.querySelector('.user-panel').before(panel);
            if($('directSection').hidden)setSidebar(false);
            view.primary=null;
        }
        syncSidebarState();
    }
    view.names=names;
    $('membersTotal').textContent=names.length;
    for(const [id,person] of view.people){
        if(names.some(n=>n.id===id))continue;
        if(view.mixing===id)closeMix();
        person.row.remove();
        view.people.delete(id);
    }
    const others=names.filter(n=>!n.own);
    const select=$('mixPerson');
    if(select.options.length!==others.length || others.some((n,i)=>select.options[i].value!==n.id||select.options[i].text!==n.name)){
        select.replaceChildren(...others.map(n=>new Option(n.name,n.id)));
        if(view.mixing)select.value=view.mixing;
    }
    $('mixToggle').disabled=!others.length;
    for(const n of names){
        if(!view.people.has(n.id))view.people.set(n.id,stagePerson(n));
        const {row,name,avatar,state}=view.people.get(n.id);
        const label=n.own?'我':n.name;
        if(name.textContent!==label){
            name.textContent=label;
            name.title=n.own?'开关麦克风':'调节 '+label+' 的音量';
            avatar.textContent=Array.from(label)[0];
            if(!n.own){
                bindFileTarget(avatar,n.id,label,true);
                avatar.title+=' · 右键管理好友';
            }
        }
        row.classList.toggle('speaking',!!n.speaking);
        const glyph=n.deafened?'headphones':n.mic===false?'micOff':'';
        if(state.dataset.glyph!==glyph){
            state.dataset.glyph=glyph;
            state.innerHTML=glyph?icon(glyph):'';
            state.title=glyph==='headphones'?'耳机静音':glyph?'麦克风静音':'';
        }
    }
    layoutMedia();
}
function focusStage(id){
    stageView.primary=id;
    stageView.selfSelected=id==='me';
    stageView.tiled=false;
    layoutMedia();
}
function layoutMedia(){
    if(!joined || document.body.classList.contains('mini-mode'))return;
    const view=stageView;
    const screens=$('screens');
    const shares=[...cards].filter(([id,item])=>peerState.get(id)?.screen&&!item.watchPaused)
        .map(([id,item])=>[id,item.card]);
    if(display)shares.push(['me',screens.querySelector('.local-card')]);
    const count=shares.length;
    if(!display)view.selfSelected=false;
    if(!shares.some(([id])=>id===view.primary) || (view.primary==='me'&&count>1&&!view.selfSelected))
        view.primary=shares[0]?.[0]||null;
    const grid=view.tiled && count>1;
    screens.classList.toggle('single-share',count===1);
    screens.dataset.layout=grid?'grid':count>1?'focus':count?'single':'voice';
    screens.dataset.count=count;
    $('stageContext').textContent=count?(count===1?'屏幕共享':count+' 路共享'):'语音通话';
    $('layoutToggle').hidden=count<2;
    $('layoutToggle').setAttribute('aria-pressed',String(grid));
    $('layoutText').textContent=grid?'主画面':'平铺';
    const local=screens.querySelector('.local-card');
    for(const card of [local,...[...cards.values()].map(item=>item.card)]){
        const id=shares.find(([,node])=>node===card)?.[0];
        const button=card.querySelector('.focus-tile');
        if(id && button) {
            const label=id==='me'?'我':cards.get(id).username.textContent;
            if(button.dataset.label!==label){
                button.dataset.label=label;
                button.setAttribute('aria-label','设为主画面 · '+label);
                button.replaceChildren();
                const caption=document.createElement('span');
                caption.textContent=label;
                button.innerHTML=icon('pin');
                button.append(caption);
            }
        }
        card.classList.toggle('on-stage',!!id);
        card.classList.toggle('primary-view',!!id && id===view.primary);
    }
    for(const n of view.names){
        const entry=view.people.get(n.id);
        if(!entry)continue;
        const {row,action}=entry;
        const paused=cards.get(n.id)?.watchPaused;
        const sharing=n.own?!!display:!!n.screen;
        row.classList.toggle('sharing',sharing);
        row.classList.toggle('presenting',n.id===view.primary);
        action.hidden=!sharing;
        if(!sharing)continue;
        const text=paused?'观看共享':n.own&&shareHold?'已暂停':'共享中';
        if(action.dataset.text!==text){
            action.dataset.text=text;
            action.innerHTML=icon(paused?'play':'screen')+'<span>'+text+'</span>';
        }
        action.title=paused?'恢复观看 '+n.name:'主画面 · '+n.name;
        action.setAttribute('aria-label',action.title);
    }
    refreshStageTools();
}
function refreshStageTools(){
    const item=cards.get(stageView.primary);
    $('stageTools').hidden=!item;
    if(!item)return;
    const request=item.card.querySelector('.request-control');
    $('stageControl').disabled=!request||request.disabled;
    $('stageControl').title=request?.title||'一起操作';
}

function setupStage(){
    const main=document.querySelector('.main-call');
    const localFocus=document.createElement('button');
    localFocus.className='focus-tile';
    localFocus.onclick=()=>focusStage('me');
    $('localVideo').parentElement.append(localFocus);
    const empty=$('emptyPeer');
    document.querySelector('.call-welcome').append(empty);
    main.append($('statsPanel'));
    // Keep the two popovers between the collaboration banner and the control strip.
    const bounds=new ResizeObserver(()=>{
        main.style.setProperty('--hold-height',$('shareHold').offsetHeight+'px');
        main.style.setProperty('--remote-height',$('remotePanel').offsetHeight+'px');
    });
    bounds.observe($('shareHold'));
    bounds.observe($('remotePanel'));
    $('navToggle').onclick=()=>setNavigation($('navToggle').getAttribute('aria-expanded')!=='true');
    $('voiceChannel').onclick=()=>{if(!joined)run(quickJoin);else setNavigation(false);};
    $('chatToggle').onclick=()=>sidebarVisible()&&stageView.panel==='messages'&&$('directSection').hidden?setSidebar(false):openRoomChat();
    $('chatChannel').onclick=openRoomChat;
    $('membersToggle').onclick=()=>setSidebar(true,'members');
    $('closeSide').onclick=()=>{setSidebar(false);$('chatToggle').focus();};
    $('closeStats').onclick=()=>{closeStats();$('connectionDetails').focus();};
    $('connectionLabel').onclick=()=>$('connectionDetails').click();
    $('layoutToggle').onclick=()=>{stageView.tiled=!stageView.tiled;layoutMedia();};
    for(const key of panelTabs)$(key+'Tab').onclick=()=>browseTab(key);
    $('sideTabs').onkeydown=e=>{
        if(!e.target.matches('[role=tab]'))return;
        const i=panelTabs.indexOf(stageView.panel);
        const key={Home:0,End:2,ArrowLeft:(i+2)%3,ArrowRight:(i+1)%3}[e.key];
        if(key===undefined)return;
        e.preventDefault();browseTab(panelTabs[key]);$(panelTabs[key]+'Tab').focus();
    };
    $('participants').onkeydown=e=>{
        if(!['ArrowLeft','ArrowRight','Home','End'].includes(e.key))return;
        const buttons=[...$('participants').querySelectorAll('.person-name')].sort((a,b)=>a.getBoundingClientRect().left-b.getBoundingClientRect().left);
        const current=buttons.indexOf(e.target);
        if(current<0)return;
        e.preventDefault();
        const last=buttons.length-1;
        buttons[e.key==='Home'?0:e.key==='End'?last:(current+(e.key==='ArrowLeft'?last:1))%buttons.length].focus();
    };
    $('mixToggle').onclick=e=>{
        if(stageView.mixing)return closeMix();
        showMix(cards.has(stageView.primary)?stageView.primary:cards.keys().next().value,e);
    };
    $('mixPerson').onchange=()=>showMix($('mixPerson').value);
    $('mixClose').onclick=()=>closeMix(true);
    $('mixPin').onclick=()=>{
        stageView.pinned=!stageView.pinned;
        $('mixPin').setAttribute('aria-pressed',String(stageView.pinned));
        $('mixPin').title=stageView.pinned?'取消固定':'固定混音器';
    };
    for(const [button,selector] of Object.entries({stageFile:'.send-file',stageControl:'.request-control',
        stageMini:'.tile-mini',stageFull:'.tile-action',stageWatch:'.watch-toggle'})){
        $(button).onclick=()=>cards.get(stageView.primary)?.card.querySelector(selector)?.click();
    }
    document.addEventListener('pointerdown',e=>{
        if(!e.target.closest || document.querySelector('dialog[open],:popover-open'))return;
        if(joined&&!e.target.closest('#navigation,#navToggle'))setNavigation(false);
        if(!e.target.closest('#statsPanel,.connection-panel'))closeStats();
        if(!stageView.pinned&&!e.target.closest('#mixPanel,#mixToggle,.person-name,.member-name'))closeMix();
    });
    document.addEventListener('keydown',e=>{
        if(e.key!=='Escape'||e.isComposing||document.querySelector('dialog[open],:popover-open'))return;
        if(fullscreenArea || e.target.closest?.('.controlling'))return;
        if(stageView.mixing)closeMix(true);
        else if(!$('statsPanel').hidden){closeStats();$('connectionDetails').focus();}
        else if(joined&&$('navToggle').getAttribute('aria-expanded')==='true'){setNavigation(false);$('navToggle').focus();}
        else if(innerWidth<=1100&&sidebarVisible())$('closeSide').click();
        else return;
        e.preventDefault();e.stopImmediatePropagation();
    },true);
    window.addEventListener('resize',syncSidebarState);
    setSidebar(false);
    setupVideoScenes();
}

function setupVideoScenes(){
    const buttons=[...document.querySelectorAll('[data-scene]')];
    const hints={
        motion:'动态画面优先。带宽不足时先稳住 30 帧，条件允许时尝试 60 帧。',
        detail:'文字细节优先。带宽不足时先降低帧率，尽量保留清晰度。',
        custom:'手动选择分辨率、帧率、带宽上限和编码器。'
    };
    function mark(scene){
        for(const button of buttons)button.setAttribute('aria-pressed',String(button.dataset.scene===scene));
        $('sceneHint').textContent=hints[scene];
    }
    mark(settings.adaptive && settings.mode!=='balanced'?settings.mode:'custom');
    for(const button of buttons)button.onclick=()=>{
        const scene=button.dataset.scene;
        if(scene!=='custom'){
            $('adaptive').checked=true;
            $('mode').value=scene;
            $('mode').dispatchEvent(new Event('change'));
        }
        mark(scene);
        if(scene==='custom')$('quality').focus();
    };
    for(const id of ['adaptive','mode','quality','bitrate','codec'])$(id).addEventListener('change',()=>mark('custom'));
}
