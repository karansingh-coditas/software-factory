/**
 * BOOTSTRAPPING (BLUEPRINT §3): an empty repository gets a starting point before the normal pipeline.
 *
 *   1. Architect chooses a template from the catalog (scaffold.ts); if the user named no stack and the
 *      choice is open, the user decides (needs_input with a decision question).
 *   2. A factory-made root commit with an EMPTY tree becomes the base; the factory/ branch starts there
 *      (nothing is created on the default branch).
 *   3. Template files are written, or the official generator runs in the sandbox.
 * The caller then installs and runs the scaffold's checks: it must pass them before any task work, and
 * it becomes unit U0 (its own commit in the plan).
 */
import { join } from "node:path";
import { architectSpec, renderArchitectPrompt, type StackDecision } from "@factory/agents";
import type { HumanQuestion } from "@factory/core";
import { createRootCommit, createWorkingBranch, factoryBranchName } from "@factory/git";
import { passed, runCommand } from "@factory/validation";
import { throwIfCancelled, type RunContext } from "./context.ts";
import { ANSWERS_HEADING } from "./followup.ts";
import { projectNames, templateById, TEMPLATES, writeTemplate, type Template } from "./scaffold.ts";

export type BootstrapOutcome =
  | { kind: "ready"; decision: StackDecision; template: Template; rootSha: string; branch: string }
  | { kind: "needs_input"; question: HumanQuestion }
  | { kind: "failed"; error: string };

export async function bootstrapEmptyRepo(ctx: RunContext, defaultBranch: string | null): Promise<BootstrapOutcome> {
  const { opts, ws } = ctx;
  ctx.emit({ type: "stage", stage: "bootstrap", status: "start", detail: "empty repository: choosing a starting point" });
  const out = await ctx.agent(architectSpec(TEMPLATES.map(({ id, label, description }) => ({ id, label, description }))), renderArchitectPrompt(opts.task));
  if (!out.ok) return { kind: "failed", error: `Architect produced no stack decision (${out.reason}${out.error ? `: ${out.error}` : ""})` };
  const decision = out.value;
  ctx.save("stack_decision.json", decision);

  // Open choice and nobody decided yet: ask (once — answers come back appended to the task).
  const answered = opts.task.includes(ANSWERS_HEADING);
  if (!decision.stackSpecifiedByUser && decision.alternatives.length && !answered) {
    const chosen = templateById(decision.template)!;
    const options = [
      { id: chosen.id, label: chosen.label, tradeoffs: decision.rationale },
      ...decision.alternatives.map((a) => ({ id: a.template, label: templateById(a.template)?.label ?? a.template, tradeoffs: a.why })),
    ].slice(0, 3);
    ctx.emit({ type: "stage", stage: "bootstrap", status: "done", detail: "stack choice needs your decision" });
    return {
      kind: "needs_input",
      question: {
        id: "Q-stack",
        kind: "decision",
        context: "The repository is empty and the task does not say which language or framework to use.",
        question: "What kind of project should the factory start?",
        options,
        recommendedOptionId: chosen.id,
        blocking: true,
      },
    };
  }

  const template = templateById(decision.template)!;
  const { name, pkg } = projectNames(decision.projectName);
  const rootSha = await createRootCommit(ws, "Initial empty commit", ctx.identity);
  const branch = await createWorkingBranch(ws, factoryBranchName("new_project", name), defaultBranch, rootSha);

  if (template.generator) {
    for (const [i, command] of template.generator().entries()) {
      ctx.emit({ type: "info", message: `scaffolding with the official generator: ${command}` });
      const r = await runCommand({ kind: "install", command, source: `template:${template.id}` }, { cwd: ws, timeoutMs: opts.installTimeoutMs ?? 15 * 60_000, logPath: join(ctx.logs, `scaffold-${i}.log`), knownSecrets: opts.rt.knownSecrets, ...ctx.exec, phase: "install" });
      throwIfCancelled(opts.signal);
      if (!passed(r)) return { kind: "failed", error: `Generator \`${command}\` failed (exit ${r.exitCode}); see logs/scaffold-${i}.log` };
    }
  }
  const written = writeTemplate(ws, template, { name, pkg, description: decision.description });
  ctx.emit({ type: "stage", stage: "bootstrap", status: "done", detail: `${template.id} "${name}" on ${branch}${written.length ? ` (${written.length} files)` : ""}` });
  return { kind: "ready", decision, template, rootSha, branch };
}
