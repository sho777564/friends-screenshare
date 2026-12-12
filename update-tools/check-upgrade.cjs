'use strict';
// Offline Windows integration test. No keys, package downloads or running client.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {execFileSync}=require('node:child_process');
const {createHash}=require('node:crypto');
const assert=require('node:assert/strict');
const root=path.resolve(__dirname,'..');
const version=require('../package.json').version;
const paths=['package.json','public/index.html','public/app.js','public/peer-audio.js'];
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'Friends isolated upgrade '));
const stage=path.join(temp,'patch');
const write=(file,data)=>{
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,data);
};
const old=name=>execFileSync('git',['show','v2.7.8:'+name],{cwd:root,windowsHide:true});
const payload=file=>fs.readFileSync(path.join(root,file));
const files=[];
try{
    for(const file of paths){
        const data=payload(file);
        write(path.join(stage,'payload',file),data);
        files.push({path:file,sha256:createHash('sha256').update(data).digest('hex')});
    }
    const probe='blocked/test.txt';
    write(path.join(stage,'payload',probe),'probe');
    files.push({path:probe,sha256:createHash('sha256').update('probe').digest('hex')});
    write(path.join(stage,'update-manifest.json'),JSON.stringify({version,files}));
    write(path.join(stage,'Update-Friends.ps1'),payload('update-tools/Update-Friends.ps1'));
    for(const fail of [false,true]){
        const dir=path.join(temp,fail?'rollback':'upgrade');
        write(path.join(dir,'runtime','electron.exe'),'not executable');
        for(const name of paths)write(path.join(dir,name),old(name));
        write(path.join(dir,'.run','local-state.txt'),'keep');
        if(fail)write(path.join(dir,'blocked'),'simulate a write conflict after copying');
        execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-File',path.join(root,'desktop','apply-update.ps1'),
            '-ParentId','2147483647','-Target',dir,'-Package',stage,'-NoLaunch'],{timeout:30000,windowsHide:true});
        const status=JSON.parse(fs.readFileSync(path.join(dir,'.run','updates','last-install.json'),'utf8').replace(/^\uFEFF/,''));
        assert.equal(status.ok,!fail,status.message);
        assert.equal(status.version,version);
        for(const name of paths)assert.deepEqual(fs.readFileSync(path.join(dir,name)),fail?old(name):payload(name),name);
        assert.equal(fs.readFileSync(path.join(dir,'.run','local-state.txt'),'utf8'),'keep');
        assert.equal(fs.readdirSync(path.join(dir,'.rollback')).length,1);
        console.log(fail?'Forced partial copy failure restored all four old files':'2.7.8 sample files upgraded to '+version);
    }
}finally{
    if(path.dirname(temp)===path.resolve(os.tmpdir()) && path.basename(temp).startsWith('Friends isolated upgrade '))
        fs.rmSync(temp,{recursive:true,force:true});
}
