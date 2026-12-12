'use strict';
let pendingProfileRestore=null;
const profileIdle=()=>!joined&&!call.socket&&!roomJoinInProgress&&!phoneController?.pending&&!restartForUpdate
    && !directBusy()&&!chatBusy()
    && ![...transfers.items.values()].some(transfer=>!transfer.terminal);

async function loadProfileBackup(local) {
    if(!profileIdle()) throw new Error('请先处理聊天草稿，结束通话和传输，再恢复好友与音量。');
    const profile=local?await native.profile.restore():await native.profile.import();
    if(!profile)return;
    if(!profileIdle()) throw new Error('请先处理聊天草稿，结束通话和传输，再恢复好友与音量。');
    pendingProfileRestore={profile,local};
    $('profileRestoreText').textContent=local
        ?'将恢复升级前的本机好友身份、联系人和音量设置。'
        :'将导入好友和音量。保留已有联系人的身份、备注和单人音量。总音量和麦克风增益使用导入值。';
    $('profileRestoreDialog').showModal();
}
if(native?.profile){
    $('profileBackup').hidden=false;
    $('backupExport').onclick=()=>run(async()=>{
        if(await native.profile.export(FriendsProfile.capture(localStorage)))toast('好友与音量配置已导出。');
    });
    $('backupImport').onclick=()=>run(()=>loadProfileBackup(false));
    $('backupRestore').onclick=()=>run(()=>loadProfileBackup(true));
    $('profileRestoreForm').onsubmit=event=>{
        event.preventDefault();
        const restore=pendingProfileRestore;
        if(event.submitter?.value!=='restore'){$('profileRestoreDialog').close();return;}
        if(!restore)return;
        run(()=>{
            if(!profileIdle())throw new Error('请先处理聊天草稿，结束通话和传输，再恢复好友与音量。');
            FriendsProfile.restore(localStorage,restore.profile,restore.local);
            phoneController?.stop();
            location.reload();
        });
    };
    $('profileRestoreDialog').addEventListener('close',()=>{pendingProfileRestore=null;});
}
