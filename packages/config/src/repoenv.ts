/**
 * A repository's own .env, saved once per repository so runs can provide it to that repository's
 * installs, builds and tests (a clone never has it: .env files are not committed).
 *
 * Stored in <FACTORY_HOME>/repo-env.json, the content encrypted with AES-256-GCM under a key derived
 * (scrypt, per-file salt) from FACTORY_SECRET_KEY, bound to the repository key as associated data.
 * Variable NAMES are kept in clear (they are not secret) so the UI can show what is saved.
 */
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parse } from "dotenv";

/** Largest .env accepted (a .env is configuration, not data). */
export const REPO_ENV_MAX_BYTES = 64 * 1024;

interface StoredRepoEnv {
  key: string;
  names: string[];
  iv: string;
  tag: string;
  data: string;
  updatedAt: string;
}

interface RepoEnvFile {
  version: 1;
  salt: string;
  entries: StoredRepoEnv[];
}

export interface RepoEnvInfo {
  /** The repository this .env belongs to (see repoKey). */
  key: string;
  /** Variable names (values are never shown). */
  names: string[];
  updatedAt: string;
}

export class RepoEnvError extends Error {}

/**
 * One key per repository, however it is addressed: `git@host:org/repo.git`, `ssh://git@host/org/repo`
 * and `https://host/org/repo` are the same repository; local paths are absolute (case-insensitive on Windows).
 */
export function repoKey(source: string): string {
  const s = source.trim();
  const scp = /^[\w.-]+@([\w.-]+):(?!\/\/)(.+)$/.exec(s);
  let url: URL | undefined;
  if (scp) url = new URL(`https://${scp[1]}/${scp[2]}`);
  else if (/^(https?|ssh|git):\/\//i.test(s)) url = new URL(s);
  if (url) {
    const path = url.pathname.replace(/\/+$/, "").replace(/\.git$/i, "");
    return `https://${url.hostname.toLowerCase()}${path}`;
  }
  const local = resolve(s).replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? local.toLowerCase() : local;
}

/** Variables in a .env text; throws a RepoEnvError when it is not usable. */
export function parseRepoEnv(content: string): Record<string, string> {
  if (Buffer.byteLength(content, "utf8") > REPO_ENV_MAX_BYTES) throw new RepoEnvError(`The .env is larger than ${REPO_ENV_MAX_BYTES / 1024} KB`);
  const vars = parse(content);
  if (!Object.keys(vars).length) throw new RepoEnvError("No variables found: use KEY=value lines, as in a .env file");
  return vars;
}

export class RepoEnvStore {
  private readonly file: string;
  private readonly keys = new Map<string, Buffer>();

  constructor(homeDir: string, private readonly secret: string | undefined) {
    if (!secret || secret.length < 16) {
      throw new RepoEnvError("Set FACTORY_SECRET_KEY (at least 16 characters, e.g. `openssl rand -hex 32`) in .env to save repository .env files.");
    }
    this.file = join(homeDir, "repo-env.json");
  }

  private load(): RepoEnvFile {
    if (!existsSync(this.file)) return { version: 1, salt: randomBytes(16).toString("base64"), entries: [] };
    let s: RepoEnvFile;
    try {
      s = JSON.parse(readFileSync(this.file, "utf8")) as RepoEnvFile;
    } catch {
      throw new RepoEnvError(`${this.file} is not valid JSON`);
    }
    if (s.version !== 1) throw new RepoEnvError(`Unsupported version in ${this.file}`);
    return s;
  }

  private key(salt: string): Buffer {
    let k = this.keys.get(salt);
    if (!k) {
      k = scryptSync(this.secret!, Buffer.from(salt, "base64"), 32);
      this.keys.set(salt, k);
    }
    return k;
  }

  private save(s: RepoEnvFile) {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmp, JSON.stringify(s, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  /** Save (or replace) the .env for `source`. */
  set(source: string, content: string): RepoEnvInfo {
    const names = Object.keys(parseRepoEnv(content));
    const key = repoKey(source);
    const s = this.load();
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key(s.salt), iv);
    cipher.setAAD(Buffer.from(key, "utf8"));
    const data = Buffer.concat([cipher.update(content, "utf8"), cipher.final()]);
    const entry: StoredRepoEnv = { key, names, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64"), updatedAt: new Date().toISOString() };
    s.entries = [...s.entries.filter((e) => e.key !== key), entry];
    this.save(s);
    return { key, names, updatedAt: entry.updatedAt };
  }

  remove(source: string): boolean {
    const key = repoKey(source);
    const s = this.load();
    const before = s.entries.length;
    s.entries = s.entries.filter((e) => e.key !== key);
    if (s.entries.length !== before) this.save(s);
    return s.entries.length !== before;
  }

  /** What is saved for `source`, without decrypting anything. */
  info(source: string): RepoEnvInfo | undefined {
    const key = repoKey(source);
    const e = this.load().entries.find((x) => x.key === key);
    return e ? { key: e.key, names: e.names, updatedAt: e.updatedAt } : undefined;
  }

  list(): RepoEnvInfo[] {
    return this.load().entries.map(({ key, names, updatedAt }) => ({ key, names, updatedAt }));
  }

  /** The saved .env text for `source`, decrypted; undefined when none is saved. */
  get(source: string): string | undefined {
    const key = repoKey(source);
    const s = this.load();
    const e = s.entries.find((x) => x.key === key);
    if (!e) return undefined;
    try {
      const decipher = createDecipheriv("aes-256-gcm", this.key(s.salt), Buffer.from(e.iv, "base64"));
      decipher.setAAD(Buffer.from(key, "utf8"));
      decipher.setAuthTag(Buffer.from(e.tag, "base64"));
      return Buffer.concat([decipher.update(Buffer.from(e.data, "base64")), decipher.final()]).toString("utf8");
    } catch {
      throw new RepoEnvError(`Cannot decrypt the saved .env for ${key}: FACTORY_SECRET_KEY changed or the file was tampered with.`);
    }
  }
}
