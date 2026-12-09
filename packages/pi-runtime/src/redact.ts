/** Secret redaction for anything leaving a tool or entering logs (BLUEPRINT §14.1). */

const PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/g, // OpenAI-style keys
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{40,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{20,}\b/g, // GitLab
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS access key id
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, // Slack
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(eyJ[A-Za-z0-9_-]{10,}\.){2}[A-Za-z0-9_-]{10,}\b/g, // JWTs
];

export const REDACTED = "[REDACTED]";

/**
 * Replace known secret values (exact) and well-known token shapes.
 * Exact values shorter than 8 chars are ignored to avoid shredding ordinary text.
 */
export function redact(text: string, knownSecrets: readonly string[] = []): string {
  let out = text;
  for (const s of knownSecrets) {
    if (s && s.length >= 8) out = out.split(s).join(REDACTED);
  }
  for (const p of PATTERNS) out = out.replace(p, REDACTED);
  return out;
}
