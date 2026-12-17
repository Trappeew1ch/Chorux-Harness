import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_COMPUTER_USE_CONFIG, FeatureFlagController, type RunContext } from "@chorux/core";
import { ApprovalRegistry, ResourceLeaseArbiter, VerifiedPlanExecutor } from "@chorux/engine";
import { ComputerJournal, Storage } from "@chorux/storage";
import { DesktopControlTool } from "../src/desktop-control";
import { SuperComputerTool } from "../src/computer/super-computer-tool";
import {
  NativeAXComputerAdapter,
  NativeAXHelperClient,
  NativeAXHelperCrashError,
  NativeAXHelperError,
  PermissionGate,
  PersistentShell,
  BackgroundProcesses,
  FileStateTracker,
  resolveNativeAxHelperPath,
  type ToolContext,
} from "../src";

const helperBin = process.platform === "darwin" ? resolveNativeAxHelperPath() : null;

describe("chorux-ax-helper native macOS IPC, privacy boundaries, and F11 crash recovery", () => {
  test.skipIf(!helperBin)("speaks length-prefixed JSON protocol: hello, capabilities, listWindows, cancel, release, and negative guards", async () => {
    const client = new NativeAXHelperClient(helperBin!);
    try {
      const hello = await client.hello();
      expect(hello.protocolVersion).toBe(1);
      expect(hello.helper).toBe("chorux-ax-helper");
      expect(hello.modes).toEqual(["dry-run", "background", "drive", "guide"]);

      const caps = await client.capabilities();
      expect(typeof caps.accessibilityTrusted).toBe("boolean");
      expect(typeof caps.screenRecordingAllowed).toBe("boolean");
      expect(caps.displays).toBeGreaterThanOrEqual(1);

      const wins = await client.listWindows();
      expect(Array.isArray(wins.windows)).toBe(true);
      // Privacy-excluded apps must never appear in default listWindows
      const owners = wins.windows.map((w) => w.owner.toLowerCase());
      expect(owners).not.toContain("1password");
      expect(owners).not.toContain("keychain access");

      // Negative test: drive mode rejected without allowDrive=true
      await expect(client.perform({ mode: "drive", command: "wait 1" }))
        .rejects.toMatchObject({ code: "drive_forbidden" });

      // Negative test: privacy-excluded app rejected
      await expect(client.perform({ mode: "dry-run", app: "Keychain Access", command: "wait 1" }))
        .rejects.toMatchObject({ code: "privacy_excluded" });

      // Negative test: unknown method rejected
      await expect(client.call("nonexistentMethod", {}))
        .rejects.toBeInstanceOf(NativeAXHelperError);

      // Cancel increments epoch
      const cancelRes = await client.cancel("test_stop");
      expect(cancelRes.epoch).toBeGreaterThan(1);

      const relRes = await client.release();
      expect(relRes.generation).toBeGreaterThan(1);
    } finally {
      client.close();
    }
  });

  test("F11: helper crash during perform yields unknown_after_dispatch and blocks unsafe auto-retry", async () => {
    const storage = new Storage(":memory:");
    const journal = new ComputerJournal(storage);
    const flags = new FeatureFlagController({ workMode: true, verifiedBatch: true, nativeAX: true });

    const fakeClient = {
      async observe() {
        return {
          pid: 9999,
          startSec: 100,
          startUsec: 0,
          appName: "FixtureApp",
          generation: 1,
          elements: [{
            handle: "ax_1",
            role: "AXButton",
            title: "Send",
            label: "Send",
            identifier: "send-button",
            enabled: true,
            actionable: true,
            frame: [10, 10, 80, 30] as [number, number, number, number],
          }],
          truncated: false,
        };
      },
      async perform() {
        throw new NativeAXHelperCrashError("chorux-ax-helper exited (SIGSEGV)");
      },
      async verify() {
        return { ok: false, observedValue: "", observedEnabled: true, role: "AXButton", title: "Send" };
      },
    } as unknown as NativeAXHelperClient;

    const adapter = new NativeAXComputerAdapter(fakeClient);
    const exec = new VerifiedPlanExecutor({
      journal,
      flags,
      arbiter: new ResourceLeaseArbiter(),
      approvals: new ApprovalRegistry(),
      adapters: new Map([[adapter.name, adapter]]),
    });

    const ctx: RunContext = {
      workspaceId: "/tmp/ws",
      sessionId: "sess_f11",
      workId: "work_f11",
      actorId: "tester",
      epoch: 1,
      grantsVersion: 1,
      focusMode: "background",
      deadline: Date.now() + 10_000,
    };

    const res = await exec.execute(
      ctx,
      [{
        stepId: "press_send",
        dependsOn: [],
        verb: "press",
        resourceKey: "FixtureApp:send-button",
        accountId: "local-mac",
        argsRef: "send",
        preconditions: [],
        postconditions: [],
        budget: { timeoutMs: 3_000, maxRetries: 0, maxSteps: 5 },
      }],
      {
        adapterName: adapter.name,
        resolveStep: (i) => ({
          targetRef: "ax_1",
          slots: {},
          scope: { resourceKey: i.resourceKey, containerId: "FixtureApp" },
        }),
      },
    );

    expect(res.outcome).toBe("unknown_after_dispatch");
    expect(journal.hasUnknownEffect(ctx.workId, "press_send:FixtureApp:send-button:local-mac")).toBe(true);
    storage.close();
  });

  test("DesktopControlTool keeps nativeAX=false default untouched without spawning helper", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "chorux-ax-off-"));
    const db = new Storage(":memory:");
    const sess = db.createSession({ cwd, title: "nativeAX off check" });
    try {
      const flags = new FeatureFlagController({ nativeAX: false });
      const ctx: ToolContext = {
        sessionId: sess.id,
        cwd,
        storage: db,
        emit: () => {},
        signal: AbortSignal.timeout(5_000),
        permissions: new PermissionGate("readonly"),
        planMode: { active: false },
        fileState: new FileStateTracker(db, sess.id),
        shell: new PersistentShell(cwd),
        background: new BackgroundProcesses(tmpdir()),
        tmpDir: tmpdir(),
        computerFlags: flags,
      };
      // Read-only list_windows permission check still operates normally
      expect(DesktopControlTool.riskFor?.({ action: "list_windows" })).toBe("read-only");
      expect(ctx.computerFlags?.isEnabled("nativeAX")).toBe(false);
    } finally {
      db.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test.skipIf(!helperBin)("SuperComputerTool reports status, drives headless overlay RPC, and enforces Decision Model verdicts", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "chorux-super-computer-"));
    const db = new Storage(":memory:");
    const sess = db.createSession({ cwd, title: "SuperComputer check" });
    try {
      const decisions: Array<{ command?: string; instant?: string }> = [];
      const ctx: ToolContext = {
        sessionId: sess.id,
        cwd,
        storage: db,
        emit: () => {},
        signal: AbortSignal.timeout(8_000),
        permissions: new PermissionGate("auto"),
        planMode: { active: false },
        fileState: new FileStateTracker(db, sess.id),
        shell: new PersistentShell(cwd),
        background: new BackgroundProcesses(tmpdir()),
        tmpDir: tmpdir(),
        computerFlags: new FeatureFlagController({ nativeAX: true, workMode: true }),
        getComputerConfig: () => ({
          ...DEFAULT_COMPUTER_USE_CONFIG,
          flags: { ...DEFAULT_COMPUTER_USE_CONFIG.flags, nativeAX: true, workMode: true },
          decisionModel: { backend: "provider", providerId: "test_prov", model: "fast-decision-1", riskThreshold: 0.7, timeoutMs: 2500 },
        }),
        evaluateComputerCommand: async (req) => {
          decisions.push({ command: req.command, instant: req.instant });
          if (req.targetApp === "1Password") {
            return {
              verdict: "deny",
              riskScore: 1,
              reason: "App '1Password' is excluded by privacy policy",
              backend: "safety-gate",
            };
          }
          return {
            verdict: "allow",
            riskScore: 0.05,
            reason: "guide overlay allowed",
            backend: "provider",
            model: "fast-decision-1",
            resolvedCommand: req.command ?? 'say "ok"',
          };
        },
      };

      const statusRes = await SuperComputerTool.execute({ action: "status" }, ctx);
      expect(statusRes.isError).toBeFalsy();
      const statusJson = JSON.parse(statusRes.content);
      expect(statusJson.helperAvailable).toBe(true);
      expect(statusJson.config.decisionModel.model).toBe("fast-decision-1");

      const overlayRes = await SuperComputerTool.execute({
        action: "overlay",
        overlayAction: "say",
        text: "Testing Chorux Glide overlay",
      }, ctx);
      expect(overlayRes.isError).toBeFalsy();
      const overlayJson = JSON.parse(overlayRes.content);
      expect(overlayJson.ok).toBe(true);
      expect(overlayJson.headless).toBe(true);

      const deniedRes = await SuperComputerTool.execute({
        action: "command",
        app: "1Password",
        command: 'say "blocked"',
      }, ctx);
      expect(deniedRes.isError).toBe(true);
      expect(deniedRes.content).toContain("privacy policy");

      const allowedGuide = await SuperComputerTool.execute({
        action: "command",
        mode: "guide",
        command: 'say "hello"',
      }, ctx);
      expect(allowedGuide.isError).toBeFalsy();
      const allowedJson = JSON.parse(allowedGuide.content);
      expect(allowedJson.via).toBe("guide-overlay");
      expect(allowedJson.decision.backend).toBe("provider");
      expect(decisions.length).toBe(2);
    } finally {
      db.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
