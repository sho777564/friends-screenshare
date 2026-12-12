'use strict';
(function(root){
    const key='friendsV2Settings';
    const backup='friendsPreferencesBeforeMigration';
    const corrupt='friendsPreferencesRecovery';
    const flags=['friendsVoiceNoiseProfile','friends25VideoPreset','friendsV21VideoProfile'];
    function load(storage,defaults) {
        const raw=storage.getItem(key);
        let saved={};
        if(raw!==null){
            try {
                saved=JSON.parse(raw);
                if(!saved||typeof saved!=='object'||Array.isArray(saved))throw Error();
            } catch {
                // Keep malformed settings intact until a manual edit has a recovery copy.
                return {settings:{...defaults},damaged:true};
            }
        }
        const settings={...defaults,...saved};
        const pending=flags.filter(name=>!storage.getItem(name));
        let changedVideoPreset=false;
        if(!pending.length)return {settings};
        if(pending.includes(flags[0]) && settings.noiseMode==='rnnoise')settings.noiseMode='auto';
        if(pending.includes(flags[1]) && typeof settings.quality==='string'&&settings.quality.startsWith('2560,1440')){
            settings.quality='1920,1080,60,12';
            changedVideoPreset=true;
        }
        if(pending.includes(flags[2]) && settings.mode==='motion')settings.mode='balanced';
        const originals=[...pending,key].map(name=>[name,storage.getItem(name)]);
        try {
            if(raw!==null)storage.setItem(backup,JSON.stringify({settings:saved,pending}));
            const value=JSON.stringify(settings);
            storage.setItem(key,value);
            if(storage.getItem(key)!==value)throw Error('preferences');
            for(const name of pending)storage.setItem(name,'1');
            return {settings,changedVideoPreset};
        } catch {
            for(const [name,old] of originals){
                try {
                    if(storage.getItem(name)!==old)old===null?storage.removeItem(name):storage.setItem(name,old);
                } catch {}
            }
            return {settings:{...defaults,...saved},deferred:true};
        }
    }
    function save(storage,state){
        if(state.damaged){
            const raw=storage.getItem(key);
            if(raw!==null)storage.setItem(corrupt,raw);
            state.damaged=false;
        }
        storage.setItem(key,JSON.stringify(state.settings));
    }
    if(typeof module==='object'&&module.exports)module.exports={load,save};
    else root.FriendsPreferences={load,save};
})(globalThis);
