import { test, expect } from "bun:test";
import type { ChatMessage } from "@chorux/core";
import { accessGate, providerHold, routineBlock } from "../src/routine-access";

function browser(data: unknown, id="1"): ChatMessage {
  return {id,sessionId:"s",role:"user",createdAt:1,turn:1,
    parts:[{type:"tool_result",id:"t",name:"Browser",content:JSON.stringify(data)}]};
}
test("handoff excludes credentials, page text, stale turns and resolved requests", () => {
  const m = browser({status:"waiting_for_user",kind:"login",reason:"secret",url:"https://example.test/?token=secret"});
  expect(accessGate([m])).toBe("needs_login");
  expect(JSON.stringify(routineBlock("", accessGate([m])))).not.toContain("secret");
  expect(accessGate([m],m.id)).toBeUndefined();
  expect(accessGate([m,browser({snapshot:"verification required"},"2")])).toBeUndefined();
  expect(accessGate([browser({status:"waiting_for_user",reason:"Пройдите reCAPTCHA"})])).toBe("needs_verification");
});
test("reports separate a blocked task from a negative mention", () => {
  expect(routineBlock("Не опубликовал: сессия слетела")?.outcome).toBe("needs_login");
  expect(routineBlock("UNVERIFIED\ncheck destination")?.outcome).toBe("unverified");
  expect(routineBlock("Опубликовал, капчи не было")).toBeUndefined();
});

test("only recoverable provider errors get a timed hold", () => {
  expect(providerHold("rate_limit")?.outcome).toBe("waiting_service");
  expect(providerHold("authorization")).toBeUndefined();
  expect(providerHold("policy_blocked")).toBeUndefined();
});
