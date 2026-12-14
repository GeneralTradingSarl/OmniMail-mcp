import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, scryptSync } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Encrypted credential vault.
 *
 * - One JSON file, each account's secret stored as its own AES-256-GCM blob.
 * - Each account gets its own key, derived with HKDF from the master key and the
 *   account id, and the account id is bound as additional authenticated data.
 *   A blob copied under another account id fails to decrypt.
 * - The master key comes from OMNIMAIL_MASTER_KEY (hex, 32 bytes) or a passphrase
 *   (scrypt-derived). It is never written to disk by OmniMail.
 * - Nothing in this module is reachable from MCP tools: tools receive adapters,
 *   never credentials.
 */

export type Credential =
  | { type: "oauth"; provider: "gmail" | "graph"; clientId: string; clientSecret?: string; refreshToken: string; accessToken?: string; expiresAt?: number; scopes: string[] }
  | { type: "password"; host: string; port: number; secure: boolean; user: string; password: string; smtpHost?: string; smtpPort?: number }
  | { type: "mock" };

interface Blob { iv: string; tag: string; data: string; v: 1 }
interface VaultFile { version: 1; salt: string; entries: Record<string, Blob> }

export class Vault {
  private masterKey: Buffer;
  private file: VaultFile;

  private constructor(private path: string | null, masterKey: Buffer, file: VaultFile) {
    this.masterKey = masterKey;
    this.file = file;
  }

  /** Open (or create) a vault. Use either a 32-byte hex key or a passphrase. */
  static open(path: string | null, secret: { keyHex?: string; passphrase?: string }): Vault {
    let file: VaultFile;
    if (path && existsSync(path)) file = JSON.parse(readFileSync(path, "utf8"));
    else file = { version: 1, salt: randomBytes(16).toString("hex"), entries: {} };

    let key: Buffer;
    if (secret.keyHex) {
      key = Buffer.from(secret.keyHex, "hex");
      if (key.length !== 32) throw new Error("OMNIMAIL_MASTER_KEY must be 64 hex characters (32 bytes).");
    } else if (secret.passphrase) {
      key = scryptSync(secret.passphrase, Buffer.from(file.salt, "hex"), 32, { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
    } else {
      throw new Error("No master key: set OMNIMAIL_MASTER_KEY or OMNIMAIL_PASSPHRASE.");
    }
    const v = new Vault(path, key, file);
    v.persist();
    return v;
  }

  static generateKeyHex(): string {
    return randomBytes(32).toString("hex");
  }

  private accountKey(accountId: string): Buffer {
    return Buffer.from(hkdfSync("sha256", this.masterKey, Buffer.from(this.file.salt, "hex"), `omnimail:account:${accountId}`, 32));
  }

  put(accountId: string, cred: Credential) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.accountKey(accountId), iv);
    cipher.setAAD(Buffer.from(accountId));
    const data = Buffer.concat([cipher.update(JSON.stringify(cred), "utf8"), cipher.final()]);
    this.file.entries[accountId] = { v: 1, iv: iv.toString("hex"), tag: cipher.getAuthTag().toString("hex"), data: data.toString("base64") };
    this.persist();
  }

  get(accountId: string): Credential {
    const b = this.file.entries[accountId];
    if (!b) throw new Error(`No credentials stored for account ${accountId}.`);
    return Vault.decryptBlob(this.accountKey(accountId), accountId, b);
  }

  /** Exposed for tests: try to decrypt a blob as if it belonged to another account. */
  static decryptBlob(key: Buffer, accountId: string, b: Blob): Credential {
    const d = createDecipheriv("aes-256-gcm", key, Buffer.from(b.iv, "hex"));
    d.setAAD(Buffer.from(accountId));
    d.setAuthTag(Buffer.from(b.tag, "hex"));
    const out = Buffer.concat([d.update(Buffer.from(b.data, "base64")), d.final()]);
    return JSON.parse(out.toString("utf8"));
  }

  rawEntry(accountId: string): Blob | undefined {
    return this.file.entries[accountId];
  }

  keyFor(accountId: string): Buffer {
    return this.accountKey(accountId);
  }

  has(accountId: string): boolean {
    return accountId in this.file.entries;
  }

  delete(accountId: string) {
    delete this.file.entries[accountId];
    this.persist();
  }

  private persist() {
    if (!this.path) return;
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.file, null, 2), { mode: 0o600 });
    renameSync(tmp, this.path);
  }
}
