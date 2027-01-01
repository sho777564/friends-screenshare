'use strict';
const publicSignal=new URLSearchParams(location.search).has('public');
const report={started:new Date().toISOString(),scope:'Four native WebRTC endpoints on ONE PC; local signaling, generated files/audio/video, simulated OS input sink. Not a four-PC WAN quality test.',checks:[]};
const $=id=>document.getElementById(id),sleep=ms=>new Promise(r=>setTimeout(r,ms));
const check=(name,pass,detail={})=>{report.checks.push({name,pass:!!pass,...detail});$('results').textContent=JSON.stringify(report,null,2);if(!pass)throw new Error(name);};
async function until(fn,what,ms=30000){const end=Date.now()+ms;while(Date.now()<end){if(await fn())return;await sleep(25);}throw new Error('Timeout: '+what);}
async function run(){const clients=[],managers=[],remotes=[],tracks=[],timers=[];let ctx;
 try{
  if(publicSignal)report.scope=report.scope.replace('local signaling','PUBLIC MiroTalk signaling in a generated random test room');
  const ids=['a','b','c','d'],names=['共享方','同学乙','同学丙','围观丁'],errors=[];
  for(let i=0;i<4;i++){const c=new FriendsMedia.Conference({name:names[i]});clients.push(c);
   if (!publicSignal && i<3) c.networkHealth = new FriendsNetworkHealth.Monitor(c,async () =>
    ({kind:'wifi',bars:i+1,count:12,missed:i,ms:5,peak:20,ssid:'not for transmission'}));
   c.addEventListener('error',e=>errors.push(e.detail.message));if(!publicSignal)c.socket={id:ids[i],connected:true,emit(type,data){const to=clients[ids.indexOf(data.peer_id)];if(type==='relaySDP')queueMicrotask(()=>to.receiveDescription({peer_id:ids[i],session_description:data.session_description}).catch(e=>errors.push(e.message)));if(type==='relayICE')queueMicrotask(()=>to.receiveIce({peer_id:ids[i],ice_candidate:data.ice_candidate}).catch(e=>errors.push(e.message)));}};}
  ctx=new AudioContext({sinkId:{type:'none'}});await ctx.resume();
  for(let i=0;i<4;i++){
   for(const [kind,hz] of [['voice',220+i*40],['sound',660+i*60]]){const osc=ctx.createOscillator(),gain=ctx.createGain(),dest=ctx.createMediaStreamDestination();gain.gain.value=.1;osc.frequency.value=hz;osc.connect(gain).connect(dest);osc.start();tracks.push(...dest.stream.getTracks());await clients[i].setTrack(kind,dest.stream.getAudioTracks()[0],dest.stream);}
   const canvas=document.createElement('canvas');canvas.width=640;canvas.height=360;$('surface').append(canvas);const g=canvas.getContext('2d');const draw=()=>{g.fillStyle=['#123','#213','#132','#321'][i];g.fillRect(0,0,640,360);g.fillStyle='#9af';g.fillRect((Date.now()/9+i*40)%600,20,40,300);};draw();timers.push(setInterval(draw,33));const stream=canvas.captureStream(30);tracks.push(...stream.getTracks());await clients[i].setTrack('screen',stream.getVideoTracks()[0],stream);
  }
  if(publicSignal){const room='group-test-'+crypto.randomUUID();for(let i=0;i<4;i++){await clients[i].join(room);await until(()=>clients[i].socket?.connected,'public signaling '+i);ids[i]=clients[i].socket.id;await sleep(250);}}
  else for(let i=0;i<4;i++)for(let j=i+1;j<4;j++){const peers=Object.fromEntries(ids.map((id,k)=>[id,{peer_name:names[k]}]));await clients[j].addPeer({peer_id:ids[i],peers,should_create_offer:false});await clients[i].addPeer({peer_id:ids[j],peers,should_create_offer:true});}
  await until(()=>clients.every(c=>c.peers.size===3&&[...c.peers.values()].every(p=>p.pc.connectionState==='connected'&&p.channel?.readyState==='open'&&p.controlProtocol===2)),'all six links');
  check('Four clients, six bidirectional WebRTC links, each with four separate media slots',clients.every(c=>[...c.peers.values()].every(p=>p.pc.getTransceivers().length===4)));
  check('Stable participant identities cross the real peer hello handshake', clients.every(c => [...c.peers.values()].every(p => p.identity === clients[ids.indexOf(p.id)].uuid)));
  await until(() => clients.every(c => [...c.peers.values()].every(p => p.tx.screen.sender.getParameters().encodings.every(e => e.maxBitrate === 4000000))), 'four-member sender budget');
  check('Total 12 Mbps video budget divides to 4 Mbps per remote member',clients.every(c=>[...c.peers.values()].every(p=>p.tx.screen.sender.getParameters().encodings.every(e=>e.maxBitrate===4000000))));
  const canRed = RTCRtpReceiver.getCapabilities('audio').codecs.some(c => c.mimeType.toLowerCase() === 'audio/red');
  const firstCodec = tx => tx.sender.getParameters().codecs[0]?.mimeType.toLowerCase();
  if (canRed) check('Only microphone slots prefer RED across all six links', clients.every(c =>
   [...c.peers.values()].every(p => firstCodec(p.tx.voice) === 'audio/red' && firstCodec(p.tx.sound) === 'audio/opus')));
  if(!publicSignal){
   const peers=clients.flatMap(c=>[...c.peers.values()]);
   check('No camera sent at join, all peers support the isolated fourth slot',peers.every(p=>p.cameraCapable && !p.tx.camera.sender.track));
   const streams=clients.map(c=>c.tracks.screen.clone());
   tracks.push(...streams);
   await Promise.all(clients.map((c,i)=>c.setTrack('camera',streams[i])));
   await until(async()=> (await Promise.all(clients.map(c=>c.stats()))).flat().every(row=>
    ['screen','camera'].every(kind=>row.media.some(m=>m.direction==='receive' && m.kind===kind && m.bitrate>0 && m.height>0))
   ),'independent screen and camera arrive on all twelve paths');
   check('Four cameras and four screens carry independent frames',peers.every(p=>p.tx.camera.sender.track!==p.tx.screen.sender.track && p.incoming.camera!==p.incoming.screen));
   const first=clients[0].peers.get(ids[1]), second=clients[0].peers.get(ids[2]);
   const cap=p=>p.tx.camera.sender.getParameters().encodings[0].maxBitrate;
   const weak={id:first.id,rttMs:300,availableMbps:.45,media:[]};
   await clients[0].adaptCameras([weak]);
   check('Only the weak viewer receives a lower camera ceiling; mic and display keep their budgets',
    cap(first)===65000 && cap(second)===400000 && first.tx.voice.sender.getParameters().encodings[0].maxBitrate===64000 &&
    first.tx.screen.sender.getParameters().encodings[0].maxBitrate===4000000);
   for(let i=0;i<6;i++)await clients[0].adaptCameras([{...weak,rttMs:45,availableMbps:6}]);
   check('Camera quality returns gradually on recovery',cap(first)===400000);
   await clients[0].setTrack('camera',null);
   await clients[0].setTrack('camera',streams[0]);
   check('Camera restart reuses sender and preserves display',first.tx.camera.sender.track===streams[0] && first.tx.screen.sender.track===clients[0].tracks.screen);
   await Promise.all(clients.map(c=>c.setTrack('camera',null)));
   streams.forEach(t=>t.stop());
   check('Closing all cameras keeps voice and display live',peers.every(p=>!p.tx.camera.sender.track && p.tx.voice.sender.track && p.tx.screen.sender.track));
  }
  const guarded = clients[0];
  const guardedPeer = guarded.peers.get(ids[1]);
  if (!publicSignal) {
   const other = clients[1];
   const otherPeer = other.peers.get(ids[0]);
   await until(()=>guardedPeer.lanCapable && otherPeer.lanCapable,'LAN capability');
   const rows = c=>[...c.peers.keys()].map(id=>({id,state:'connected',media:[]}));
   for (let i=0; i<2; i++) {
    for (const client of clients.slice(0,3)) client.networkHealth.sample(rows(client));
    await sleep(100);
   }
   await until(()=>guarded.networkHealth.record(guardedPeer).remote?.result?.bars===2,'peer LAN summary');
   const samples = rows(guarded);
   guarded.networkHealth.sample(samples);
   const summary = i=>samples.find(s=>s.id===ids[i]).remoteLan;
   check('LAN summaries stay separate, exclude identifiers and tolerate an older fourth peer',
    summary(1)?.bars===2 && summary(2)?.bars===3 && !summary(3) && !('ssid' in summary(1)));
   const primary = guardedPeer.pc;
   const primaryVoice = guardedPeer.tx.voice.sender;
   const primaryStream = guardedPeer.incoming.voice;
   const otherScreen = otherPeer.tx.screen.sender;
   const voiceEvents = [];
   const onVoice = ({detail}) => { if (detail.id === guardedPeer.id && detail.kind === 'voice') voiceEvents.push(detail); };
   guarded.addEventListener('track', onVoice);
   const sample = loss => ({ state:'connected', rttMs:49, media:[
    { kind:'voice', direction:'receive', bitrate:32000, loss, lossMeasured:true },
   ] });
   const base = Date.now() - 10000;
   check('The current clients announce independent voice-route support', guardedPeer.voiceRouteCapable && otherPeer.voiceRouteCapable);
   for (let i = 0; i < 6; i++) guarded.voiceRoutes.observe(guardedPeer, sample(i === 1 ? 15 : 0), base + i * 2000);
   check('An isolated loss spike does not start a voice probe', !guardedPeer.voiceRoute);
   for (let i = 0; i < 6; i++) guarded.voiceRoutes.observe(guardedPeer, sample(15), base + i * 2000);
   check('Sustained voice loss at 49 ms starts an isolated probe without moving audio yet',
    guardedPeer.voiceRoute && !guardedPeer.voiceRoute.active && !guardedPeer.voiceRoute.transceiver?.sender.track
    && guardedPeer.pc === primary && primaryVoice.track === guarded.tracks.voice);
   const voiceFeed = setInterval(() => guarded.voiceRoutes.observe(guardedPeer, sample(15), Date.now()), 2000);
   timers.push(voiceFeed);
   await until(() => guardedPeer.voiceRoute?.active && otherPeer.voiceRoute?.active, 'voice alternative activation');
   clearInterval(voiceFeed);
   const activeVoice = guardedPeer.voiceRoute;
   if (canRed) check('Alternate voice also negotiates RED', firstCodec(activeVoice.transceiver) === 'audio/red'
    && firstCodec(otherPeer.voiceRoute.transceiver) === 'audio/red');
   await until(async () => (await guarded.stats()).find(row => row.id === guardedPeer.id)?.media
    .some(row => row.kind === 'voice' && row.direction === 'receive' && row.bitrate > 0), 'alternate voice RTP');
   check('Better voice route carries actual microphone RTP while room, screen and chat stay on their existing connections',
    voiceEvents.at(-1)?.stream === activeVoice.input && activeVoice.transceiver.sender.track === guarded.tracks.voice
    && guardedPeer.pc === primary && otherPeer.tx.screen.sender === otherScreen && guardedPeer.channel.readyState === 'open'
    && (await guarded.stats()).find(row => row.id === guardedPeer.id)?.voiceRoute?.path === 'P2P 直连');
   await guarded.setTrack('voice', null);
   check('Removing the microphone clears both primary and alternate senders', !activeVoice.transceiver.sender.track && !primaryVoice.track);
   await guarded.setTrack('voice', tracks[0], new MediaStream([tracks[0]]));
   const recoveredAt = Date.now();
   activeVoice.activatedAt = recoveredAt - 21000;
   for (let i = 0; i < 6; i++) guarded.voiceRoutes.observe(guardedPeer, sample(0), recoveredAt + i * 2000);
   await until(() => !guardedPeer.voiceRoute && !otherPeer.voiceRoute, 'return after original voice recovered');
   check('Recovery restores the original microphone and does not remove the peer',
    voiceEvents.at(-1)?.stream === primaryStream && guardedPeer.pc === primary && primaryVoice.track === guarded.tracks.voice
    && guardedPeer.voiceRouteStatus.phase === 'direct-restored');
   guarded.removeEventListener('track', onVoice);
  }
  const tightLink = { id: ids[1], protocol:'udp', rttMs:76, availableMbps:.39, media:[
   { kind:'screen', direction:'send', width:640, height:360, bitrate:80000 },
   { kind:'sound', direction:'send', bitrate:100000 },
  ] };
  await guarded.adaptVideo([tightLink]);
  const constrained = guardedPeer.tx.screen.sender.getParameters().encodings[0];
  const senderCaps = () => ids.slice(1).map(id=>{
   const enc=guarded.peers.get(id).tx.screen.sender.getParameters().encodings[0];
   return enc.active ? enc.maxBitrate : 0;
  });
  check('A limited path releases spare video bitrate to the other two real senders',
   senderCaps().join() === '151200,5924400,5924400', {activeCaps:senderCaps()});
  check('Real video sender scales down on a narrow link while the two audio senders retain their bitrates',
   constrained.maxBitrate === 151200 && constrained.maxFramerate === 20 && constrained.scaleResolutionDownBy === 4/3 &&
   tightLink.videoTargetHeight === 270 &&
   guardedPeer.tx.voice.sender.getParameters().encodings[0].maxBitrate === 64000 &&
   guardedPeer.tx.sound.sender.getParameters().encodings[0].maxBitrate === 256000);
  const inbound = clients[1].peers.get(ids[0]).pc;
  const deadline = Date.now() + 12000;
  let scaled;
  while (Date.now() < deadline) {
   scaled = [...(await inbound.getStats()).values()].find(r => r.type === 'inbound-rtp' && r.kind === 'video' && r.mid === '2' && r.frameHeight > 0 && r.frameHeight <= 270);
   if (scaled) break;
   await sleep(100);
  }
  check('The actual receiver decodes the smaller video after sender scaling', !!scaled, {width:scaled?.frameWidth,height:scaled?.frameHeight});
  guardedPeer.videoBudget.goodSince = Date.now() - 8000;
  await guarded.adaptVideo([tightLink]);
  const probing = guardedPeer.tx.screen.sender.getParameters().encodings[0];
  check('A healthy narrow connection can probe without changing video size or frame target',
   probing.maxBitrate === 340000 && tightLink.audioReserveKbps === 128 && probing.scaleResolutionDownBy === constrained.scaleResolutionDownBy &&
   probing.maxFramerate === constrained.maxFramerate && tightLink.videoBudgetReason === 'probing');
  tightLink.media[0].remoteLossFresh = true;
  tightLink.media[0].remoteLoss = 8;
  await guarded.adaptVideo([tightLink]);
  const reduced = guardedPeer.tx.screen.sender.getParameters().encodings[0].maxBitrate;
  check('Fresh loss cancels the probe immediately',
   reduced === guardedPeer.videoBudget.bps &&
   guardedPeer.videoBudget.bps < probing.maxBitrate && guardedPeer.videoBudget.probeBps === 0 &&
   tightLink.videoBudgetReason === 'loss', {cap:reduced,budget:guardedPeer.videoBudget.bps,probe:guardedPeer.videoBudget.probeBps});
  for (const peer of guarded.peers.values()) { peer.videoBudget = new FriendsMedia.VideoBudget(); await guarded.applySenderQuality(peer); }
  if (!publicSignal) {
   const viewer = clients[1], watching = viewer.peers.get(ids[0]);
   const videoRow = {kind:'screen',direction:'receive',loss:7,lossMeasured:true,bitrate:800000,intervalPackets:120};
   const incoming = {state:'connected',media:[videoRow]};
   viewer.updatePlayback(watching,incoming,true,false,1000);
   viewer.updatePlayback(watching,incoming,true,false,3000);
   check('Only received video and shared audio acquire a 200 ms target',
    watching.tx.screen.receiver.jitterBufferTarget===200 && watching.tx.sound.receiver.jitterBufferTarget===200 &&
    watching.tx.voice.receiver.jitterBufferTarget===null &&
    clients[2].peers.get(ids[0]).tx.screen.receiver.jitterBufferTarget===null);
   viewer.updatePlayback(watching,incoming,true,true,3100);
   check('Interactive control clears both playout requests immediately',
    watching.tx.screen.receiver.jitterBufferTarget===null && watching.tx.sound.receiver.jitterBufferTarget===null);

   const sample = (mbps,loss) => ({id:ids[1],protocol:'udp',rttMs:80,availableMbps:mbps,media:[
     {kind:'screen',direction:'send',width:640,height:360,bitrate:700000,remoteLossFresh:true,remoteLoss:loss},
     {kind:'sound',direction:'send',bitrate:250000}]});
   for(let i=0;i<2;i++)await guarded.adaptVideo([sample(.4,0)]);
   const cap = (p,kind)=>p.tx[kind].sender.getParameters().encodings[0].maxBitrate;
   check('Only the affected music encoding falls to 64 kbps, without touching voice',
    cap(guardedPeer,'sound')===64000 && cap(guardedPeer,'voice')===64000 && cap(guarded.peers.get(ids[2]),'sound')===256000);
   for(let i=0;i<3;i++)await guarded.adaptVideo([sample(6,0)]);
   check('Recovered shared audio returns to 256 kbps',cap(guardedPeer,'sound')===256000);

   const codecs = guardedPeer.tx.screen.sender.getParameters().codecs.map(c=>c.mimeType);
   if (['video/VP8','video/H264','video/ulpfec','video/red','video/rtx'].every(v=>codecs.includes(v))) {
    const decoding = async type => {
     const stats=await inbound.getStats();
     return [...stats.values()].some(r=>r.type==='inbound-rtp' && r.kind==='video' && r.mid==='2' &&
        stats.get(r.codecId)?.mimeType===type && r.framesDecoded>0);
    };
    guardedPeer.videoBudget=new FriendsMedia.VideoBudget();
    for(let i=0;i<3;i++)await guarded.adaptVideo([sample(6,6)]);
    await until(()=>decoding('video/VP8'),'VP8 protection');
    check('The receiver actually decodes VP8 on the impaired path only',
      guardedPeer.sendPolicy.override && !guarded.peers.get(ids[2]).sendPolicy?.override);
    for(let i=0;i<15;i++)await guarded.adaptVideo([sample(6,0)]);
    await until(()=>decoding('video/H264'),'return to H.264');
    check('Clean delivery restores H.264 over the same peer connection',inbound===watching.pc && !guardedPeer.sendPolicy.protect);
   }
   for(const peer of guarded.peers.values()){
    peer.videoBudget=new FriendsMedia.VideoBudget();
    peer.sendPolicy?.reset();
    await guarded.applySenderQuality(peer);
   }
  }
  const countDecoded = async pc => {
   const inbound = [...(await pc.getStats()).values()].filter(report => report.type === 'inbound-rtp');
   return { frames: inbound.find(report => report.kind === 'video' && report.mid === '2')?.framesDecoded || 0,
    audio: inbound.filter(report => report.kind === 'audio').map(report => report.bytesReceived) };
  };
  const otherViewer = clients[2].peers.get(ids[0]).pc;
  clients[1].requestPeerVideo(ids[0], false);
  await until(() => guardedPeer.tx.screen.sender.getParameters().encodings.every(encoding => !encoding.active), 'pause requested video');
  await until(()=>senderCaps().join()==='0,6000000,6000000','remaining viewers receive released budget');
  check('Only active viewers share the 12 Mbps cap after one pauses',true,{activeCaps:senderCaps()});
  await sleep(700);
  const [paused, otherBefore] = await Promise.all([countDecoded(inbound), countDecoded(otherViewer)]);
  await sleep(900);
  const [stillPaused, otherAfter] = await Promise.all([countDecoded(inbound), countDecoded(otherViewer)]);
  check('One viewer pauses video decoding while both audio tracks and the other viewer keep receiving',
   paused.frames > 0 && paused.frames === stillPaused.frames && paused.audio.length === 2
   && stillPaused.audio.every((count, index) => count > paused.audio[index]) && otherAfter.frames > otherBefore.frames,
   { paused, stillPaused, otherBefore, otherAfter });
  clients[1].requestPeerVideo(ids[0], true);
  await until(()=>senderCaps().join()==='4000000,4000000,4000000','budget restored on resume');
  check('Resuming rebalances all three senders without raising total ceiling',true,{activeCaps:senderCaps()});
  await until(async () => (await countDecoded(inbound)).frames > stillPaused.frames, 'resume requested video');
  check('Resuming uses the same peer connection and restarts decoded frames', clients[1].peers.get(ids[0]).pc === inbound
   && (await countDecoded(inbound)).frames > stillPaused.frames);

  const canvas = document.querySelector('canvas');
  const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
  const buffer = await blob.arrayBuffer();
  const meta = { size: buffer.byteLength, mime: blob.type, name: '合成.png', text: '图像测试', time: Date.now() };
  const images = [];
  clients.slice(1).forEach(client => client.addEventListener('imagechannel', ({detail: {channel}}) => {
   FriendsChatImages.receive(channel, (image, header) => {
    images.push({ image, header });
    URL.revokeObjectURL(image.url);
   }, () => {});
  }));
  await Promise.all(ids.slice(1).map(id => FriendsChatImages.send(guarded.openImageChannel(id), buffer, meta, 384*1024)));
  check('Three peers acknowledge the same decoded inline image and caption', images.length === 3
   && images.every(({image,header}) => image.width === 640 && image.height === 360 && header.text === meta.text));
  let invalidImageRejected = false;
  try {
   await FriendsChatImages.send(guarded.openImageChannel(ids[1]), buffer, {...meta,mime:'image/jpeg'}, 384*1024);
  } catch { invalidImageRejected = true; }
  check('A mismatched image type is rejected without a preview', invalidImageRejected && images.length === 3);
  const copies=[0,0,0,0], deliveries=[];
  const chats=clients.map((c,i)=>new FriendsRoomChat.RoomChat(c,()=>copies[i]++,{interval:250}));
  const ackReceiver=clients[2], sendOriginal=ackReceiver.sendPeerData;
  let lost=false;
  ackReceiver.sendPeerData=function(id,payload){
   if(!lost&&payload.type==='chat-ack'){lost=true;return true;}
   return sendOriginal.call(this,id,payload);
  };
  try {
   chats[0].send('receipt probe',Date.now(),s=>deliveries.push(s.delivered));
   await until(()=>deliveries.at(-1)===3,'three chat receipts');
   check('A dropped receipt recovers across three real data channels without duplicate messages',
    lost&&copies.join(',')==='0,1,1,1'&&!chats[0].pending.size);
  } finally {ackReceiver.sendPeerData=sendOriginal;}
  const messages=clients.map(()=>[]);clients.forEach((c,i)=>c.addEventListener('data',e=>{if(e.detail.data.type==='chat')messages[i].push(e.detail.data.text);}));clients.forEach((c,i)=>c.sendData({type:'chat',text:ids[i]}));await until(()=>messages.every(m=>m.length===3),'group chat');check('Every group chat reaches exactly the other three members',messages.every((m,i)=>m.sort().join('')===ids.filter((_,j)=>i!==j).sort().join('')));
  const io=window.friendsDesktop.files;for(const c of clients){const m=new FriendsFiles.Transfers(c,io,{rate:()=>1024*1024});managers.push(m);m.addEventListener('update',e=>{if(e.detail.direction==='receive'&&e.detail.status==='offered')m.accept(e.detail.id);});}
  const baseline=await Promise.all(clients.flatMap(c=>[...c.peers.values()].map(p=>p.pc.getStats())));
  const logErrors = [];
  const logs = clients.slice(0, 2).map(() => new ShareLog(window.friendsDesktop.shareLogs, error => logErrors.push(error.message)));
  const [sender, receiver] = logs;
  clients[1].addEventListener('data', ({ detail }) => {
   if (detail.id === ids[0] && detail.data.type === 'state') receiver.remoteState(detail.id, detail.data);
  });
  const capture = { surface: 'window', width: 640, height: 360, configuredFps: 30, sound: true };
  const firstShare = sender.startLocal(capture, FriendsMedia.defaults);
  clients[0].sendData({ type: 'state', screen: true, shareId: firstShare });
  await until(() => receiver.active.get(ids[0])?.shareId === firstShare, 'receive share start');
  await Promise.all(clients.slice(0, 2).map(c => c.stats()));
  const fixture=await io.fixture(2*1024*1024+13),outB=managers[0].send(ids[1],[await io.fixtureSource(fixture.file)])[0],outC=managers[0].send(ids[2],[await io.fixtureSource(fixture.file)])[0];await until(()=>outB.terminal&&outC.terminal,'two targeted files',45000);
  check('Two simultaneous targeted files complete with SHA256; unrelated member receives nothing',outB.status==='complete'&&outC.status==='complete'&&outB.digest===fixture.sha256&&outC.digest===fixture.sha256&&managers[3].items.size===0);
  await sleep(1000);const after=await Promise.all(clients.flatMap(c=>[...c.peers.values()].map(p=>p.pc.getStats())));const mediaCounts=after.map((stats,i)=>[...stats.values()].filter(r=>r.type==='inbound-rtp'&&(r.bytesReceived||0)>(baseline[i].get(r.id)?.bytesReceived||0)).length);
  check('All 12 receiving directions keep microphone, system sound and video flowing during transfers',mediaCounts.every(n=>n===3),{mediaCounts});
  const context = { capture, quality: FriendsMedia.defaults, roomMembers: 4, activeShares: 4, fileTransfers: 0, signal: 'connected' };
  await Promise.all(logs.map(async (log, index) => log.sample(await clients[index].stats(), context)));
  const marked = await receiver.event('mark');
  const secondShare = sender.startLocal(capture, FriendsMedia.defaults);
  clients[0].sendData({ type: 'state', screen: true, shareId: secondShare });
  await until(() => receiver.active.get(ids[0])?.shareId === secondShare, 'receive source change');
  await Promise.all(logs.map(async (log, index) => log.sample(await clients[index].stats(), context)));
  clients[0].sendData({ type: 'state', screen: false });
  await until(() => !receiver.active.size, 'receive share end');
  sender.end(null, 'stopped');
  check('Native share-log IPC records both sides of a share, a stall mark, and a source change', marked && logErrors.length === 0, { firstShare, secondShare });
  const granted=new Map(),inputs=[];let hostEvents;const palette=['#ffac42','#bf8bff','#6cdd8b'];
  const hostNative={onEvent(fn){hostEvents=fn;},async grant(peer,name){const grant={token:crypto.randomUUID(),actor:peer,color:palette[granted.size],name};granted.set(peer,grant);return grant;},async input(token,seq,input){const entry=[...granted.entries()].find(([,g])=>g.token===token);if(!entry)return false;if(input.type!=='ping')inputs.push({peer:entry[0],seq,input});return true;},async stop(peer){if(peer)granted.delete(peer);else granted.clear();}};
  clients.forEach((c,i)=>remotes.push(new FriendsRemote.Remote(c,i===0?hostNative:{onEvent(){},stop:async()=>{}})));
  remotes[1].request(ids[0]);remotes[2].request(ids[0]);await until(()=>remotes[0].requests.size===2,'two pending requests');check('Two independent requests inject no input before owner approval',inputs.length===0&&granted.size===0);await remotes[0].allow(ids[1]);await until(()=>remotes[1].control,'first grant');check('First approval does not approve the second participant',!remotes[2].control&&remotes[0].requests.size===1);await remotes[0].allow(ids[2]);await until(()=>remotes[2].control,'second grant');
  remotes[1].sendInput({type:'move',x:.2,y:.3});remotes[2].sendInput({type:'move',x:.7,y:.6});await until(()=>inputs.length===2,'authorized inputs');clients[3].sendControl(ids[0],{v:2,action:'input',id:remotes[0].hosts.get(ids[1]).id,seq:1,input:{type:'key',vk:65,action:'down'}});await sleep(150);check('Only the two separately approved members can send input',inputs.length===2&&granted.size===2);
  let watcher;remotes[3].addEventListener('cursors',e=>watcher=e.detail);hostEvents({type:'cursor',x:.5,y:.5,participants:[...granted].map(([id,g],i)=>({id,name:g.name,color:g.color,x:.2+i*.3,y:.3})),ownerPeer:ids[1]});await until(()=>watcher?.cursors.length===3,'watcher cursor snapshot');check('Unapproved viewer sees distinct named cursors without receiving permission tokens',new Set(watcher.cursors.map(c=>c.color)).size===3&&!JSON.stringify(watcher).includes(granted.get(ids[1]).token));
  await remotes[0].stopHost(ids[1]);await until(()=>!remotes[1].control,'individual revoke');check('Revoking one member preserves the other controller',!!remotes[2].control&&remotes[0].hosts.size===1&&granted.has(ids[2]));
  for(let i=0;i<3;i++)clients[i].removePeer(ids[3]);clients[3].resetPeers();await until(()=>clients.slice(0,3).every(c=>c.peers.size===2),'fourth leaves');clients[0].sendData({type:'chat',text:'after leave'});await until(()=>messages[1].includes('after leave')&&messages[2].includes('after leave'),'chat after leave');remotes[2].sendInput({type:'move',x:.4,y:.4});await until(()=>inputs.length===3,'controller after unrelated leave');
  await sleep(200);check('Three remaining members retain media, chat and collaboration after fourth leaves',clients.slice(0,3).every(c=>[...c.peers.values()].every(p=>p.pc.connectionState==='connected'))&&!!remotes[2].control);
  let remainingCursors;
  remotes[1].addEventListener('cursors',e=>remainingCursors=e.detail.cursors);
  hostEvents({type:'cursor',x:.5,y:.5,participants:[{id:ids[2],name:'同学丙',color:'#bf8bff',x:.4,y:.4}]});
  await until(()=>remainingCursors?.length===2,'final controller overlay');
  await remotes[2].stopControl();
  await until(()=>!granted.size&&remainingCursors?.length===0,'final controller stop cleanup');
  check('Controller initiated stop clears the host grant and all viewer overlays',!remotes[0].hosts.size&&!remotes[2].control);
  if (!publicSignal) {
   const host = clients[0], friend = clients[1];
   const oldId = ids[1];
   const original = host.peers.get(oldId);
   const unaffected = host.peers.get(ids[2]);
   const viewerPeer = friend.peers.get(ids[0]);
   const iceUser = pc => pc.localDescription.sdp.match(/^a=ice-ufrag:(.+)$/m)[1];
   const beforeRestart = iceUser(viewerPeer.pc);
   friend.sendPeerData(ids[0], {type:'screen-feedback',fps:29.5,height:360,loss:8,freezeMs:650});
   await until(() => original.delivered?.fps === 29.5, 'viewer feedback over the data channel');
   check('Viewer freeze and loss feedback arrives on the existing data channel',
    original.delivered.loss===8 && original.delivered.freezeMs===650);
   const badScreen = { rttMs:62, media:[{kind:'screen',direction:'receive',bitrate:24000,lossMeasured:true,loss:12.5,fps:6,freezeMs:700}] };
   const start = Date.now() - 32000;
   for (let i = 0; i < 16; i++) await friend.checkScreenRoute(viewerPeer, badScreen, start+i*2000);
   await until(() => iceUser(viewerPeer.pc) !== beforeRestart && viewerPeer.pc.signalingState === 'stable'
     && viewerPeer.pc.connectionState === 'connected', 'quality-driven ICE restart');
   for (let i=1;i<=10;i++) await friend.checkScreenRoute(viewerPeer, {rttMs:32,media:[{
     kind:'screen',direction:'receive',bitrate:1000000,fps:30,lossMeasured:true,loss:0,freezeMs:0,
   }]}, start+30000+i*2000);
   check('Recovery comparison uses delivered frames and freeze time', viewerPeer.routeResult?.status==='improved'
     && viewerPeer.routeResult.before.fps===6 && viewerPeer.routeResult.after.fps===30);
   const pre = await viewerPeer.pc.getStats();
   await until(async () => [...(await viewerPeer.pc.getStats()).values()].filter(r =>
     r.type === 'inbound-rtp' && r.bytesReceived > (pre.get(r.id)?.bytesReceived ?? r.bytesReceived)).length === 3,
     'media after renegotiation');
   check('A viewer with low RTT but sustained packet loss renews ICE on the same live connection with all three media tracks',
     friend.peers.get(ids[0]) === viewerPeer && host.peers.get(ids[2]) === unaffected && original.channel.readyState === 'open');
   const before = await original.pc.getStats();
   host.socket.connected = false;
   host.signal('disconnected', { cause: 'transport close' });
   host.retirePeer(oldId);
   await sleep(700);
   const during = await original.pc.getStats();
   const continuing = [...during.values()].filter(r => r.type === 'inbound-rtp'
     && r.bytesReceived > (before.get(r.id)?.bytesReceived ?? r.bytesReceived)).length;
   check('Losing signaling keeps live video and both audio streams running on the original connection',
     host.peers.get(oldId) === original && original.retiring && continuing === 3, { continuing });

   host.socket.connected = true;
   host.signal('joining');
   ids[1] = 'b-reconnected';
   friend.socket.id = ids[1];
   friend.removePeer(ids[0]);
   // The old client has no identity in signaling; the WebRTC hello resolves the overlap.
   const peers = Object.fromEntries(ids.slice(0, 3).map((id, i) => [id, {peer_name:names[i]}]));
   await friend.addPeer({ peer_id: ids[0], peers, should_create_offer: false });
   await host.addPeer({ peer_id: ids[1], peers, should_create_offer: true });
   host.signal('connected');
   const replacement = host.peers.get(ids[1]);
   await until(() => replacement?.pc.connectionState === 'connected' && replacement.channel?.readyState === 'open'
     && !host.peers.has(oldId), 'replacement after signaling reconnect and legacy hello');
   await until(async () => [...(await replacement.pc.getStats()).values()].filter(r => r.type === 'inbound-rtp' && r.bytesReceived > 0).length === 3, 'all media restored');
   check('Rejoining with a different signaling ID restores all tracks and leaves the other member connected',
     !host.peers.has(oldId) && replacement.identity === friend.uuid && host.peers.get(ids[2]) === unaffected
       && unaffected.pc.connectionState === 'connected');
  }
  check('No media or signaling errors',errors.length===0,{errors});report.passed=true;
 }catch(error){report.passed=false;report.error=error.stack;}
 finally{for(const r of remotes)await r.close();for(const m of managers)await m.close();for(const c of clients){if(publicSignal)c.leave();else c.resetPeers();}tracks.forEach(t=>t.stop());timers.forEach(clearInterval);await ctx?.close();report.finished=new Date().toISOString();$('results').textContent=JSON.stringify(report,null,2);$('progress').textContent=report.passed?'全部通过':'测试失败';await window.friendsDesktop.saveTest(report);}
}
run();
