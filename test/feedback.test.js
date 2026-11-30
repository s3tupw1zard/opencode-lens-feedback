import test from "node:test";
import assert from "node:assert/strict";
import { parseOptions, extractFindings, renderAdvice, createFeedback, setupFeedback } from "../src/feedback.js";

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
test("context hook injects only once per payload; no extra hooks",async()=>{
  let hook, count=0;
  await setupFeedback({options,session:{hook:async(name,fn)=>{assert.equal(name,"context");hook=fn;count++;}}},{env:{LENS_FEEDBACK_API_KEY:"test"},fetchImpl:async()=>response(fixture())});
  const event={agent:"build",system:[{type:"text",text:"Existing instructions"}]};
  await hook(event); await hook(event);
  assert.equal(count,1); assert.equal(event.system.length,2);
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
