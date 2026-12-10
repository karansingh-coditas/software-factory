/**
 * Encrypted Git credentials (BLUEPRINT §14.1).
 *
 * Tokens live in <FACTORY_HOME>/credentials.json, each encrypted with AES-256-GCM under a key derived
 * (scrypt, per-file salt) from FACTORY_SECRET_KEY. The entry's URL prefix and username are bound as
 * associated data, so an entry cannot be moved to another host without failing authentication.
 * Tokens are only ever decrypted in memory, handed to git through GIT_ASKPASS for one clone/push,
 * and never written to .git/config, remote URLs, the workspace, prompts or logs.
 */
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

interface StoredEntry {
  /** URL prefix this token is for, e.g. "https://github.com/my-org/". */
  prefix: string;
  username: string;
  iv: string;
  tag: string;
  data: string;
  addedAt: string;
}

interface StoreFile {
  version: 1;
  salt: string;
  entries: StoredEntry[];
}

export interface GitCredential {
  prefix: string;
  username: string;
  token: string;
}

export class CredentialError extends Error {}

export function credentialsPath(homeDir: string): string {
  return join(homeDir, "credentials.json");
}

/** Normalise a URL prefix: lower-case scheme+host, no credentials, no trailing ".git". */
export function normalizePrefix(url: string): string {
  const u = new URL(url.trim());
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new CredentialError("Only http(s) URLs can carry token credentials (use SSH keys for ssh:// remotes).");
  if (u.username || u.password) throw new CredentialError("Do not put credentials in the URL.");
  const path = u.pathname.replace(/\.git$/, "");
  return `${u.protocol}//${u.host.toLowerCase()}${path === "/" ? "/" : path}`;
}

function aad(e: { prefix: string; username: string }) {
  return Buffer.from(`${e.prefix}\n${e.username}`, "utf8");
}

export class CredentialStore {
  private readonly file: string;
  private readonly secret: string;

  constructor(homeDir: string, secretKey: string | undefined) {
    if (!secretKey || secretKey.length < 16) {
      throw new CredentialError("Set FACTORY_SECRET_KEY (at least 16 characters, e.g. `openssl rand -hex 32`) in .env to store Git credentials.");
    }
    this.file = credentialsPath(homeDir);
    this.secret = secretKey;
  }

  private load(): StoreFile {
    if (!existsSync(this.file)) return { version: 1, salt: randomBytes(16).toString("base64"), entries: [] };
    const s = JSON.parse(readFileSync(this.file, "utf8")) as StoreFile;
    if (s.version !== 1) throw new CredentialError(`Unsupported credentials file version in ${this.file}`);
    return s;
  }

  private key(salt: string): Buffer {
    return scryptSync(this.secret, Buffer.from(salt, "base64"), 32);
  }

  private save(s: StoreFile) {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(s, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  add(url: string, username: string, token: string): GitCredential {
    if (!token.trim()) throw new CredentialError("Empty token");
    const prefix = normalizePrefix(url);
    const s = this.load();
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key(s.salt), iv);
    cipher.setAAD(aad({ prefix, username }));
    const data = Buffer.concat([cipher.update(token.trim(), "utf8"), cipher.final()]);
    const entry: StoredEntry = { prefix, username, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64"), addedAt: new Date().toISOString() };
    s.entries = [...s.entries.filter((e) => e.prefix !== prefix), entry];
    this.save(s);
    return { prefix, username, token: token.trim() };
  }

  remove(url: string): boolean {
    const prefix = normalizePrefix(url);
    const s = this.load();
    const before = s.entries.length;
    s.entries = s.entries.filter((e) => e.prefix !== prefix);
    if (s.entries.length !== before) this.save(s);
    return s.entries.length !== before;
  }

  /** Entries without their tokens. */
  list(): { prefix: string; username: string; addedAt: string }[] {
    return this.load().entries.map(({ prefix, username, addedAt }) => ({ prefix, username, addedAt }));
  }

  /** The credential with the longest prefix matching `url`, decrypted; undefined when none matches. */
  find(url: string): GitCredential | undefined {
    let target: string;
    try {
      target = normalizePrefix(url);
    } catch {
      return undefined; // ssh remotes, local paths: no token credentials
    }
    const s = this.load();
    const matches = s.entries.filter((e) => target === e.prefix || target.startsWith(e.prefix.endsWith("/") ? e.prefix : `${e.prefix}/`));
    const best = matches.sort((a, b) => b.prefix.length - a.prefix.length)[0];
    if (!best) return undefined;
    try {
      const decipher = createDecipheriv("aes-256-gcm", this.key(s.salt), Buffer.from(best.iv, "base64"));
      decipher.setAAD(aad(best));
      decipher.setAuthTag(Buffer.from(best.tag, "base64"));
      const token = Buffer.concat([decipher.update(Buffer.from(best.data, "base64")), decipher.final()]).toString("utf8");
      return { prefix: best.prefix, username: best.username, token };
    } catch {
      throw new CredentialError(`Cannot decrypt the credential for ${best.prefix}: FACTORY_SECRET_KEY changed or the file was tampered with.`);
    }
  }
}
