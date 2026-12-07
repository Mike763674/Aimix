'use strict';
// Explicit local workspace preference/authorization only. It does not send,
// stop, restart, rebind or impersonate a Codex process or calling conversation.
const fs=require('node:fs/promises'),path=require('node:path'),crypto=require('node:crypto');
const {readPrivateJsonSnapshot,assertPrivateDirectory}=require('../bridge/private-config.cjs');
const {validateCodexDesktopConfig}=require('../bridge/codex-desktop-manager.cjs');
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
function argumentsFor(args){const result={apply:false,unlock:false};const seen=new Set();for(let i=0;i<args.length;i++){const flag=args[i];if(seen.has(flag))throw Error('INVALID_ARGUMENTS');seen.add(flag);if(flag==='--apply')result.apply=true;else if(flag==='--unlock')result.unlock=true;else if(flag==='--thread'&&args[i+1])result.threadId=args[++i];else throw Error('INVALID_ARGUMENTS');}if(!UUID.test(result.threadId||''))throw Error('INVALID_THREAD_ID');result.threadId=result.threadId.toLowerCase();return result;}
async function configure({projectRoot=path.resolve(__dirname,'..'),threadId,unlock=false,apply=false}={}){
 if(!UUID.test(threadId||''))throw Error('INVALID_THREAD_ID');threadId=threadId.toLowerCase();
 const directory=await assertPrivateDirectory(projectRoot);const lockPath=path.join(directory,'codex-desktop-binding.lock');let lock,temporary;const owner=crypto.randomUUID();
 try{
  if(apply){lock=await fs.open(lockPath,'wx',0o600);await lock.writeFile(JSON.stringify({owner})+'\n');await lock.sync();}
  const before=await readPrivateJsonSnapshot(projectRoot,'codex-desktop.json');const original=validateCodexDesktopConfig(before.value);if(!original)throw Error('CODEX_NOT_CONFIGURED');
  const unlocked=new Set(original.unlockedThreadIds);if(unlock)unlocked.add(threadId);
  const next=validateCodexDesktopConfig({...original,preferredThreadId:threadId,unlockedThreadIds:[...unlocked]});
  if(apply){
   const now=await readPrivateJsonSnapshot(projectRoot,'codex-desktop.json');if(!before.bytes.equals(now.bytes))throw Error('CODEX_CONFIG_CHANGED');
   temporary=path.join(directory,'.codex-workspace-'+owner+'.json');const handle=await fs.open(temporary,'wx',0o600);try{await handle.writeFile(JSON.stringify(next,null,2)+'\n');await handle.sync();}finally{await handle.close();}
   await assertPrivateDirectory(projectRoot);const current=await readPrivateJsonSnapshot(projectRoot,'codex-desktop.json');if(!current.bytes.equals(before.bytes))throw Error('CODEX_CONFIG_CHANGED');
   await fs.rename(temporary,before.path);temporary=null;
  }
  return{ok:true,written:apply,restartRequired:apply,preferredThreadId:threadId,unlocked:next.unlockedThreadIds.includes(threadId),callerThreadIdUnchanged:next.callerThreadId===original.callerThreadId,inputSent:false,stopRequested:false};
 }finally{if(temporary)await fs.unlink(temporary).catch(()=>{});await lock?.close();if(lock){try{const data=JSON.parse(await fs.readFile(lockPath,'utf8'));if(data.owner===owner)await fs.unlink(lockPath);}catch{}}}
}
if(require.main===module)void Promise.resolve().then(()=>configure(argumentsFor(process.argv.slice(2)))).then(result=>console.log(JSON.stringify(result))).catch(error=>{console.error(/^[A-Z_]{1,64}$/.test(error.code||error.message)?error.code||error.message:'CODEX_WORKSPACE_CONFIGURATION_FAILED');process.exitCode=1;});
module.exports={configure,argumentsFor};
