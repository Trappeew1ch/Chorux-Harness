import { expect, test } from "bun:test";
import { LoopGuard } from "../src/loop-guard";

const read = (file_path: string, content = "unchanged") =>
  ({ name: "Read", input: { file_path }, fingerprint: file_path, content });
const probe = (n: number) => ({
  name: "Bash", fingerprint: String(n), content: "diagnostic " + n,
  input: { command: `cat > /tmp/inspect${n}.ts <<'EOF'\nimport './src/check.ts'\nEOF\nbun /tmp/inspect${n}.ts` },
});

test("numbered scratch scripts mixed with repeated source inspection trigger a warning then a stop", () => {
  const guard = new LoopGuard();
  for (let i = 1; i <= 5; i++) {
    guard.observe([read("src/check.ts")]);
    guard.observe([probe(i)]);
    if (i === 3) expect(guard.warning).toBe("probes");
    if (i < 5) expect(guard.stop).toBeUndefined();
  }
  expect(guard.stop).toBe("probes");
});

test("new results, distinct source files and successful edits break cycles", () => {
  const guard = new LoopGuard();
  for (let i = 0; i < 50; i++) {
    guard.observe([read("data", String(i)), read("log")]);
    expect(guard.stop).toBeUndefined();
  }
  for (let i = 0; i < 20; i++) {
    guard.observe([read("src/" + i + ".ts")]);
    guard.observe([{...probe(i), input: { command: "bun /tmp/task" + i + ".ts" }}]);
    expect(guard.stop).toBeUndefined();
  }
  for (let i = 0; i < 3; i++) guard.observe([read("a"), read("b")]);
  expect(guard.warning).toBe("cycle");
  guard.observe([{ name: "Edit", input: {}, content: "OK", fingerprint: "edit" }]);
  guard.observe([read("b"), read("a")]);
  expect(guard.warning).toBeUndefined();
  expect(guard.stop).toBeUndefined();
});

test("bot detects changing browser refs and intervening reads; real progress resets failure count", () => {
  const guard = new LoopGuard(true);
  const failure = (n: number) => ({name:"Browser", input:{action:"batch"}, fingerprint:String(n), isError:true,
    content:JSON.stringify({failedStep:n,error:"Click blocked: covered by <div"+n+">"})});
  for (let n=1;n<=3;n++) {
    guard.observe([failure(n)]);
    if (n>1) expect(guard.warning).toBe("browser");
    guard.observe([read("queue", String(n))]);
  }
  guard.observe([{name:"Browser",input:{action:"fill"},fingerprint:"ok",content:"OK"}]);
  for(let n=4;n<=7;n++) {
    guard.observe([failure(n)]);
    expect(guard.stop).toBe(n===7 ? "browser" : undefined);
  }
  const harness = new LoopGuard();
  for(let n=0;n<10;n++) harness.observe([failure(n)]);
  expect(harness.stop).toBeUndefined();
});
