'use strict';
// Read-only checks. Pass the root of an unpacked full distribution to verify its manifest.
const fs=require('node:fs'), path=require('node:path'), vm=require('node:vm');
const assert=require('node:assert/strict'), {createHash}=require('node:crypto');
const root=path.resolve(process.argv[2]||path.join(__dirname,'..'));
const read=p=>fs.readFileSync(path.join(root,p),'utf8').replace(/^\uFEFF/,'');
const json=p=>JSON.parse(read(p));
const pkg=json('package.json');
assert.match(pkg.version,/^\d+\.\d+\.\d+$/);
assert.equal(json('SOURCES.json').application,'Friends Screen Share '+pkg.version,'sources version');
assert.equal(json('public/release-notes.json').version,pkg.version,'release notes version');
assert.equal(read('README-先看这里.md').split(/\r?\n/)[0],'# 同屏 '+pkg.version,'quick start version');
const required=new Set([pkg.main,'package.json','server.cjs','README-先看这里.md','public/release-notes.json',
    'public/index.html','public/rnnoise.wasm','desktop/update-public-key.pem','native/CoopInputHost.exe',
    'native/voice-denoise/dpdfnet2-48k.onnx','desktop/stage-update.ps1','desktop/apply-update.ps1','desktop/launch-update.ps1']);
const scripts=new Map();
for(const folder of ['public','desktop','tests','update-tools']){
    if(!fs.existsSync(path.join(root,folder)))continue;
    for(const file of fs.readdirSync(path.join(root,folder))){
        const relative=folder+'/'+file;
        if(/\.(?:c?js)$/.test(file)){
            new vm.Script(read(relative),{filename:relative});
            if(folder==='desktop')required.add(relative);
        }
        if(!file.endsWith('.html'))continue;
        const html=read(relative);
        const list=[...html.matchAll(/<(?:script|link)\s+[^>]*?(?:src|href)="([\w.-]+)"/gi)].map(m=>m[1]);
        for(const ref of list){
            assert.ok(fs.existsSync(path.join(root,folder,ref)),relative+' missing '+ref);
            if(file==='index.html')required.add(folder+'/'+ref);
        }
        scripts.set(file,list);
    }
}
new vm.Script(read('server.cjs'),{filename:'server.cjs'});
assert.deepEqual(scripts.get('ui-test.html').filter(name=>name!=='ui-test.js'),scripts.get('index.html'),'production and test bundles differ');
for(const name of ['preferences.js','room-chat.js','stage-ui.js','stage.css'])assert.ok(required.has('public/'+name),name);
for(const file of required)assert.ok(fs.statSync(path.join(root,file)).size>0,file);
if(process.argv[2]){
    const manifest=json('build-manifest.json');
    assert.equal(manifest.version,pkg.version,'full build manifest version');
    required.add('runtime/electron.exe');
    for(const item of manifest.files){
        const name=item.path.replaceAll('\\','/');
        const file=path.resolve(root,name);
        assert.ok(file.startsWith(root+path.sep)&&!name.includes(':')&&!name.includes('..'),name);
        const bytes=fs.readFileSync(file);
        assert.equal(bytes.length,item.bytes,name+' bytes');
        assert.equal(createHash('sha256').update(bytes).digest('hex'),item.sha256,name+' hash');
        required.delete(name);
    }
    assert.equal(required.size,0,'missing from distribution: '+[...required].join(', '));
}
console.log('Checked '+pkg.version+' · '+scripts.size+' HTML entries · '+(process.argv[2]?'full manifest':'source'));
