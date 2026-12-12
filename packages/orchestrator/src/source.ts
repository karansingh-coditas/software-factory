/**
 * Looking at a repository before a run starts: its name and branches, so the user can pick where the
 * work begins. Uses `git ls-remote` (no clone, none of the repository's code runs).
 */
import type { FactoryConfig } from "@factory/config";
import { listRemoteBranches } from "@factory/git";
import { credentialFor } from "./credentials.ts";

export interface SourceInfo {
  source: string;
  /** Repository name, e.g. "shop" for https://github.com/acme/shop.git or C:\code\shop. */
  name: string;
  /** Owner / organisation for hosted URLs ("acme"), when the URL has one. */
  owner?: string;
  defaultBranch: string | null;
  branches: string[];
  /** No commits yet: the run will bootstrap a new project. */
  empty: boolean;
}

export function sourceName(source: string): { name: string; owner?: string } {
  const parts = source.replace(/[\\/]+$/, "").replace(/\.git$/i, "").split(/[\\/:]+/).filter(Boolean);
  const name = parts.at(-1) ?? source;
  const hosted = /^(https?|ssh|git):\/\/|^[\w.-]+@[\w.-]+:/.test(source);
  const owner = hosted && parts.length >= 3 ? parts.at(-2) : undefined;
  return owner ? { name, owner } : { name };
}

export async function inspectSource(config: Pick<FactoryConfig, "homeDir" | "secretKey" | "git">, source: string): Promise<SourceInfo> {
  const auth = credentialFor(config, source);
  const { defaultBranch, branches } = await listRemoteBranches(source, auth);
  return { source, ...sourceName(source), defaultBranch, branches, empty: branches.length === 0 };
}
