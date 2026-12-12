'use strict';
// Receipts are local to a single visit. A new join, even by the same friend,
// must never receive a backlog from the previous visit.
(function(root) {
    const valid=id=>typeof id==='string' && /^[0-9a-f-]{36}$/i.test(id);
    const key=p=>p?.chatSession && p.identity ? p.identity+'/'+p.chatSession : null;
    const lifetime=60000;
    class RoomChat {
        constructor(call, receive, {now=Date.now, interval=1500}={}) {
            this.call=call;
            this.receive=receive;
            this.now=now;
            this.interval=interval;
            this.pending=new Map();
            this.seen=new Map();
            call.addEventListener('data', e=>this.data(e.detail));
            call.addEventListener('compatibility', ()=>this.flush());
            call.addEventListener('left', ()=>this.clear());
        }
        clear() {
            clearTimeout(this.timer);
            this.timer=null;
            this.pending.clear();
            this.seen.clear();
        }
        send(text,time,update) {
            const peers=[...this.call.peers.values()].filter(p=>!p.retiring);
            if(!peers.length || !text.trim() || text.length>2000 || this.pending.size>=64)return false;
            const id=crypto.randomUUID();
            const payload={type:'chat',text,time,id};
            const row={payload,update,targets:[],until:this.now()+lifetime};
            let sent=false;
            for(const peer of peers) {
                const token=key(peer);
                const written=this.call.sendPeerData(peer.id,payload);
                sent ||= written;
                row.targets.push({token,state:token?'waiting':written?'legacy':'failed',
                    last:peer.id,tries:written?1:0,next:this.now()+this.interval});
            }
            if(!sent)return false;
            this.pending.set(id,row);
            this.report(row);
            this.schedule();
            return true;
        }
        report(row) {
            const count=state=>row.targets.filter(t=>t.state===state).length;
            const waiting=count('waiting');
            if(!waiting)this.pending.delete(row.payload.id);
            row.update({total:row.targets.length,delivered:count('received'),legacy:count('legacy'),waiting});
        }
        schedule() {
            if(!this.pending.size) {
                clearTimeout(this.timer);
                this.timer=null;
            } else if(!this.timer) {
                this.timer=setTimeout(()=>{this.timer=null;this.flush();},this.interval);
                this.timer.unref?.();
            }
        }
        flush() {
            const now=this.now();
            const peers=[...this.call.peers.values()].filter(p=>!p.retiring);
            for(const row of this.pending.values()) {
                for(const t of row.targets) {
                    if(t.state!=='waiting')continue;
                    if(now>=row.until){t.state='failed';continue;}
                    const peer=peers.find(p=>key(p)===t.token);
                    if(!peer || (peer.id===t.last && (t.tries>=5 || now<t.next)))continue;
                    if(this.call.sendPeerData(peer.id,row.payload)) {
                        t.last=peer.id;
                        t.tries++;
                        t.next=now+this.interval*2**Math.min(t.tries-1,4);
                    }
                }
                if(now>=row.until)this.report(row);
            }
            this.schedule();
        }
        data({id,name,data}) {
            const peer=this.call.peers.get(id);
            if(!peer)return;
            const token=key(peer);
            if(data.type==='chat-ack' && token && valid(data.id)) {
                const row=this.pending.get(data.id);
                const t=row?.targets.find(t=>t.token===token && t.state==='waiting');
                if(t){t.state='received';this.report(row);this.schedule();}
                return;
            }
            if(data.type!=='chat' || typeof data.text!=='string' || !data.text.trim())return;
            const tracked=token && valid(data.id);
            const stamp=tracked && token+'/'+data.id;
            if(!tracked || !this.seen.has(stamp)) {
                this.receive(id,name,data.text.slice(0,2000),Number.isFinite(data.time)?data.time:this.now());
                if(tracked) {
                    this.seen.set(stamp,true);
                    if(this.seen.size>2048)this.seen.delete(this.seen.keys().next().value);
                }
            }
            // A lost receipt must not make the receiver display a duplicate.
            if(tracked)this.call.sendPeerData(id,{type:'chat-ack',id:data.id});
        }
    }
    if(typeof module==='object'&&module.exports)module.exports={RoomChat};
    else root.FriendsRoomChat={RoomChat};
})(globalThis);
