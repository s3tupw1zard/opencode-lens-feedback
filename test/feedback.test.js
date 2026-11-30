import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadOptions, parseOptions, extractFindings, extractDiscoveredFindings, renderAdvice, createFeedback, createTurnFeedback, observe, candidateFindings, setupFeedback } from "../src/feedback.js";

const options = {baseUrl:"https://lens.example.test", investigations:["one"], allowOpenFindings:true};
const fixture = (extra = {}) => ({id:"f1", status:"open", priority:"high", suggestion:"Prefer targeted tests before running the full suite.", evidence:[{quote:"DO NOT INJECT RAW TRACE"}], ...extra});
const response = (...findings) => ({ok:true, json:async () => ({findings})});
test("opt-in, status, and evidence isolation", () => {
  const cfg = parseOptions({...options, allowOpenFindings:false, approvedFindingIds:["f1"]});
  const fs = extractFindings({findings:[fixture(),fixture({id:"f2"}),fixture({id:"f1",status:"resolved"})]}, "one", cfg);
  assert.equal(fs.length,1);
  assert.equal(renderAdvice(fs,cfg).includes("DO NOT INJECT RAW TRACE"),false);
  assert.equal(extractFindings({findings:[fixture()]},"one",parseOptions({...options,allowOpenFindings:false})).length,0);
});
test("priority, deduplication and context cap", () => {
  const cfg = parseOptions({...options,maxFindings:1,maxContextChars:800});
  const fs=extractFindings({findings:[fixture({id:"z",priority:"low",suggestion:"Low"}),fixture({id:"a",suggestion:"High"}),fixture({id:"b",suggestion:"High"})]},"one",cfg);
  const rendered=renderAdvice(fs,cfg);
  assert.ok(rendered.endsWith('["High"]'));
  assert.ok(rendered.length <= 800);
});
test("cache, concurrent requests, agent scope and expiry", async () => {
  let clock=0, calls=0;
  const cfg=parseOptions({...options,investigations:[{id:"one",agents:["build"]}],cacheTtlSeconds:30});
  const service=createFeedback(cfg,{key:"test-key",now:()=>clock,fetchImpl:async (url,init)=>{
    calls++; assert.equal(url,"https://lens.example.test/lens/one");
    assert.equal(init.method,"GET"); assert.equal(init.redirect,"error");
    assert.equal(init.headers.Authorization,"Bearer test-key");
    return response(fixture());
  }});
  assert.equal(await service.adviceFor("review"),"");
  const [a,b]=await Promise.all([service.adviceFor("build"),service.adviceFor("build")]);
  assert.ok(a); assert.equal(a,b); assert.equal(calls,1);
  assert.equal(await service.adviceFor("build"),a);
  clock=30001; await service.adviceFor("build"); assert.equal(calls,2);
});
test("fail open and retry backoff", async () => {
  let clock=0,calls=0;
  const service=createFeedback(parseOptions(options),{key:"x",now:()=>clock,fetchImpl:async()=>{calls++;throw Error("failure");}});
  assert.equal(await service.adviceFor("build"),"");
  assert.equal(await service.adviceFor("build"),"");
  assert.equal(calls,1);
  clock=60001; await service.adviceFor("build"); assert.equal(calls,2);
});
test("context hook injects only once per payload; prompt and context hooks",async()=>{
  let hook, count=0;
  await setupFeedback({options,session:{hook:async(name,fn)=>{if(name==="context")hook=fn;count++;}}},{env:{LENS_FEEDBACK_API_KEY:"test"},fetchImpl:async()=>response(fixture())});
  const event={agent:"build",system:[{type:"text",text:"Existing instructions"}]};
  await hook(event); await hook(event);
  assert.equal(count,2); assert.equal(event.system.length,2);
  assert.equal(event.system[0].text,"Existing instructions");
});
test("disabled and invalid configurations do not register hooks",async()=>{
  const ctx={options:{enabled:false},session:{hook:()=>assert.fail("unexpected hook")}};
  await setupFeedback(ctx,{env:{},warn:()=>{}});
  await setupFeedback({...ctx,options:{baseUrl:"http://remote.test"}},{env:{},warn:()=>{}});
  assert.throws(()=>parseOptions({...options,baseUrl:"https://name:secret@example.test"}));
});
test("synchronous failures recover after backoff", async () => {
  let clock=0,calls=0;
  const service=createFeedback(parseOptions(options),{key:"x",now:()=>clock,fetchImpl:()=>{
    calls++;
    if(calls===1) throw Error("sync failure");
    return response(fixture());
  }});
  assert.equal(await service.adviceFor("build"),"");
  assert.equal(await service.adviceFor("build"),"");
  assert.equal(calls,1);
  clock=60001;
  assert.ok(await service.adviceFor("build"));
  assert.equal(calls,2);
});

const automatic = {baseUrl:"https://lens.example.test",allowOpenFindings:true};
const lens = (id, settings, findings = [fixture({id, suggestion:"Advice for " + id})]) => ({id,settings,findings});
test("automatic discovery defaults to OpenCode/OpenChamber and excludes unrelated or ambiguous scopes", () => {
  const cfg = parseOptions(automatic);
  assert.equal(cfg.autoDiscover,true);
  assert.equal(parseOptions(options).autoDiscover,false);
  assert.throws(()=>parseOptions({...automatic,autoDiscover:false}));
  assert.throws(()=>parseOptions({...automatic,autoDiscover:"true"}));
  const found=extractDiscoveredFindings({lenses:[
    lens("oc",{agent_name:"opencode",source:"traces"}),
    lens("ch",{agent_name:"OpenChamber"}),
    lens("service",{service:"opencode"}),
    lens("paused",{agent_name:"opencode",enabled:false}),
    lens("other",{agent_name:"codex",name:"OpenCode"}),
    lens("all",{name:"OpenCode"}),
    lens("conflict",{agent_name:"opencode",service:"other"}),
    lens("logs",{agent_name:"opencode",source:"logs"}),
    lens("closed",{agent_name:"opencode"},[fixture({status:"resolved"})]),
    lens("no-findings",{agent_name:"opencode"},null),
  ]},cfg);
  assert.deepEqual(found.map(f=>f.investigationId),["oc","ch","service","paused"]);
});
test("automatic list cache coalesces, refreshes and detects new investigations with one GET", async () => {
  let clock=0,calls=0;
  let lenses=[lens("first",{agent_name:"opencode"})];
  const service=createFeedback(parseOptions({...automatic,cacheTtlSeconds:30}),{key:"k",now:()=>clock,fetchImpl:async(url,init)=>{
    calls++;assert.equal(url,"https://lens.example.test/lens");assert.equal(init.method,"GET");
    return {ok:true,json:async()=>({lenses})};
  }});
  const [a,b]=await Promise.all([service.adviceFor("build"),service.adviceFor("review")]);
  assert.equal(a,b);assert.ok(a.includes("Advice for first"));assert.equal(calls,1);
  lenses=[lens("second",{agent_name:"openchamber"})];
  assert.equal(await service.adviceFor("build"),a);
  clock=30001;
  const refreshed=await service.adviceFor("build");
  assert.ok(refreshed.includes("Advice for second"));assert.ok(!refreshed.includes("Advice for first"));assert.equal(calls,2);
});
test("explicit scopes override discovery; approval and failure isolation apply", async () => {
  const cfg=parseOptions({...automatic,autoDiscover:true,investigations:[{id:"one",agents:["build"]}],allowOpenFindings:false,approvedFindingIds:["f1"]});
  const entries=[lens("one",{agent_name:"opencode"},[fixture()]),lens("two",{agent_name:"opencode"},[fixture({id:"unapproved"})])];
  assert.deepEqual(extractDiscoveredFindings({lenses:entries},cfg),[]);
  let calls=0;
  const service=createFeedback(cfg,{key:"k",warn:()=>{},fetchImpl:async url=>{
    calls++;
    if(url.endsWith("/lens"))return {ok:true,json:async()=>({lenses:entries})};
    return response(fixture());
  }});
  assert.equal(await service.adviceFor("review"),"");
  assert.ok(await service.adviceFor("build"));
  assert.equal(calls,2);
});
test("discovery failure or empty list never blocks agent; retries after backoff", async () => {
  let clock=0,calls=0;
  const service=createFeedback(parseOptions(automatic),{key:"k",now:()=>clock,warn:()=>{},fetchImpl:async()=>{
    calls++;return {ok:true,json:async()=>calls===1?{bad:[]}:calls===2?{lenses:[]}:{lenses:[lens("new",{agent_name:"opencode"})]}};
  }});
  assert.equal(await service.adviceFor("build"),"");
  assert.equal(await service.adviceFor("review"),"");
  assert.equal(calls,1);
  clock=60001;assert.equal(await service.adviceFor("build"),"");assert.equal(calls,2);
  clock+=900001;assert.ok(await service.adviceFor("build"));assert.equal(calls,3);
});

async function configFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "lens-feedback-test-"));
  t.after(() => rm(dir, {recursive:true,force:true}));
  const configDir = join(dir, "opencode");
  await mkdir(configDir);
  return {dir, path:join(configDir,"opencode-lens-feedback.json"), env:{XDG_CONFIG_HOME:dir,LENS_FEEDBACK_API_KEY:"test-key"}};
}
test("standalone JSON loads at default XDG path without inline options", async t => {
  const f=await configFixture(t);
  await writeFile(f.path,JSON.stringify(automatic));
  const options=await loadOptions(undefined,f.env);
  assert.deepEqual(options,automatic);
  let hook;
  await setupFeedback({session:{hook:async(name,fn)=>{if(name==="context")hook=fn;}}},{
    env:f.env,fetchImpl:async(url)=>{assert.equal(url,"https://lens.example.test/lens");return {ok:true,json:async()=>({lenses:[lens("one",{agent_name:"opencode"})]})};}
  });
  const event={agent:"build",system:[]};
  await hook(event);
  assert.ok(event.system[0].text.includes("Advice for one"));
});
test("inline options override file; explicit path takes precedence over environment",async t=>{
  const f=await configFixture(t);
  const external=join(f.dir,"external.json");
  const inlineFile=join(f.dir,"explicit.json");
  await writeFile(f.path,JSON.stringify({...automatic,maxFindings:1}));
  await writeFile(external,JSON.stringify({...automatic,maxFindings:2}));
  await writeFile(inlineFile,JSON.stringify({...automatic,maxFindings:3}));
  assert.equal((await loadOptions({maxFindings:4},f.env)).maxFindings,4);
  const env={...f.env,LENS_FEEDBACK_CONFIG_FILE:external};
  assert.equal((await loadOptions({},env)).maxFindings,2);
  assert.equal((await loadOptions({configFile:inlineFile},env)).maxFindings,3);
  assert.equal((await loadOptions({configFile:inlineFile,maxFindings:4},env)).maxFindings,4);
});
test("legacy inline config works without default file; missing explicit file fails closed",async t=>{
  const f=await configFixture(t);
  assert.deepEqual(await loadOptions(options,f.env),options);
  await assert.rejects(loadOptions({configFile:f.path},f.env));
  await assert.rejects(loadOptions({configFile:"relative.json"},f.env));
  assert.deepEqual(await loadOptions({enabled:false}, {...f.env,LENS_FEEDBACK_CONFIG_FILE:f.path}),{enabled:false});
});
test("bad JSON, non-object JSON and credentials in file disable feedback",async t=>{
  const f=await configFixture(t);
  for(const bad of ["{", "[]", "null", JSON.stringify({...automatic,apiKey:"secret"}),JSON.stringify({...automatic,token:"secret"})]){
    await writeFile(f.path,bad);
    let warnings=0;
    await setupFeedback({options:automatic,session:{hook:()=>assert.fail("must not register")}},{
      env:f.env,warn:()=>warnings++
    });
    assert.equal(warnings,1);
  }
});


test("projects and agents are conjunctive; unknown project fails closed", async()=>{
  const cfg=parseOptions({...options,investigations:[{id:"one",projects:["p1"],agents:["review"]}]});
  const service=createFeedback(cfg,{key:"k",fetchImpl:async()=>response(fixture())});
  assert.equal(await service.adviceFor("review"),"");
  assert.equal(await service.adviceFor("review","p2"),"");
  assert.equal(await service.adviceFor("build","p1"),"");
  assert.ok(await service.adviceFor("review","p1"));
});
test("global discovery can be disabled independently of scoped investigations",async()=>{
  const cfg=parseOptions({...automatic,allowGlobalDiscovery:false,investigations:[{id:"one",projects:["p"]}],autoDiscover:true});
  const service=createFeedback(cfg,{key:"k",fetchImpl:async url=>{assert.ok(url.endsWith("/lens/one"));return response(fixture())}});
  assert.equal(await service.adviceFor("build","other"),"");
  assert.ok(await service.adviceFor("build","p"));
});
test("turn snapshot survives cache refresh, queued admission, and missing marker after compaction",async()=>{
  let calls=0;
  const fn=createTurnFeedback({adviceFor:async()=>String(++calls)},parseOptions(options));
  const e={sessionID:"s",agent:"build",messages:[{metadata:{"opencode-lens-feedback.turn":"a"}}]};
  assert.deepEqual(await Promise.all([fn(e,"p"),fn(e,"p")]),["1","1"]);
  assert.equal(await fn({...e,messages:[]},"p"),"1");
  assert.equal(await fn({...e,messages:[{metadata:{"opencode-lens-feedback.turn":"b"}}]},"p"),"2");
  assert.equal(await fn({...e,sessionID:"other"},"p"),"3");
  assert.equal(await fn(e,"other"),"4");
});
test("runtime uses actual session project and delivered prompt marker",async()=>{
  const hooks={}; let calls=0;
  await setupFeedback({options:{...options,investigations:[{id:"one",projects:["p"]}],cacheTtlSeconds:30},
    session:{get:async({sessionID})=>({projectID:sessionID}),hook:async(n,f)=>{hooks[n]=f;}}},
    {env:{LENS_FEEDBACK_API_KEY:"key"},fetchImpl:async()=>response(fixture({suggestion:"Suggestion "+ ++calls})),now:()=>clock});
  let clock=0;
  const a={metadata:{other:true}},b={metadata:{}};
  hooks.prompt(a);hooks.prompt(b);
  assert.equal(a.metadata.other,true);
  const event=(id,metadata)=>({sessionID:id,agent:"review",messages:[{metadata}],system:[]});
  const first=event("p",a.metadata);await hooks.context(first);
  clock=31000;
  const same=event("p",a.metadata);await hooks.context(same);
  assert.deepEqual(same.system,first.system);
  const next=event("p",b.metadata);await hooks.context(next);
  assert.ok(next.system[0].text.includes("Suggestion 2"));
  const other=event("q",a.metadata);await hooks.context(other);assert.deepEqual(other.system,[]);
});
test("recurrence counts distinct findings, not repeated polling, and ages out",()=>{
  const f={id:"a",investigationId:"i",suggestion:"Same"};
  let x=observe([f],[],0,100);
  x=observe([f],x.history,10,100);
  assert.equal(x.findings[0].occurrences,1);
  x=observe([{...f,id:"b",suggestion:"same"}],x.history,20,100);
  assert.equal(x.findings[0].occurrences,2);
  x=observe([{...f,id:"c"}],x.history,200,100);
  assert.equal(x.findings[0].occurrences,1);
});
test("validated knowledge is explicitly curated, scoped and expires",async()=>{
  const cfg=parseOptions({...options,allowOpenFindings:false,validatedKnowledge:[{id:"k",suggestion:"Reviewed advice",projects:["p"],agents:["build"],reviewUntil:"2026-11-30"}]});
  let clock=Date.parse("2026-11-30");
  const service=createFeedback(cfg,{key:"k",now:()=>clock,fetchImpl:async()=>response(fixture())});
  assert.ok((await service.adviceFor("build","p")).includes("Reviewed advice"));
  assert.equal(await service.adviceFor("review","p"),"");
  assert.equal(await service.adviceFor("build","q"),"");
  clock+=86400000;assert.equal(await service.adviceFor("build","p"),"");
});
test("offline cache survives restart, retains only approved findings, and never extends TTL",async()=>{
  const map=new Map(),storage={get:async k=>map.get(k),set:async(k,v)=>map.set(k,v)};
  const cfg=parseOptions({...options,persistentCache:true,approvedFindingIds:["f1"],offlineTtlSeconds:60});
  let clock=100;
  const make=fetchImpl=>createFeedback(cfg,{key:"k",storage,now:()=>clock,fetchImpl});
  await make(async()=>response(fixture(),fixture({id:"f2",suggestion:"Unapproved secret"}))).adviceFor("build");
  assert.ok(!JSON.stringify([...map]).includes("Unapproved secret"));
  const offline=async()=>{throw Error("network")};
  assert.ok(await make(offline).adviceFor("build"));
  clock+=60000;assert.equal(await make(offline).adviceFor("build"),"");
});
test("authorization failure and successful empty response invalidate persistent cache",async()=>{
  const map=new Map(),storage={get:async k=>map.get(k),set:async(k,v)=>map.set(k,v)};
  const cfg=parseOptions({...options,persistentCache:true,approvedFindingIds:["f1"]});
  const make=fetchImpl=>createFeedback(cfg,{key:"k",storage,fetchImpl});
  for(const clear of [async()=>({ok:false,status:403}),async()=>response()]){
    await make(async()=>response(fixture())).adviceFor("build");
    assert.equal(await make(clear).adviceFor("build"),"");
    assert.equal(await make(async()=>{throw Error("network")}).adviceFor("build"),"");
  }
});


test("scoped config disables global discovery unless explicitly enabled",()=>{
  const cfg=parseOptions({...automatic,autoDiscover:true,investigations:[{id:"one",projects:["p"]}]});
  assert.equal(cfg.allowGlobalDiscovery,false);
  assert.equal(parseOptions({...automatic,allowGlobalDiscovery:true,investigations:[{id:"one",projects:["p"]}]}).allowGlobalDiscovery,true);
});
test("offline snapshot hard expiry also bounds RAM and pinned turn",async()=>{
  const map=new Map(),storage={get:async k=>map.get(k),set:async(k,v)=>map.set(k,v)};
  const cfg=parseOptions({...options,persistentCache:true,approvedFindingIds:["f1"],offlineTtlSeconds:60});
  let clock=0;
  await createFeedback(cfg,{key:"k",storage,now:()=>clock,fetchImpl:async()=>response(fixture())}).adviceFor("build");
  clock=59000;
  const service=createFeedback(cfg,{key:"k",storage,now:()=>clock,fetchImpl:async()=>{throw Error("network")}});
  const turn=createTurnFeedback(service,cfg,()=>clock);
  const event={sessionID:"s",agent:"build",messages:[{metadata:{"opencode-lens-feedback.turn":"a"}}]};
  assert.ok(await turn(event));
  clock=60000;
  assert.equal(await turn(event),"");
  assert.equal(await service.adviceFor("build"),"");
});


test("native Lens metadata from realistic API shape drives recurrence and candidate review",()=>{
  const cfg=parseOptions(options), clock=Date.parse("2026-11-30T18:47:10Z");
  const record=fixture({kind:"issue",occurrences:["opaque-a","opaque-a","opaque-b"],investigation_runs:["run-a","run-b"],
    first_seen:"2026-11-29T18:47:10Z",last_seen:"2026-11-30T18:47:10Z",revision:2,merged_finding_ids:["old"],evidence:[{quote:"PRIVATE"}]});
  const found=extractFindings({findings:[record]},"one",cfg,clock);
  assert.equal(found[0].nativeOccurrences,2);
  assert.equal(found[0].investigationRuns,2);
  assert.equal(observe(found,[],clock,1000).findings[0].occurrences,2);
  assert.equal(candidateFindings(found,cfg).length,1);
  assert.equal(candidateFindings(found,cfg)[0].approved,false);
  assert.ok(!JSON.stringify(found).includes("PRIVATE"));
  assert.ok(!JSON.stringify(found).includes("opaque-a"));
  const oneRun=extractFindings({findings:[{...record,investigation_runs:["run-a"]}]},"one",cfg,clock);
  assert.equal(candidateFindings(oneRun,cfg).length,0);
});
test("kind and age filtering; missing suggestion and legacy fields remain safe",()=>{
  const cfg=parseOptions({...options,findingKinds:["issue"],maxFindingAgeDays:1});
  const clock=Date.parse("2026-11-30T18:47:10Z");
  const found=extractFindings({findings:[
    fixture({id:"old",kind:"issue",last_seen:"2026-11-28T18:00:00Z"}),
    fixture({id:"pattern",kind:"pattern"}),
    fixture({id:"empty",suggestion:""}),
    fixture({id:"fresh",kind:"issue",last_seen:"2026-11-30T18:00:00Z"}),
    fixture({id:"legacy"})
  ]},"one",cfg,clock);
  assert.deepEqual(found.map(f=>f.id),["fresh","legacy"]);
});
test("unapproved candidates can be diagnosed but never injected",async()=>{
  const cfg=parseOptions({...options,allowOpenFindings:false});
  let info;
  const service=createFeedback(cfg,{key:"k",diagnostics:{source:(_,x)=>info=x,selection:()=>{}},
    fetchImpl:async()=>response(fixture({kind:"issue",occurrences:["a","b"],investigation_runs:["r1","r2"]}))});
  assert.equal(await service.adviceFor("build"),"");
  assert.equal(info.eligible,1);
  assert.equal(info.usable,0);
  assert.equal(info.candidates.length,1);
});
test("diagnostic snapshot contains no recommendation, credential or raw trace",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"lens-diagnostics-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const {createDiagnostics}=await import("../src/diagnostics.js");
  const {readFile,stat}=await import("node:fs/promises");
  const diagnostics=createDiagnostics({env:{XDG_STATE_HOME:dir},now:()=>6000});
  diagnostics.setup({version:"test"});
  const cfg=parseOptions(options);
  const service=createFeedback(cfg,{key:"PRIVATE-KEY",diagnostics,fetchImpl:async()=>response(fixture({suggestion:"PRIVATE-SUGGESTION"}))});
  assert.ok(await service.adviceFor("build"));
  diagnostics.context({injected:true,characters:42});
  await diagnostics.flush();
  const file=join(dir,"opencode-lens-feedback","diagnostics.json");
  const data=await readFile(file,"utf8");
  assert.ok(!data.includes("PRIVATE"));
  assert.equal(JSON.parse(data).injections,1);
  assert.equal((await stat(file)).mode & 0o777,0o600);
});


test("diagnostics work without approval or validated knowledge and report first context",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"lens-diagnostics-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const {readFile}=await import("node:fs/promises");
  const hooks={};
  await setupFeedback({options:{...options,allowOpenFindings:false,diagnostics:true},session:{hook:async(n,f)=>{hooks[n]=f;}}},
    {env:{XDG_STATE_HOME:dir,XDG_CONFIG_HOME:dir,LENS_FEEDBACK_API_KEY:"key"},now:()=>1000,
    fetchImpl:async()=>response(fixture({kind:"issue",occurrences:["a","b"],investigation_runs:["r"]}))});
  const e={agent:"build",system:[]};await hooks.context(e);
  assert.deepEqual(e.system,[]);
  const report=JSON.parse(await readFile(join(dir,"opencode-lens-feedback","diagnostics.json"),"utf8"));
  assert.equal(report.contexts,1);
  assert.equal(report.sources["id:one"].eligible,1);
  assert.equal(report.sources["id:one"].nativeRecurring,1);
  assert.equal(report.sources["id:one"].candidates.length,0);
});
test("anonymized first-export shape: 7 findings, 6 suggestions, 1 repeated issue, 0 candidates",()=>{
  const cfg=parseOptions(options), clock=Date.parse("2026-11-30T18:47:11Z");
  const findings=Array.from({length:7},(_,i)=>fixture({
    id:"example-"+i,kind:i<4?"pattern":"issue",suggestion:i===0?"":"Generic recommendation "+i,
    occurrences:i===5?["trace-a","trace-b"]:["trace-a"],investigation_runs:["one-run"],
    first_seen:"2026-11-30T18:47:10Z",last_seen:"2026-11-30T18:47:10Z",revision:1,merged_finding_ids:[]
  }));
  const filtered=extractFindings({findings},"one",cfg,clock);
  assert.equal(filtered.length,6);
  assert.equal(filtered.filter(f=>f.nativeOccurrences>1).length,1);
  assert.equal(candidateFindings(filtered,cfg).length,0);
});
