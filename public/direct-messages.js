'use strict';
(function(root,factory){
    if(typeof module==='object'&&module.exports)module.exports=factory();
    else root.FriendsDirect=factory();
})(typeof window==='object'?window:globalThis,function(){
    const idPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    const base64Pattern=/^[A-Za-z0-9_-]+$/;
    const limit=1000;
    const messageLimit=60;
    const conversationLimit=24;
    const encode=data=>btoa(String.fromCharCode(...new Uint8Array(data))).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
    const decode=text=>Uint8Array.from(atob(text.replaceAll('-','+').replaceAll('_','/')),value=>value.charCodeAt(0));
    const utf8=new TextEncoder();
    const context=(from,to,id)=>utf8.encode(JSON.stringify(['friends-direct-v1',from,to,id]));
    const curve={name:'ECDH',namedCurve:'P-256'};
    const kdf={name:'HKDF',hash:'SHA-256',salt:new Uint8Array(32),info:utf8.encode('Friends direct message encryption v1')};
    const validKey=key=>typeof key==='string'&&key.length===87&&base64Pattern.test(key);
    const validText=text=>typeof text==='string'&&text.trim().length>0&&text.length<=limit;
    const validRow=row=>idPattern.test(row?.id)&&validText(row.text)&&
        Number.isSafeInteger(row.at)&&row.at>0&&row.at<8640000000000000;

    class Messages extends EventTarget{
        constructor(phone,storage,{timeout=6000}={}){
            super();
            this.phone=phone;
            this.storage=storage;
            this.storageKey='friendsDirectMessages-'+phone.self.id;
            this.timeout=timeout;
            this.history=new Map();
            this.keys=new Map();
            this.sends=new Map();
            this.readHistory();
            phone.addEventListener('direct',({detail})=>void this.receive(detail).catch(()=>{}));
        }
        readHistory(){
            try{
                const stored=JSON.parse(this.storage.getItem(this.storageKey)||'{}');
                for(const [id,rows] of Object.entries(stored).slice(0,conversationLimit)){
                    if(!idPattern.test(id)||!Array.isArray(rows))continue;
                    this.history.set(id,rows.filter(validRow).slice(-messageLimit).map(row=>({
                        id:row.id,text:row.text,at:row.at,own:row.own===true,
                        status:row.own?(row.status==='sent'?'sent':'failed'):'received',unread:!row.own&&row.unread===true,
                    })));
                }
            }catch{}
        }
        rows(id){return this.history.get(id)||[];}
        unread(id){return this.rows(id).filter(row=>row.unread).length;}
        save(id,rows,received=false){
            const history=new Map(this.history);
            history.delete(id);
            history.set(id,rows.slice(-messageLimit));
            if(history.size>conversationLimit)history.delete(history.keys().next().value);
            this.storage.setItem(this.storageKey,JSON.stringify(Object.fromEntries(history)));
            this.history=history;
            this.dispatchEvent(new CustomEvent('change',{detail:{id,received}}));
        }
        markRead(id){
            const rows=this.rows(id);
            if(rows.some(row=>row.unread))this.save(id,rows.map(row=>({...row,unread:false})));
        }
        async keyPair(){
            this.identityKey??=crypto.subtle.generateKey(curve,false,['deriveBits']).then(async pair=>({
                privateKey:pair.privateKey,publicKey:encode(await crypto.subtle.exportKey('raw',pair.publicKey)),
            }));
            return this.identityKey;
        }
        async cipher(remote){
            if(!validKey(remote))throw new Error('私信密钥无效。');
            const local=await this.keyPair();
            const peerKey=await crypto.subtle.importKey('raw',decode(remote),curve,false,[]);
            const secret=await crypto.subtle.deriveBits({name:'ECDH',public:peerKey},local.privateKey,256);
            const material=await crypto.subtle.importKey('raw',secret,'HKDF',false,['deriveKey']);
            return crypto.subtle.deriveKey(kdf,material,{name:'AES-GCM',length:256},false,['encrypt','decrypt']);
        }
        async exchange(id){
            const request=crypto.randomUUID();
            const reply=new Promise(resolve=>{
                const timer=setTimeout(()=>resolve(null),this.timeout);
                this.keys.set(request,{id,resolve:key=>{clearTimeout(timer);resolve(key);}});
            });
            try{
                if(!await this.phone.sendDirect(id,'dm-key-request',request))throw new Error('对方暂不在线。');
                const key=await reply;
                if(!key)throw new Error('对方没有响应，请确认双方已更新、互加好友并在线。');
                return key;
            }finally{
                this.keys.get(request)?.resolve(null);
                this.keys.delete(request);
            }
        }
        async send(id,text,existingId){
            text=text.trim();
            if(!validText(text))throw new Error('请输入 1–1000 字的私信。');
            if(!this.phone.contacts.has(id)||!this.phone.online(id))throw new Error('对方暂不在线。');
            const messageId=existingId||crypto.randomUUID();
            if(this.sends.has(messageId))return;
            const rows=this.rows(id);
            const existing=existingId&&rows.find(row=>row.id===existingId&&row.own&&row.status==='failed');
            if(existingId&&!existing)return;
            if(existing)this.save(id,rows.map(row=>row===existing?{...row,status:'sending'}:row));
            else this.save(id,[...rows,{id:messageId,text,at:Date.now(),own:true,status:'sending',unread:false}]);
            const response=Promise.withResolvers();
            this.sends.set(messageId,{id,finish:response.resolve});
            let timer;
            try{
                const remote=await this.exchange(id);
                const local=await this.keyPair();
                const key=await this.cipher(remote);
                const iv=crypto.getRandomValues(new Uint8Array(12));
                const cipher=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:context(this.phone.self.id,id,messageId)},key,utf8.encode(text));
                if(!await this.phone.sendDirect(id,'dm',messageId,{key:local.publicKey,iv:encode(iv),cipher:encode(cipher)}))throw new Error('连接已断开。');
                timer=setTimeout(()=>response.resolve(false),this.timeout);
                if(!await response.promise)throw new Error('对方未确认收到，可重试。');
                this.setStatus(id,messageId,'sent');
            }catch(error){
                this.setStatus(id,messageId,'failed');
                throw error;
            }finally{
                clearTimeout(timer);
                this.sends.delete(messageId);
            }
        }
        setStatus(id,messageId,status){
            this.save(id,this.rows(id).map(row=>row.id===messageId&&row.own?{...row,status}:row));
        }
        async receive({id,body}){
            if(!this.phone.contacts.has(id))return;
            const {kind,id:messageId,content}=body;
            if(kind==='dm-key-request'){
                await this.phone.sendDirect(id,'dm-key',messageId,(await this.keyPair()).publicKey);
                return;
            }
            if(kind==='dm-key'){
                const pending=this.keys.get(messageId);
                if(pending?.id===id&&validKey(content))pending.resolve(content);
                return;
            }
            if(kind==='dm-ack'){
                const pending=this.sends.get(messageId);
                if(pending?.id===id)pending.finish(true);
                return;
            }
            if(kind!=='dm'||!validKey(content?.key)||typeof content.iv!=='string'||content.iv.length!==16||
                !base64Pattern.test(content.iv)||typeof content.cipher!=='string'||content.cipher.length>4200||
                !base64Pattern.test(content.cipher))return;
            const key=await this.cipher(content.key);
            const plaintext=await crypto.subtle.decrypt({name:'AES-GCM',iv:decode(content.iv),
                additionalData:context(id,this.phone.self.id,messageId)},key,decode(content.cipher));
            const text=new TextDecoder('utf-8',{fatal:true}).decode(plaintext);
            if(!validText(text)||!this.phone.contacts.has(id))return;
            const rows=this.rows(id);
            if(!rows.some(row=>row.id===messageId&&!row.own)){
                this.save(id,[...rows,{id:messageId,text,at:Date.now(),own:false,status:'received',unread:true}],true);
            }
            await this.phone.sendDirect(id,'dm-ack',messageId);
        }
    }

    return {Messages,limit};
});
