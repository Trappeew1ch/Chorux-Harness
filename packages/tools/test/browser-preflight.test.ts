import {test, expect} from "bun:test";
import {BrowserTool} from "../src/browser";
test("invalid waits fail before navigation or writes, including a partial batch", async () => {
  const result = await BrowserTool.execute({action:"batch",stopOnError:false,steps:[
    {action:"open",url:"https://example.invalid"}, {action:"click",selector:"button"},
    {action:"wait_for",timeoutMs:1000}]}, {} as never);
  expect(result.isError).toBe(true);
  expect(JSON.parse(result.content)).toMatchObject({failedStep:3,completedSteps:[]});
});
test("a closed space cannot run a batch without open", async () => {
  const result = await BrowserTool.execute({action:"batch",steps:[{action:"snapshot"}]}, {sessionId:"test-empty"} as never);
  expect(result.isError).toBe(true);
  expect(JSON.parse(result.content).completedSteps).toEqual([]);
});
