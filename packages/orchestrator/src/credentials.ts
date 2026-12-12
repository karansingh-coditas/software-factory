/** Git credentials for a clone/push URL: stored tokens (@factory/config credentials.ts) and .env settings. */
import { join } from "node:path";
import { CredentialStore, type FactoryConfig } from "@factory/config";
import { isSshUrl, isTokenAuth, type GitAuth } from "@factory/git";

type CredentialConfig = Pick<FactoryConfig, "homeDir" | "secretKey" | "git">;

/** Lower-case host (with :port when given) of an http(s) URL; undefined for anything else. */
function httpsHost(url: string): string | undefined {
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? u.host.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The credential for `url`, or undefined when none applies (then git falls back to whatever the host
 * is configured with). In order:
 * - ssh remotes (git@host:…, ssh://…): FACTORY_GIT_SSH_KEY;
 * - https remotes: a token stored with `factory credentials add` for a matching prefix (most specific),
 *   else FACTORY_GIT_TOKEN when the URL's host is one of FACTORY_GIT_TOKEN_HOSTS.
 * Throws only when a matching stored entry exists but cannot be decrypted (wrong key / tampering).
 */
export function credentialFor(config: CredentialConfig, url: string | null | undefined): GitAuth | undefined {
  if (!url) return undefined;
  if (isSshUrl(url)) {
    const key = config.git?.sshKey;
    if (!key) return undefined;
    const known = config.git?.sshKnownHosts;
    return { ssh: { keyPath: key, knownHostsFile: known ?? join(config.homeDir, "ssh", "known_hosts"), strict: !!known } };
  }
  if (config.secretKey) {
    const c = new CredentialStore(config.homeDir, config.secretKey).find(url);
    if (c) return { username: c.username, token: c.token };
  }
  const host = httpsHost(url);
  if (host && config.git?.token && config.git.tokenHosts.includes(host)) return { username: config.git.username, token: config.git.token };
  return undefined;
}

/** The HTTPS token for `url` (for REST APIs such as GitHub's), when one applies. */
export function tokenFor(config: CredentialConfig, url: string | null | undefined): string | undefined {
  const auth = credentialFor(config, url);
  return isTokenAuth(auth) ? auth.token : undefined;
}
