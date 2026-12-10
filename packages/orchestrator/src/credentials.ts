/** Looking up stored Git credentials for a clone/push URL (see @factory/config credentials.ts). */
import { CredentialStore, type FactoryConfig } from "@factory/config";
import type { GitAuth } from "@factory/git";

/**
 * The stored token for `url`, or undefined when none applies (no FACTORY_SECRET_KEY, no matching
 * entry, ssh/local source). Then git falls back to whatever the host is configured with.
 * Throws only when a matching entry exists but cannot be decrypted (wrong key / tampering).
 */
export function credentialFor(config: Pick<FactoryConfig, "homeDir" | "secretKey">, url: string | null | undefined): GitAuth | undefined {
  if (!url || !config.secretKey) return undefined;
  const c = new CredentialStore(config.homeDir, config.secretKey).find(url);
  return c ? { username: c.username, token: c.token } : undefined;
}
