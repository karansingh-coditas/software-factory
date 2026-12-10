/**
 * Commit composition (BLUEPRINT §11.4): build each planned commit's tree from snapshot blobs, chain the
 * commits on the base, verify the last tree equals the reviewed tree, then move the factory branch.
 *
 * File content at commit i:
 *   - if no later commit touches the file → its final (reviewed) version;
 *   - otherwise → its version at the end of the latest commit <= i that touched it.
 */
import { buildTree, commitTree, entryAt, moveFactoryBranch, treeOf, type TreeEntry } from "@factory/git";
import { deriveGroups, type CommitPlan, type Group } from "./commitplan.ts";
import type { RunState } from "./state.ts";

export function renderMessage(subject: string, body: string, runId: string): string {
  return `${subject.trim()}\n\n${body.trim() ? `${body.trim()}\n\n` : ""}Factory-Run: ${runId}\n`;
}

export async function composeCommits(state: RunState, plan: CommitPlan): Promise<string[]> {
  const ws = state.workspaceDir;
  const groups: Group[] = await deriveGroups(state, plan.commits.map((c) => c.unitIds));
  const lastIndex = new Map<string, number>();
  groups.forEach((g, i) => g.files.forEach((f) => lastIndex.set(f, i)));

  const baseTree = await treeOf(ws, state.baseSha);
  const changes = new Map<string, TreeEntry | null>();
  const shas: string[] = [];
  let parent = state.baseSha;

  for (let i = 0; i < groups.length; i++) {
    const g = groups[i]!;
    for (const f of g.files) {
      const source = lastIndex.get(f) === i ? state.finalSnapshot : g.snapshot;
      changes.set(f, await entryAt(ws, source, f));
    }
    const tree = await buildTree(ws, baseTree, changes);
    const c = plan.commits[i]!;
    parent = await commitTree(ws, tree, parent, renderMessage(c.subject, c.body, state.runId), state.identity);
    shas.push(parent);
  }

  const finalTree = await treeOf(ws, parent);
  if (finalTree !== state.finalTreeSha) {
    throw new Error(`Composed tree ${finalTree} differs from the reviewed tree ${state.finalTreeSha}; refusing to commit.`);
  }
  await moveFactoryBranch(ws, state.branch, parent, state.defaultBranch);
  return shas;
}
