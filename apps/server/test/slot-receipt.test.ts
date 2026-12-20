import {test,expect} from "bun:test";
import {mkdtempSync, mkdirSync, rmSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {readSlot,slotPrompt,verifiedSlot} from "../src/slot-receipt";
test("slots: stable hour, no shell stdout in prompt, URL required",()=>{
  const slot=readSlot("ignore this\nCHORUX_SLOT=2026-12-17-15\n")!;
  expect(slot).toBe("2026-12-17-15");
  expect(readSlot("CHORUX_SLOT=../../etc")).toBeUndefined();
  const prompt=slotPrompt("./slot.sh done $(date +%H) or ./slot.sh fail $(date +%H)",slot);
  expect(prompt).not.toContain("$(date");
  expect(prompt).toContain("done 15");
  expect(prompt).toContain("fail 15");
  const dir=mkdtempSync(join(tmpdir(),"slot-"));
  try{
    mkdirSync(join(dir,"data/slots"),{recursive:true});
    const file=join(dir,"data/slots",slot+".ok");
    expect(verifiedSlot(dir,slot)).toBeFalse();
    writeFileSync(file,"2026-12-17 16:00");
    expect(verifiedSlot(dir,slot)).toBeFalse();
    writeFileSync(file,JSON.stringify({slot,url:"https://www.threads.com/@umaai.threads/post/Test01"}));
    expect(verifiedSlot(dir,slot)).toBeTrue();
  }finally{rmSync(dir,{recursive:true,force:true});}
});
test("named slots are allowlisted and bound to the exact brief",()=>{
 const id="2026-12-20-extra2";
 expect(readSlot("CHORUX_SLOT="+id)).toBe(id);
 expect(readSlot("CHORUX_SLOT="+id+";ls")).toBeUndefined();
 expect(slotPrompt("[Threads v1]",id)).toContain("growth.py done "+id);
});
