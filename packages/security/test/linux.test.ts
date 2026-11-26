import { describe, expect, test } from "bun:test";
import {
  BubblewrapAdapter,
  createSandboxAdapter,
  landlockStatus,
  runSandboxCommand,
  type PreparedSandboxCommand,
  type SandboxExecution,
} from "../src/index";

const linuxOptions = {
  platform: "linux" as const,
  realpath: (path: string) => path,
  isDirectory: () => true,
  pathExists: () => true,
  bubblewrapAvailable: () => true,
};

describe("Linux bubblewrap adapter", () => {
  test("bounds writes, denies network by default, and preserves filtered env", () => {
    const adapter = new BubblewrapAdapter(linuxOptions);
    const result = adapter.prepare(["printf", "ok"], {
      projectRoot: "/work/project",
      tempDirs: ["/tmp/chorux"],
      readOnlyPaths: ["/opt/runtime"],
      env: { PATH: "/usr/bin:/bin", SECRET_TOKEN: "not-forwarded" },
    }) as PreparedSandboxCommand;

    expect(result.supported).toBe(true);
    expect(result.backend).toBe("bubblewrap");
    expect(result.argv).toContain("--unshare-net");
    expect(result.argv).toContain("--bind");
    expect(result.argv).toContain("/work/project");
    expect(result.argv).toContain("/tmp/chorux");
    expect(result.argv).toContain("--ro-bind");
    expect(result.argv).toContain("/opt/runtime");
    expect(result.argv).not.toContain("/");
    expect(result.argv).not.toContain("--setenv");
    expect(result.env).toEqual({ PATH: "/usr/bin:/bin" });
    expect(result.argv.at(-2)).toBe("printf");
    expect(result.argv.at(-1)).toBe("ok");
  });

  test("network opt-in removes the network namespace", () => {
    const adapter = new BubblewrapAdapter(linuxOptions);
    const result = adapter.prepare("true", { projectRoot: "/work/project", allowNetwork: true }) as PreparedSandboxCommand;
    expect(result.argv).not.toContain("--unshare-net");
  });

  test("missing bubblewrap returns a typed fail-closed result", () => {
    const adapter = new BubblewrapAdapter({ ...linuxOptions, bubblewrapAvailable: () => false });
    expect(adapter.prepare("true", { projectRoot: "/work/project" })).toMatchObject({
      supported: false,
      backend: "unsupported",
      platform: "linux",
      code: "bubblewrap-unavailable",
    });
  });

  test("unsupported platforms and native Landlock are explicitly typed", () => {
    expect(createSandboxAdapter({ platform: "win32" }).prepare("true", { projectRoot: "/work/project" }))
      .toMatchObject({ supported: false, code: "unsupported-platform", platform: "win32" });
    expect(landlockStatus()).toMatchObject({ supported: false, backend: "landlock", code: "landlock-unavailable" });
  });
});

describe("sandbox runner integration", () => {
  test("does not invoke a runner for unsupported preparations", async () => {
    const unsupported = createSandboxAdapter({ platform: "win32" }).prepare("true", { projectRoot: "/work/project" });
    if (unsupported.supported) throw new Error("Expected unsupported preparation");
    let called = false;
    const result = await runSandboxCommand(unsupported, {
      runner: async (): Promise<SandboxExecution> => {
        called = true;
        throw new Error("must not run");
      },
    });
    expect(called).toBe(false);
    expect(result).toEqual(unsupported);
  });

  test("accepts an injected process runner for later Bash integration", async () => {
    const preparation = new BubblewrapAdapter(linuxOptions).prepare("true", { projectRoot: "/work/project" }) as PreparedSandboxCommand;
    const execution: SandboxExecution = {
      supported: true, backend: "bubblewrap", stdout: "ok\n", stderr: "", exitCode: 0, signal: null, timedOut: false,
    };
    let observed: PreparedSandboxCommand | undefined;
    const result = await runSandboxCommand(preparation, {
      timeoutMs: 50,
      runner: async (command): Promise<SandboxExecution> => {
        observed = command as PreparedSandboxCommand;
        return execution;
      },
    });
    expect(observed).toBe(preparation);
    expect(result).toBe(execution);
  });
});
