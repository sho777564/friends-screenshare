'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const {normalize,maxBytes}=require('../public/profile.js');

function profileBackup({ipcMain,guarded,dialog,safeStorage,app,window}){
    const target=path.join(app.getPath('userData'),'before-update-profile.bin');
    let queue=Promise.resolve();

    async function readFile(file,max){
        const input=await fs.open(file,'r');
        try {
            const stat=await input.stat();
            if(!stat.isFile()||stat.size>max) throw new Error('备份文件大小无效。');
            const {buffer,bytesRead}=await input.read(Buffer.alloc(max+1));
            if(bytesRead>max) throw new Error('备份文件过大。');
            return buffer.subarray(0,bytesRead);
        } finally {await input.close();}
    }

    ipcMain.handle('profile:before-update',guarded((_event,profile)=>{
        const payload=JSON.stringify(normalize(profile,true));
        if(Buffer.byteLength(payload)>maxBytes) throw new Error('备份文件过大。');
        const operation=queue.then(async()=>{
            if(!await safeStorage.isAsyncEncryptionAvailable()) throw new Error('系统加密不可用，无法保存升级前备份。');
            const encrypted=await safeStorage.encryptStringAsync(payload);
            const temporary=target+'.'+randomUUID()+'.tmp';
            try{
                await fs.writeFile(temporary,encrypted,{flag:'wx',mode:0o600});
                await fs.rename(temporary,target);
            } finally {await fs.rm(temporary,{force:true});}
        });
        queue=operation.catch(()=>{});
        return operation;
    }));
    ipcMain.handle('profile:restore',guarded(async()=>{
        await queue;
        const data=await readFile(target,maxBytes+4096).catch(error=>{
            if(error.code==='ENOENT')throw new Error('这台电脑上还没有升级前备份。');
            throw error;
        });
        const {result}=await safeStorage.decryptStringAsync(data);
        if(typeof result!=='string') throw new Error('暂时无法解密本机备份。');
        return normalize(JSON.parse(result),true);
    }));
    ipcMain.handle('profile:export',guarded(async(_event,profile)=>{
        const payload=JSON.stringify(normalize(profile),null,2)+'\n';
        if(Buffer.byteLength(payload)>maxBytes) throw new Error('备份文件过大。');
        const result=await dialog.showSaveDialog(window(),{
            title:'导出好友与音量配置',
            defaultPath:path.join(app.getPath('downloads'),'同屏好友与音量.json'),
            filters:[{name:'同屏配置',extensions:['json']}],
        });
        if(result.canceled||!result.filePath)return false;
        await fs.writeFile(result.filePath,payload,'utf8');
        return true;
    }));
    ipcMain.handle('profile:import',guarded(async()=>{
        const result=await dialog.showOpenDialog(window(),{
            title:'导入好友与音量配置',properties:['openFile'],filters:[{name:'同屏配置',extensions:['json']}],
        });
        if(result.canceled||!result.filePaths[0])return null;
        const data=await readFile(result.filePaths[0],maxBytes);
        return normalize(JSON.parse(data.toString('utf8')));
    }));
}
module.exports=profileBackup;
