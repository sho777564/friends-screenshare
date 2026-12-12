'use strict';
(function(root,factory){
    if(typeof module==='object'&&module.exports) module.exports=factory(require('./phone.js'),require('./peer-audio.js'));
    else root.FriendsProfile=factory(root.FriendsPhone,root.FriendsPeerAudio);
})(typeof window==='object'?window:globalThis,function(phone,audio){
    const maxBytes=128*1024;
    const format='friends-profile';
    const read=(storage,key,fallback)=>{
        try {return JSON.parse(storage.getItem(key) ?? 'null') ?? fallback;}
        catch {return fallback;}
    };
    const limit=(value,max)=>Number.isFinite(value)?Math.min(max,Math.max(0,value)):undefined;
    const object=value=>value!==null && typeof value==='object' && !Array.isArray(value);

    function normalize(source,local=false){
        if(!source || source.format!==format || source.version!==1 || !Array.isArray(source.contacts) ||
            source.contacts.length>16 || !object(source.peerAudio) || Object.keys(source.peerAudio).length>512 ||
            !object(source.volume)) throw new Error('同屏备份格式不正确。');
        const contacts=new Map();
        for(const entry of source.contacts){
            const contact=phone.readContact(phone.contactCode(entry));
            if(typeof entry.originalName==='string'){
                contact.originalName=phone.readContact(phone.contactCode({...contact,name:entry.originalName})).name;
            }
            if(contacts.has(contact.id)) throw new Error('备份包含重复的联系人。');
            contacts.set(contact.id,contact);
        }
        const peerAudio={};
        for(const [id,value] of Object.entries(source.peerAudio)){
            if(!audio.validIdentity(id)||!object(value)) throw new Error('备份中的好友音量无效。');
            peerAudio[id]={voice:audio.clean(value.voice,'voice'),sound:audio.clean(value.sound,'sound')};
        }
        const volume={master:limit(source.volume.master,200),micGain:limit(source.volume.micGain,400)};
        const snapshot={format,version:1,contacts:[...contacts.values()],peerAudio,volume};
        if(local && source.identity){
            const {id,privateKey}=source.identity;
            const identity=phone.readContact(phone.contactCode({...source.identity,privateKey:undefined}));
            if(!audio.validIdentity(id)||privateKey?.kty!=='EC'||privateKey.crv!=='P-256'||
                privateKey.x!==identity.key.x||privateKey.y!==identity.key.y||
                !/^[A-Za-z0-9_-]{43}$/.test(privateKey.d||'')){
                throw new Error('升级前备份中的本机身份无效。');
            }
            snapshot.identity={...identity,privateKey:{kty:'EC',crv:'P-256',x:privateKey.x,y:privateKey.y,d:privateKey.d}};
        }
        return snapshot;
    }

    function capture(storage,local=false){
        const {master,micGain}=read(storage,'friendsV2Settings',{});
        const identity=read(storage,'friendsPhoneIdentity',null);
        return normalize({format,version:1,contacts:read(storage,'friendsPhoneContacts',[]),
            peerAudio:read(storage,'friendsPeerAudio',{}), volume:{master,micGain},
            identity:local && identity?.id===storage.getItem('friendsClientIdentity')?identity:null},local);
    }

    function restore(storage,source,local=false){
        const backup=normalize(source,local);
        const existing=local ? null : capture(storage);
        const id=backup.identity?.id||storage.getItem('friendsClientIdentity');
        const contacts=new Map((local?[]:existing.contacts).map(entry=>[entry.id,entry]));
        for(const entry of backup.contacts) if(entry.id!==id&&!contacts.has(entry.id)) contacts.set(entry.id,entry);
        if(contacts.size>16) throw new Error('恢复后将超过 16 位联系人，请先移除不需要的联系人。');
        const settings=read(storage,'friendsV2Settings',{});
        const changes=new Map([
            ['friendsPhoneContacts',JSON.stringify([...contacts.values()])],
            ['friendsPeerAudio',JSON.stringify(local?backup.peerAudio:{...backup.peerAudio,...existing.peerAudio})],
            ['friendsV2Settings',JSON.stringify({...settings,...Object.fromEntries(Object.entries(backup.volume).filter(([,value])=>value!==undefined))})],
        ]);
        if(backup.identity){
            changes.set('friendsClientIdentity',backup.identity.id);
            changes.set('friendsPhoneIdentity',JSON.stringify(backup.identity));
        }
        const originals=new Map([...changes.keys()].map(key=>[key,storage.getItem(key)]));
        const written=[];
        try {
            for(const [key,value] of changes){storage.setItem(key,value);written.push(key);}
        } catch(error) {
            for(const key of written.reverse()){
                const previous=originals.get(key);
                if(previous==null) storage.removeItem(key);
                else storage.setItem(key,previous);
            }
            throw error;
        }
        return contacts.size;
    }

    return {maxBytes,normalize,capture,restore};
});
