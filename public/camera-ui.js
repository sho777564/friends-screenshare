'use strict';

// Only preferences persist. Acquiring a track always needs a fresh user action.
const cameraTiles = new Map();
let cameraCapture = null, cameraPending = false, cameraRevision = 0;
const cameraKey = id=>'camera:'+id;
function cameraDevices(devices){
    const select=$('cameraDevice');
    const current=select.value || localStorage.getItem('friendsCameraDevice') || '';
    const list=devices.filter(d=>d.kind==='videoinput' && d.deviceId && d.deviceId!=='default');
    select.replaceChildren(new Option('系统默认摄像头',''),
        ...list.map((d,i)=>new Option(d.label || '摄像头 '+(i+1),d.deviceId)));
    if(current && !list.some(d=>d.deviceId===current))select.add(new Option('上次选择的摄像头（暂不可用）',current));
    select.value=current;
}
function cameraControls(){
    const on=!!cameraCapture;
    const text=on?'关闭摄像头':cameraPending?'取消开启摄像头':'开启摄像头';
    const toggle=$('camera');
    if(toggle.dataset.icon!==(on?'camera':'cameraOff')) {
        toggle.dataset.icon=on?'camera':'cameraOff';
        buttonIcon('camera',toggle.dataset.icon);
    }
    toggle.classList.toggle('camera-live',on);
    toggle.title=text;
    toggle.setAttribute('aria-label',text);
    toggle.setAttribute('aria-pressed',String(on));
    toggle.setAttribute('aria-busy',String(cameraPending));
    toggle.disabled=$('cameraSettingsToggle').disabled=!joined;
    $('cameraDevice').disabled=$('cameraQuality').disabled=cameraPending;
    $('cameraSettingsToggle').textContent=text;
    const status=$('cameraStatus');
    status.textContent=cameraPending?'正在连接摄像头…':on?'摄像头已开启 · 房间内支持视频的成员可以看到你':
        joined?'摄像头已关闭。开启后，房间内支持视频的成员可以看到你。':'加入房间后可手动开启。每次入房默认关闭。';
    const preview=$('cameraPreview');
    const stream=$('settingsDialog').open && !status.parentElement.hidden ? cameraCapture : null;
    preview.hidden=!stream;
    if(preview.srcObject!==stream){
        preview.srcObject=stream;
        if(stream)preview.play().catch(()=>{});
    }
    $('cameraPlaceholder').hidden=!!stream;
    document.body.classList.toggle('mirror-self',$('cameraMirror').checked);
}
function stopCamera(){
    ++cameraRevision;
    cameraPending=false;
    const old=cameraCapture;
    cameraCapture=null;
    old?.getTracks().forEach(track=>track.stop());
    void native?.prepareCamera?.(false).catch(()=>{});
    if(call.tracks.camera)void call.setTrack('camera',null).catch(console.warn);
    cameraControls();
    if(joined)publish();
    layoutMedia();
}
async function startCamera(){
    if(!joined || cameraPending)return;
    const revision=++cameraRevision;
    const current=()=>joined && cameraRevision===revision;
    const device=$('cameraDevice').value;
    const height=Number($('cameraQuality').value);
    const old=cameraCapture;
    let next;
    cameraPending=true;
    cameraControls();
    try{
        await native?.prepareCamera?.(true);
        if(!current())return;
        next=await navigator.mediaDevices.getUserMedia({audio:false,video:{
            ...(device?{deviceId:{exact:device}}:{}),
            width:{ideal:Math.round(height*16/9),max:Math.round(height*16/9)},height:{ideal:height,max:height},
            frameRate:{ideal:30,max:30}
        }});
        if(!current())return;
        const track=next.getVideoTracks()[0];
        if(!track || track.readyState==='ended')throw new Error('Camera unavailable');
        cameraCapture=next;
        track.onended=()=>{
            if(cameraCapture!==next)return;
            stopCamera();toast('摄像头已断开，语音和屏幕共享不受影响。');
        };
        old?.getTracks().forEach(t=>t.stop());
        await call.setTrack('camera',track,next);
        if(!current())return;
        layoutMedia();
        publish();
        void enumerate().catch(()=>{});
        if(call.peers.size && [...call.peers.values()].every(p=>p.clientVersion && !p.cameraCapable))
            toast('当前成员的版本不支持视频，请对方更新同屏。');
    }catch(error){
        if(!current())return;
        if(cameraCapture===next && next)stopCamera();
        const reason=({NotAllowedError:'请在系统隐私设置中允许摄像头访问',NotFoundError:'未找到摄像头，请检查连接',
            NotReadableError:'无法读取摄像头，请检查是否被其他应用占用',OverconstrainedError:'当前摄像头或画质不可用，请更换设置'})[error.name] || '请检查设备与系统权限';
        const message='摄像头开启失败，'+reason;
        toast(message);
        return message;
    }finally{
        if(next!==cameraCapture)next?.getTracks().forEach(t=>t.stop());
        if(current()){
            cameraPending=false;
            void native?.prepareCamera?.(false).catch(()=>{});
            cameraControls();
        }
    }
}
function setupCamera(){
    const device=localStorage.getItem('friendsCameraDevice');
    if(device)$('cameraDevice').add(new Option('上次选择的摄像头',device,true,true));
    const quality=localStorage.getItem('friendsCameraQuality');
    if(['360','720','1080'].includes(quality))$('cameraQuality').value=quality;
    $('cameraMirror').checked=localStorage.getItem('friendsCameraMirror')!=='false';
    $('camera').onclick=$('cameraSettingsToggle').onclick=()=>run(async()=>{
        if(cameraCapture || cameraPending)return stopCamera();
        const error=await startCamera();
        if(error)$('cameraStatus').textContent=error;
    });
    $('cameraOptions').onclick=()=>openSettings('camera');
    $('camera').oncontextmenu=e=>{e.preventDefault();openSettings('camera');};
    $('cameraMirror').onchange=()=>{
        localStorage.setItem('friendsCameraMirror',String($('cameraMirror').checked));cameraControls();
    };
    for(const [key,id] of [['friendsCameraDevice','cameraDevice'],['friendsCameraQuality','cameraQuality']]){
        $(id).onchange=()=>run(async()=>{
            const value=$(id).value;
            const error=cameraCapture ? await startCamera() : null;
            if(error){
                $(id).value=localStorage.getItem(key) || (id==='cameraQuality'?'720':'');
                $('cameraStatus').textContent=error;
            }else localStorage.setItem(key,value);
        });
    }
    $('settingsDialog').addEventListener('close',cameraControls);
    native?.onCameraStop?.(stopCamera);
    cameraControls();
}

function makeCameraTile(id){
    const key=cameraKey(id);
    const card=document.createElement('article');
    card.className='media-card camera-card on-stage';
    card.innerHTML='<div class="video-area"><video autoplay muted playsinline></video><button class="focus-tile"></button><span class="camera-caption"></span><div class="view-tools"></div></div>';
    const area=card.firstElementChild,video=area.querySelector('video'),tools=area.querySelector('.view-tools');
    card.classList.toggle('camera-self',id==='me');
    const action=(title,symbol,handler)=>{
        const button=document.createElement('button');
        button.dataset.action=title;
        button.title=title;
        button.innerHTML=icon(symbol);
        button.onclick=()=>run(handler);
        tools.append(button);
    };
    if(id==='me')action('关闭摄像头','cameraOff',stopCamera);
    if(native?.mini)action('小窗观看','mini',()=>enterMini(key));
    action('切换全屏','fullscreen',()=>toggleFullscreen(area));
    area.querySelector('.focus-tile').onclick=()=>focusStage(key);
    video.ondblclick=()=>run(()=>toggleFullscreen(area));
    video.muted=true;
    $('screens').append(card);
    return {id,key,card,area,video,tools,caption:area.querySelector('.camera-caption')};
}
function renderCameras(){
    const live=new Map();
    if(joined){
        for(const [id,p] of call.peers)if(p.cameraCapable && peerState.get(id)?.camera && p.incoming?.camera)
            live.set(cameraKey(id),{id,stream:p.incoming.camera,name:displayPeerName(id,p.name)});
        if(cameraCapture)live.set(cameraKey('me'),{id:'me',stream:cameraCapture,name:'我'});
    }
    for(const [key,item] of cameraTiles)if(!live.has(key)){
        cameraTiles.delete(key);
        if(fullscreenArea===item.area)run(exitFullscreen);
        if(miniPeer===key)run(async()=>{restoreMiniView();await native.mini(false);});
        item.video.srcObject=null;item.card.remove();
    }
    for(const [key,{id,stream,name}] of live){
        if(!cameraTiles.has(key))cameraTiles.set(key,makeCameraTile(id));
        const item=cameraTiles.get(key);
        if(item.caption.textContent!==name){
            item.caption.textContent=name;
            item.card.setAttribute('aria-label',name+'的摄像头');
            item.tools.setAttribute('aria-label',name+'的摄像头');
            for(const button of item.tools.children)button.setAttribute('aria-label',button.dataset.action+' · '+name);
        }
        item.card.classList.toggle('speaking',!!peerState.get(id)?.speaking);
        const visible=!viewerMinimized && (!miniPeer || miniPeer===key) && (!fullscreenArea || fullscreenArea===item.area);
        const source=visible?stream:null;
        if(item.video.srcObject!==source){
            item.video.srcObject=source;
            if(source)item.video.play().catch(()=>{});
        }
    }
}
