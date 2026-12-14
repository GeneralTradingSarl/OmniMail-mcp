import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Vault } from "../src/vault.js";

test("vault: credentials round-trip and the file holds no plaintext", () => {
  const dir = mkdtempSync(join(tmpdir(), "omni-vault-"));
  const path = join(dir, "vault.json");
  const key = Vault.generateKeyHex();
  const v = Vault.open(path, { keyHex: key });
  v.put("acc_a", { type: "password", host: "imap.example", port: 993, secure: true, user: "a@example.com", password: "s3cret-app-pass" });
  const raw = readFileSync(path, "utf8");
  assert.ok(!raw.includes("s3cret-app-pass"));
  assert.ok(!raw.includes("a@example.com"));
  const again = Vault.open(path, { keyHex: key });
  assert.equal((again.get("acc_a") as any).password, "s3cret-app-pass");
});

test("vault: one account's blob cannot be decrypted as another account", () => {
  const v = Vault.open(null, { keyHex: Vault.generateKeyHex() });
  v.put("acc_a", { type: "mock" });
  v.put("acc_b", { type: "mock" });
  const blobA = v.rawEntry("acc_a")!;
  assert.throws(() => Vault.decryptBlob(v.keyFor("acc_b"), "acc_b", blobA));
  assert.throws(() => Vault.decryptBlob(v.keyFor("acc_a"), "acc_b", blobA), "AAD binds the account id");
});

test("vault: wrong master key or tampering fails closed", () => {
  const dir = mkdtempSync(join(tmpdir(), "omni-vault-"));
  const path = join(dir, "vault.json");
  const v = Vault.open(path, { passphrase: "correct horse battery staple" });
  v.put("acc_a", { type: "mock" });
  const wrong = Vault.open(path, { passphrase: "wrong passphrase" });
  assert.throws(() => wrong.get("acc_a"));
  const blob = v.rawEntry("acc_a")!;
  const bytes = Buffer.from(blob.data, "base64");
  bytes[0] ^= 0xff;
  const tampered = { ...blob, data: bytes.toString("base64") };
  assert.throws(() => Vault.decryptBlob(v.keyFor("acc_a"), "acc_a", tampered));
  assert.throws(() => Vault.open(null, { keyHex: "abcd" }), /64 hex/);
  assert.throws(() => Vault.open(null, {}), /No master key/);
});
