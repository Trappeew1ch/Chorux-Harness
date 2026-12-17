import {test, expect} from "bun:test";
import {Storage} from "@chorux/storage";
import {QueryEngine} from "../src/engine";
import type {LlmRequest, LlmStreamEvent} from "@chorux/llm";
import {mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";

for (const mode of ["empty","extra-call","report","smaller","normal"]) test("bot ceiling: "+mode, async () => {
  const storage=new Storage(":memory:");
  const cwd=mkdtempSync(join(tmpdir(),"bot-limit-"));
  writeFileSync(join(cwd,"queue.md"),"Threads post");
  const sid=storage.createSession({cwd,title:"slot",meta:mode==="normal"?{}:{botId:"worker"}}).id;
  let count=0;
  const sizes:number[]=[];
  const engine=new QueryEngine({storage,botLimits:()=>({botMaxTurns:3,botRunTokenLimit:300000,botRunUsdLimit:2}),
    provider:{id:"test",model:"test",supportsVision:false,async *stream(req:LlmRequest):AsyncGenerator<LlmStreamEvent>{
      sizes.push(req.tools?.length??0);
      if(++count<=(mode==="normal"?3:mode==="smaller"?1:2)||mode==="extra-call"){
        yield {type:"tool_call",id:"read"+count,name:"Read",input:{file_path:"queue.md"}};
        yield {type:"done",stopReason:"tool_use"};
      } else {
        yield {type:"text_delta",text:mode==="empty"?" \n":"queue checked"};
        yield {type:"done",stopReason:"stop"};
      }
    }}});
  try {
    const result=await engine.run(sid,"Read the queue",{suppressSuggestions:true,allowedTools:["Read"],...(mode==="smaller"?{maxTurns:2}:{})});
    expect(result.reason).toBe(mode==="empty"||mode==="extra-call"?"error":"done");
    expect(count).toBe(mode==="normal"?4:mode==="smaller"?2:3);
    if(mode!=="normal") expect(sizes.at(-1)).toBe(0);
    expect(storage.listToolCalls(sid).length).toBe(count-1);
  } finally {engine.dispose();storage.close();rmSync(cwd,{recursive:true,force:true});}
});
