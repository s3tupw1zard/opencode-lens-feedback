import { mkdir, writeFile, rename, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

// Opt-in, bounded, atomic diagnostic snapshot. No prompts, recommendation text,
// credentials, trace identifiers, project identifiers or raw error bodies.
export function createDiagnostics({env=process.env,now=Date.now,warn=()=>{}}={}) {
  const dir=join(env.XDG_STATE_HOME || join(homedir(),".local","state"),"opencode-lens-feedback");
  const file=join(dir,"diagnostics.json");
  const state={schemaVersion:1,sources:{},contexts:0,injections:0};
  let queue=Promise.resolve(), lastWrite=-Infinity, dirty=true, firstContextWritten=false;
  const mark=()=>{dirty=true;};
  return {
    setup(info){state.plugin=info;mark();},
    source(id,info){state.sources[id]=info;mark();},
    failure(id,offlineCount,at){
      const previous=state.sources[id];
      state.sources[id]={status:offlineCount?"offline-cache":"unavailable",lastFailure:at,
        ...(previous?.status==="http-error"?{httpStatus:previous.httpStatus}:{}),offlineCount};
      mark();
    },
    selection(info){state.selection=info;mark();},
    context(info){state.contexts++;if(info.injected)state.injections++;state.lastContext=info;mark();},
    async flush(){
      const firstContext=state.contexts>0 && !firstContextWritten;
      if(!dirty || (!firstContext && now()-lastWrite<5000))return;
      if(firstContext)firstContextWritten=true;
      dirty=false;lastWrite=now();
      const content=JSON.stringify({...state,updatedAt:new Date(now()).toISOString()},null,2)+"\n";
      queue=queue.then(async()=>{
        const temp=join(dir,".diagnostics-"+randomUUID()+".tmp");
        try{
          await mkdir(dir,{recursive:true,mode:0o700});
          await writeFile(temp,content,{mode:0o600,flag:"wx"});
          await rename(temp,file);
        }catch{
          warn("Lens feedback diagnostics unavailable.");
          await rm(temp,{force:true}).catch(()=>{});
        }
      });
      await queue;
    }
  };
}
