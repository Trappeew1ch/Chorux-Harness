import { describe, expect, test } from "bun:test";
import {
  createSecretStore,
  FakeKeychainRunner,
  KEYCHAIN_ITEM_NOT_FOUND_EXIT_CODE,
  KeychainError,
  MacKeychainSecretStore,
  providerKeyAccount,
  PROVIDER_KEYCHAIN_SERVICE,
  type KeychainCommandResult,
  type KeychainCommandRunner,
} from "../src/index";

describe("macOS Keychain store", () => {
  test("CRUD uses service/account selectors and keeps secrets out of argv", async () => {
    const runner = new FakeKeychainRunner();
    const service = "com.chorux.test'service";
    const account = "provider:o'brien";
    const secret = "sk-quote\"'\\\n秘密";
    const store = new MacKeychainSecretStore({ service, runner, timeoutMs: 1234 });

    await store.set(account, secret);
    expect(runner.calls[0].args).toEqual(["-i"]);
    expect(runner.calls[0].timeoutMs).toBe(1234);
    expect(runner.calls[0].input).toContain(Buffer.from(secret, "utf8").toString("hex"));
    expect(runner.calls[0].input).not.toContain(secret);
    expect(JSON.stringify(runner.calls[0].args)).not.toContain(secret);
    expect(await store.get(account)).toBe(secret);

    runner.clearCalls();
    expect(await store.exists(account)).toBe(true);
    expect(runner.calls[0].input).not.toContain(" -w");
    expect(runner.calls[0].input).not.toContain(" -g");
    expect(await store.delete(account)).toBe(true);
    expect(await store.delete(account)).toBe(false);
    expect(await store.exists(account)).toBe(false);
    expect(await store.get(account)).toBeNull();
  });

  test("missing items are distinct from command failures and errors are sanitized", async () => {
    const runner = new FakeKeychainRunner();
    const store = new MacKeychainSecretStore({ runner });
    expect(await store.get("missing")).toBeNull();

    const leakingRunner: KeychainCommandRunner = {
      async run(): Promise<KeychainCommandResult> {
        return {
          stdout: new TextEncoder().encode("super-secret-value"),
          stderr: new TextEncoder().encode("super-secret-value"),
          exitCode: 1,
        };
      },
    };
    const failing = new MacKeychainSecretStore({ runner: leakingRunner });
    let message = "";
    try {
      await failing.get("account");
    } catch (error) {
      expect(error).toBeInstanceOf(KeychainError);
      message = (error as Error).message;
    }
    expect(message).toContain("security exit 1");
    expect(message).not.toContain("super-secret-value");

    const notFoundRunner: KeychainCommandRunner = {
      async run(): Promise<KeychainCommandResult> {
        return { stdout: new Uint8Array(), stderr: new Uint8Array(), exitCode: KEYCHAIN_ITEM_NOT_FOUND_EXIT_CODE };
      },
    };
    expect(await new MacKeychainSecretStore({ runner: notFoundRunner }).get("missing")).toBeNull();
  });

  test("validates before invoking the CLI", async () => {
    const runner = new FakeKeychainRunner();
    const store = new MacKeychainSecretStore({ runner });
    await expect(store.set("bad\naccount", "value")).rejects.toMatchObject({ code: "invalid-input" });
    runner.clearCalls();
    await expect(store.setMany([{ account: "same", value: "a" }, { account: "same", value: "b" }]))
      .rejects.toMatchObject({ code: "invalid-input" });
    expect(runner.calls).toHaveLength(0);
  });

  test("migration is dry-run capable, non-destructive by default, and supports overwrite", async () => {
    const runner = new FakeKeychainRunner();
    runner.seed("existing", "old");
    const store = new MacKeychainSecretStore({ runner });

    const preview = await store.migrate([
      { account: "new", value: "new-value" },
      { account: "existing", value: "replacement" },
    ], { dryRun: true });
    expect(preview).toEqual([
      { account: "new", status: "would-write" },
      { account: "existing", status: "skipped" },
    ]);
    expect(await store.get("new")).toBeNull();
    expect(await store.get("existing")).toBe("old");

    expect(await store.migrate([
      { account: "new", value: "new-value" },
      { account: "existing", value: "replacement" },
    ])).toEqual([
      { account: "new", status: "written" },
      { account: "existing", status: "skipped" },
    ]);
    expect(await store.get("existing")).toBe("old");

    expect(await store.migrateSecrets({ existing: "replacement" }, { overwrite: true }))
      .toEqual([{ account: "existing", status: "overwritten" }]);
    expect(await store.get("existing")).toBe("replacement");
  });

  test("batch writes and deletes report per-item failures without secrets", async () => {
    const runner = new FakeKeychainRunner();
    const store = new MacKeychainSecretStore({ runner });
    runner.failNext("add", 7);
    expect(await store.setMany([{ account: "first", value: "secret-one" }, { account: "second", value: "secret-two" }]))
      .toEqual([
        { account: "first", status: "failed", error: "command-failed" },
        { account: "second", status: "written" },
      ]);
    expect(await store.getMany(["second", "missing"])).toEqual(new Map([["second", "secret-two"], ["missing", null]]));
    expect(await store.deleteMany(["second", "missing"])).toEqual([
      { account: "second", status: "deleted" },
      { account: "missing", status: "not-found" },
    ]);
    expect(JSON.stringify(runner.calls)).not.toContain("secret-one");
    expect(JSON.stringify(runner.calls)).not.toContain("secret-two");
  });

  test("non-darwin factories return a typed unsupported store", async () => {
    const store = createSecretStore({ platform: "linux" });
    expect(store.platform).toBe("linux");
    await expect(store.get("provider")).rejects.toMatchObject({ code: "unsupported-platform" });
  });

  test("exports stable provider key naming", () => {
    expect(PROVIDER_KEYCHAIN_SERVICE).toBe("com.chorux.provider-keys");
    expect(providerKeyAccount("openai")).toBe("provider:openai");
    expect(() => providerKeyAccount("")).toThrow(KeychainError);
  });
});
