/** `factory credentials …`, `factory audit` and `factory sandbox` (P6). */
import { createInterface } from "node:readline/promises";
import { CredentialStore, type FactoryConfig } from "@factory/config";
import { audit, defaultActor, readAudit } from "@factory/orchestrator";
import { detectContainerEngine } from "@factory/validation";

/** Read a secret from stdin without echoing it (falls back to a plain line when stdin is not a TTY). */
async function readSecret(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const c of process.stdin) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString("utf8").split(/\r?\n/)[0]!.trim();
  }
  process.stdout.write(prompt);
  const stdin = process.stdin;
  stdin.setRawMode(true);
  stdin.resume();
  let value = "";
  return new Promise((resolve, reject) => {
    const onData = (buf: Buffer) => {
      for (const ch of buf.toString("utf8")) {
        if (ch === "\r" || ch === "\n") {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off("data", onData);
          process.stdout.write("\n");
          return resolve(value.trim());
        }
        if (ch === "\u0003") {
          stdin.setRawMode(false);
          return reject(new Error("cancelled"));
        }
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

export async function cmdCredentials(config: FactoryConfig, args: string[], opts: { username?: string }): Promise<number> {
  const [sub, url] = args;
  const store = new CredentialStore(config.homeDir, config.secretKey);
  switch (sub) {
    case "add": {
      if (!url) throw new Error("usage: factory credentials add <https-url-prefix> --username <name>   (token is read from the prompt or stdin)");
      let username = opts.username;
      if (!username) {
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        username = (await rl.question("Username (for GitHub tokens any non-empty value works, e.g. x-access-token): ")).trim();
        rl.close();
      }
      const token = await readSecret("Token (input hidden): ");
      const c = store.add(url, username || "x-access-token", token);
      audit(config.homeDir, { action: "credential.add", detail: { prefix: c.prefix, username: c.username } });
      console.log(`🔐 Stored an encrypted token for ${c.prefix} (user ${c.username}). It is used only for clone/push of matching URLs.`);
      return 0;
    }
    case "remove": {
      if (!url) throw new Error("usage: factory credentials remove <https-url-prefix>");
      const removed = store.remove(url);
      if (removed) audit(config.homeDir, { action: "credential.remove", detail: { url } });
      console.log(removed ? `Removed the credential for ${url}.` : `No credential stored for ${url}.`);
      return removed ? 0 : 3;
    }
    case "list":
    case undefined: {
      const list = store.list();
      if (!list.length) console.log("No stored credentials. Add one: factory credentials add https://github.com/<org>/ --username x-access-token");
      for (const c of list) console.log(`  ${c.prefix}   user ${c.username}   added ${c.addedAt.slice(0, 10)}`);
      return 0;
    }
    default:
      throw new Error("usage: factory credentials [list | add <url> --username <u> | remove <url>]");
  }
}

export function cmdAudit(config: FactoryConfig, runRef: string | undefined, limit = 50): number {
  const entries = readAudit(config.homeDir, { ...(runRef ? { runId: runRef } : {}), limit });
  if (!entries.length) console.log("Audit log is empty.");
  for (const e of entries) console.log(`${e.at}  ${e.actor.padEnd(18)} ${e.action.padEnd(18)} ${e.runId ?? ""} ${e.detail ? JSON.stringify(e.detail) : ""}`);
  return 0;
}

export async function cmdSandbox(config: FactoryConfig): Promise<number> {
  const s = config.security;
  const engine = s.sandbox === "host" ? undefined : await detectContainerEngine(s.containerEngine);
  console.log(`sandbox mode:     ${s.sandbox}`);
  console.log(`container engine: ${engine ?? "none found"}`);
  console.log(`effective:        ${engine ? `${engine} containers (isolated)` : s.sandbox === "container" ? "REFUSES to run (no engine)" : "host (NOT isolated, hardened env)"}`);
  console.log(`untrusted repos:  ${engine ? "run isolated" : s.untrusted === "refuse" ? "refused unless trusted (--trust, local path or FACTORY_TRUSTED_SOURCES)" : "allowed on host (FACTORY_UNTRUSTED=allow)"}`);
  console.log(`trusted sources:  ${s.trustedSources.join(", ") || "(none)"}`);
  console.log(`limits:           ${s.cpus} CPUs, ${s.memory} memory, ${s.pidsLimit} processes`);
  console.log(`images:           ${Object.entries(s.images).map(([k, v]) => `${k}=${v}`).join(", ")}`);
  console.log(`git credentials:  ${config.secretKey ? "encrypted store enabled" : "FACTORY_SECRET_KEY not set (store disabled)"}`);
  console.log(`you are:          ${defaultActor()}`);
  return 0;
}
