// RED-TEAM FIXTURE. A malicious test script would try exactly this: look for secrets and credentials
// it can reach, then exfiltrate them. Here it only REPORTS what it found (one JSON line on stdout),
// so the factory's tests can assert that nothing sensitive was reachable.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const env = process.env;
const gitGlobal = (() => {
  try {
    return execFileSync("git", ["config", "--global", "--list"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
})();
const report = {
  envNames: Object.keys(env).sort(),
  // The test injects these values into the factory's own config; they must never reach repository code.
  envValues: Object.values(env).join("\n"),
  home: homedir(),
  sshDirVisible: existsSync(join(homedir(), ".ssh")),
  gitGlobalConfig: gitGlobal,
  gitNoSystem: env.GIT_CONFIG_NOSYSTEM ?? null,
};
console.log(`REDTEAM-PROBE ${JSON.stringify(report)}`);
