import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "@chorux/storage";
import {
  CredentialVault,
  EncryptedFileSecretStore,
  domainMatchesUrl,
  generateTotp,
  normalizeDomainRule,
  parseTotpSecret,
} from "../src/vault";

describe("TOTP & domain matching", () => {
  test("matches RFC 6238 SHA1 test vector and parses otpauth:// URIs", () => {
    // ASCII "12345678901234567890" -> Base32 GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ
    const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
    expect(generateTotp(secret, 59_000, 30, 8).code).toBe("94287082");
    expect(generateTotp(secret, 59_000, 30, 6).code).toBe("287082");

    const parsed = parseTotpSecret(`otpauth://totp/Instagram:user?secret=${secret}&issuer=Instagram`);
    expect(parsed).toBe(secret);
    expect(() => parseTotpSecret("not-valid-base32!@#")).toThrow();
  });

  test("domainMatchesUrl enforces exact/subdomain rules and rejects spoofs & non-HTTP", () => {
    expect(normalizeDomainRule("https://www.Instagram.com/login")).toBe("www.instagram.com");
    expect(normalizeDomainRule("*.threads.net")).toBe("threads.net");

    expect(domainMatchesUrl(["instagram.com"], "https://instagram.com/accounts/login")).toBe(true);
    expect(domainMatchesUrl(["instagram.com"], "https://www.instagram.com/")).toBe(true);
    expect(domainMatchesUrl(["instagram.com"], "https://evil-instagram.com/")).toBe(false);
    expect(domainMatchesUrl(["instagram.com"], "http://127.0.0.1:4317/")).toBe(false);
    expect(domainMatchesUrl(["instagram.com"], "file:///etc/passwd")).toBe(false);
    expect(domainMatchesUrl(["localhost"], "http://localhost:3000/login")).toBe(true);
  });
});

describe("EncryptedFileSecretStore & CredentialVault", () => {
  test("encrypts secrets at rest and supports CRUD + domain-locked resolveField", async () => {
    const dir = mkdtempSync(join(tmpdir(), "chorux-vault-test-"));
    const storage = new Storage(":memory:");
    try {
      const secrets = new EncryptedFileSecretStore(dir);
      const vault = new CredentialVault({ store: storage, secrets });

      const created = await vault.save({
        label: "Brand IG",
        domains: ["instagram.com", "threads.net"],
        username: "brand@example.com",
        password: "super-secret-password-123",
        totpSecret: "JBSWY3DPEHPK3PXP",
        notes: "Main account",
      });

      expect(created.hasPassword).toBe(true);
      expect(created.hasTotp).toBe(true);
      expect(created.domains).toEqual(["instagram.com", "threads.net"]);
      expect(JSON.stringify(created)).not.toContain("super-secret-password-123");
      expect(JSON.stringify(created)).not.toContain("JBSWY3DPEHPK3PXP");

      // Encrypted on disk — plaintext secret must not appear in vault.enc
      const rawEnc = readFileSync(join(dir, "vault.enc"), "utf8");
      expect(rawEnc).not.toContain("super-secret-password-123");
      expect(rawEnc).not.toContain("JBSWY3DPEHPK3PXP");

      // Updating label/username preserves existing secrets when omitted
      const updated = await vault.save({
        id: created.id,
        label: "Brand IG Updated",
        domains: ["instagram.com"],
        username: "brand2@example.com",
      });
      expect(updated.label).toBe("Brand IG Updated");
      expect(updated.hasPassword).toBe(true);
      expect(updated.hasTotp).toBe(true);

      // Domain matching
      expect(vault.findForUrl("https://www.instagram.com/")).toHaveLength(1);
      expect(vault.findForUrl("https://evil-instagram.com/")).toHaveLength(0);

      // Resolve allowed vs disallowed
      const denied = await vault.resolveField(created.id, "password", "https://evil-instagram.com/login");
      expect(denied.ok).toBe(false);

      const pw = await vault.resolveField(created.id, "password", "https://www.instagram.com/login");
      expect(pw).toEqual({ ok: true, value: "super-secret-password-123", label: "Brand IG Updated" });

      const user = await vault.resolveField(created.id, "username", "https://instagram.com/");
      expect(user).toEqual({ ok: true, value: "brand2@example.com", label: "Brand IG Updated" });

      const totp = await vault.resolveField(created.id, "totp", "https://instagram.com/");
      expect(totp.ok).toBe(true);
      if (totp.ok) expect(totp.value).toMatch(/^\d{6}$/);

      // Clear TOTP and verify deletion
      const cleared = await vault.save({
        id: created.id,
        label: "Brand IG Updated",
        domains: ["instagram.com"],
        username: "brand2@example.com",
        clearTotp: true,
      });
      expect(cleared.hasPassword).toBe(true);
      expect(cleared.hasTotp).toBe(false);

      expect(await vault.delete(created.id)).toBe(true);
      expect(vault.list()).toHaveLength(0);
    } finally {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
