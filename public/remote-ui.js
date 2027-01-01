'use strict';
const remoteSession=new FriendsRemote.Remote(call,native?.remote),remoteTiles=new Map();
function placePointer(cursor,p,area,video){const r=area.getBoundingClientRect(),scale=Math.min(r.width/(video.videoWidth||r.width),r.height/(video.videoHeight||r.height)),w=(video.videoWidth||r.width)*scale,h=(video.videoHeight||r.height)*scale;cursor.style.left=((r.width-w)/2+p.x*w)+'px';cursor.style.top=((r.height-h)/2+p.y*h)+'px';}
function drawPointers(tile,list){const keep=new Set();for(const p of list){keep.add(p.id);let el=tile.pointers.get(p.id);if(!el){el=document.createElement('span');el.className='coop-cursor';tile.pointers.set(p.id,el);tile.overlay.append(el);}el.textContent='➤ '+(remoteSession.control?.actor===p.id?'我':p.name);el.style.color=p.color;const pos=remoteSession.control?.peer===tile.id&&remoteSession.control.actor===p.id&&tile.moved?tile.point:p;placePointer(el,pos,tile.area,tile.video);}for(const [id,el]of tile.pointers)if(!keep.has(id)){el.remove();tile.pointers.delete(id);}tile.list=list;tile.overlay.hidden=!list.length;}
function setupRemoteTile(id,item){if(remoteTiles.has(id))return;const area=item.video.parentElement;area.tabIndex=0;area.classList.add('remote-surface');const overlay=document.createElement('div');overlay.className='coop-pointers';overlay.hidden=true;area.append(overlay);
    const request=document.createElement('button');
    request.className='request-control';
    request.innerHTML=icon('pointer');
    request.onclick=()=>run(()=>{
        if(!native?.remote)throw new Error('所有成员需要 2.4 桌面版');
        remoteSession.request(id);
    },'remote');
    item.tools.insertBefore(request,item.watch);
    // Fullscreen and floating viewers hide the room banner. Keep revocation in reach.
    const stop=document.createElement('button');
    stop.className='overlay-stop';
    stop.hidden=true;
    stop.onclick=()=>$('remoteEnd').click();
    area.append(stop);
    const tile={id,area,overlay,stop,video:item.video,request,point:{x:.5,y:.5},pointers:new Map(),list:[],moved:false,pointerId:null};remoteTiles.set(id,tile);
    const locate=e=>FriendsRemote.point(area.getBoundingClientRect(),item.video.videoWidth,item.video.videoHeight,e.clientX,e.clientY),active=()=>remoteSession.control?.peer===id;let lastMove=0;
    area.addEventListener('pointermove',e=>{if(!active())return;const p=locate(e);if(!p)return;tile.point=p;tile.moved=true;const own=tile.pointers.get(remoteSession.control.actor);if(own)placePointer(own,p,area,item.video);if(performance.now()-lastMove<32)return;lastMove=performance.now();remoteSession.sendInput({type:'move',...p});});
    area.addEventListener('pointerdown',e=>{if(!active()||e.target.closest('button'))return;const p=locate(e);if(!p||![0,1,2].includes(e.button))return;e.preventDefault();e.stopPropagation();area.focus();tile.pointerId=e.pointerId;
        try{area.setPointerCapture(e.pointerId);}catch{}
        tile.point=p;remoteSession.sendInput({type:'button',action:'down',button:e.button,...p});});
    area.addEventListener('pointerup',e=>{if(!active()||e.target.closest('button'))return;e.preventDefault();remoteSession.sendInput({type:'button',action:'up',button:e.button,...(locate(e)||tile.point)});if(area.hasPointerCapture(e.pointerId))area.releasePointerCapture(e.pointerId);tile.pointerId=null;});
    area.addEventListener('pointercancel',()=>{if(active())remoteSession.sendInput({type:'release'});});area.addEventListener('contextmenu',e=>{if(active())e.preventDefault();});
    area.addEventListener('wheel',e=>{if(!active())return;const p=locate(e);if(!p)return;e.preventDefault();remoteSession.sendInput({type:'wheel',...p,delta:Math.max(-1200,Math.min(1200,Math.round(-e.deltaY*(e.deltaMode===1?40:1))))||-120});},{passive:false});
    for(const type of ['keydown','keyup'])area.addEventListener(type,e=>{if(!active()||e.target!==area)return;if(e.key==='Escape'){e.preventDefault();e.stopPropagation();run(()=>remoteSession.stopControl('escape'));return;}const vk=FriendsRemote.keyCode(e.code);if(!vk)return;e.preventDefault();e.stopPropagation();remoteSession.sendInput({type:'key',action:type==='keydown'?'down':'up',vk});});
    area.addEventListener('blur',()=>{if(active())remoteSession.sendInput({type:'release'});});item.video.addEventListener('dblclick',e=>{if(active()){e.preventDefault();e.stopImmediatePropagation();}},true);renderRemote();
}
function renderRemote(){const r=remoteSession;$('remotePanel').hidden=!r.requests.size&&!r.hosts.size&&!r.control&&!r.requested&&!r.authorizing;
    $('remoteStatus').textContent=r.hosts.size?'已有 '+r.hosts.size+' 位成员获准协作 · 本地操作优先':r.control?'正在操作对方桌面 · 点击画面获取键盘 · Esc 结束控制':r.authorizing?'正在等待本机确认…':r.requested?'等待对方允许本次协作…':r.requests.size+' 个协作申请等待处理';
    $('remoteEnd').hidden=!r.hosts.size&&!r.control&&!r.requested&&!r.authorizing;$('remoteEnd').textContent=r.hosts.size?'结束全部协作':r.control?'结束控制':'取消请求';$('remoteEsc').hidden=!r.control;native?.remote?.capture(!!r.control).catch(error=>console.warn(error));
    $('remoteRequests').replaceChildren();for(const p of r.requests.values()){const row=document.createElement('div');row.className='remote-member';const label=document.createElement('span');label.textContent=p.name+' 请求一起操作';const allow=document.createElement('button');allow.className='primary';allow.textContent='允许';allow.disabled=!!r.authorizing;allow.onclick=()=>run(()=>{if(!display||shareHold||currentSource?.type!=='screen'){r.deny(p.peer,'share-required');throw new Error('请先共享整个屏幕，再允许协作。');}return r.allow(p.peer);},'remote');const deny=document.createElement('button');deny.textContent='拒绝';deny.onclick=()=>r.deny(p.peer);row.append(label,allow,deny);$('remoteRequests').append(row);}
    $('remoteMembers').replaceChildren();for(const h of r.hosts.values()){const row=document.createElement('div');row.className='remote-member';const label=document.createElement('span');label.textContent='● '+h.name;label.style.color=h.color;const stop=document.createElement('button');stop.textContent='撤销此成员';stop.onclick=()=>run(()=>r.stopHost(h.peer));row.append(label,stop);$('remoteMembers').append(row);}
    for(const [id,t]of remoteTiles){
        t.stop.hidden=$('remoteEnd').hidden;
        t.stop.textContent=$('remoteEnd').textContent;
        const active=r.control?.peer===id;
        if (active || r.requested?.peer===id) call.resetPlayback(id);
        const supported=call.peers.get(id)?.controlProtocol===2;
        t.area.classList.toggle('controlling',active);
        t.request.disabled=!supported||!!r.hosts.size||!!r.control||!!r.requested||!!r.requests.size||!!r.authorizing;
        t.request.dataset.action=active?'正在协作':supported?'请求一起操作':'协作需要双方更新客户端';
        const item=cards.get(id);
        if(item)labelViewTools(item,item.username.textContent);
        if(!active){
            t.moved=false;
            if(t.pointerId!==null&&t.area.hasPointerCapture(t.pointerId))t.area.releasePointerCapture(t.pointerId);
            t.pointerId=null;
        }}
    requestAnimationFrame(layoutMedia);
}
$('remoteEnd').onclick=()=>run(()=>remoteSession.stop());$('remoteEsc').onclick=()=>{remoteSession.sendInput({type:'key',action:'down',vk:27});remoteSession.sendInput({type:'key',action:'up',vk:27});};
remoteSession.addEventListener('state',renderRemote);remoteSession.addEventListener('error',e=>reportError('remote',e.detail.message));
remoteSession.addEventListener('cursors',e=>{const t=remoteTiles.get(e.detail.peer);if(t)drawPointers(t,e.detail.cursors);if(remoteSession.control?.peer===e.detail.peer){const owner=e.detail.ownerPeer;$('remoteBusy').textContent=owner==='local'?'共享方正在本地操作，远程自动让行':owner&&owner!==remoteSession.control.actor?(call.peers.get(owner)?.name||'另一位成员')+' 正在操作，稍后点击接手':'各人指针独立移动，点击和键盘自动协调';}});
remoteSession.addEventListener('busy',e=>{$('remoteBusy').textContent=e.detail.reason==='protected'?'目标窗口拒绝输入（可能为管理员或安全窗口）':e.detail.reason==='remote'?'另一位成员正在操作，稍后点击接手':'本地输入或焦点冲突，远程暂缓；请稍后点击目标继续';});
call.addEventListener('peer',e=>{const item=cards.get(e.detail.id);if(item)setupRemoteTile(e.detail.id,item);});call.addEventListener('compatibility',renderRemote);call.addEventListener('peerleft',e=>remoteTiles.delete(e.detail.id));
call.addEventListener('data',e=>{if(e.detail.data.type==='state'&&!e.detail.data.screen){const tile=remoteTiles.get(e.detail.id);if(tile)drawPointers(tile,[]);if(remoteSession.control?.peer===e.detail.id)run(()=>remoteSession.stopControl('share-stopped'));}});
window.addEventListener('resize',()=>{for(const tile of remoteTiles.values())drawPointers(tile,tile.list);});window.addEventListener('blur',()=>remoteSession.sendInput({type:'release'}));window.addEventListener('pagehide',()=>{void remoteSession.close().catch(()=>{});});renderRemote();
