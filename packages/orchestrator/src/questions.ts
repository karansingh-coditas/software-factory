/**
 * Non-blocking questions. An agent asks the user only when an assumption is crucial (getting it wrong
 * would change what gets built) or it lacks knowledge the repository and its tools cannot give it. The
 * run never waits: the agent continues with its recommended option at once.
 *
 *   - Choosing the recommended option (or not answering) just records it.
 *   - Any other answer becomes a mid-run change request (changes.ts), so the running agent is told and
 *     the brief and remaining plan are updated at the next checkpoint, like any change.
 *   - Once the run stops taking changes (final checks, commit preparation), open questions close and the
 *     recommended option stands. Questions are listed in the run summary and the pull request.
 *
 * Limits keep a weak model from flooding the user: per agent step and per run (FACTORY_QUESTIONS_PER_STEP,
 * FACTORY_QUESTIONS_PER_RUN), and a question that repeats an earlier one is merged into it.
 */
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { ChangeRejected, type ChangeInbox } from "./changes.ts";

export const AskUserArgs = Type.Object({
  question: Type.String({ description: "The question, answerable by choosing an option" }),
  context: Type.String({ description: "What you know and why the answer matters, in 1-3 sentences" }),
  kind: Type.Union([Type.Literal("crucial_assumption"), Type.Literal("knowledge_gap")], { description: "crucial_assumption: if wrong, the result would be built differently. knowledge_gap: facts you cannot find in the repository or your tools." }),
  options: Type.Array(Type.Object({ id: Type.String(), label: Type.String(), tradeoffs: Type.String() }), { minItems: 2, maxItems: 4 }),
  recommendedOptionId: Type.String({ description: "The option you will go with now; must be one of the option ids" }),
});
export type AskUserArgs = Static<typeof AskUserArgs>;

export interface RunQuestion extends AskUserArgs {
  /** Q1, Q2, ... (distinct from triage's blocking question ids). */
  id: string;
  /** Agent role that asked. */
  role: string;
  askedAt: string;
  status: "open" | "answered" | "closed";
  answer?: {
    /** Chosen option, or absent for a free-text answer. */
    optionId?: string;
    text: string;
    at: string;
    actor?: string;
    /** Same as the recommendation (nothing to change), or sent to the run as a change request. */
    outcome: "kept_default" | "sent_as_change";
    changeId?: string;
  };
}

export interface QuestionLimits {
  perStep: number;
  perRun: number;
}

export const DEFAULT_QUESTION_LIMITS: QuestionLimits = { perStep: 2, perRun: 8 };

export class QuestionRejected extends Error {}

const words = (s: string) => new Set(s.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter((w) => w.length > 2));
function similar(a: string, b: string): boolean {
  const x = words(a);
  const y = words(b);
  if (!x.size || !y.size) return a.trim().toLowerCase() === b.trim().toLowerCase();
  const shared = [...x].filter((w) => y.has(w)).length;
  return shared / new Set([...x, ...y]).size >= 0.7;
}

type Listener = (q: RunQuestion, action: "asked" | "answered" | "closed") => void;

export class QuestionBoard {
  private items: RunQuestion[] = [];
  private listeners = new Set<Listener>();
  private closed = false;

  constructor(private readonly changes: ChangeInbox, readonly limits: QuestionLimits = DEFAULT_QUESTION_LIMITS) {}

  all(): readonly RunQuestion[] {
    return this.items;
  }

  get(id: string): RunQuestion | undefined {
    return this.items.find((q) => q.id === id);
  }

  onChange(l: Listener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  private emit(q: RunQuestion, action: "asked" | "answered" | "closed") {
    for (const l of [...this.listeners]) {
      try {
        l(q, action);
      } catch { /* listeners never break the run */ }
    }
  }

  /** Record a question from an agent. Returns what the agent is told. Never throws on limits. */
  ask(role: string, args: AskUserArgs, askedThisStep: number): { question?: RunQuestion; reply: string } {
    const recommended = args.options.find((o) => o.id === args.recommendedOptionId);
    if (!recommended) return { reply: `Not recorded: recommendedOptionId must be one of ${args.options.map((o) => o.id).join(", ")}. Fix it and ask again, or decide yourself.` };
    if (this.closed) return { reply: `Not asked: the run is finishing. Go with your recommendation (${recommended.label}) and record it as an assumption.` };
    const dup = this.items.find((q) => similar(q.question, args.question));
    if (dup) {
      const settled = dup.answer ? `The user answered: ${dup.answer.text}.` : `It is not answered yet; go with ${dup.options.find((o) => o.id === dup.recommendedOptionId)?.label ?? "the recommendation"}.`;
      return { reply: `Already asked as ${dup.id}. ${settled}` };
    }
    if (this.limits.perRun <= 0 || this.limits.perStep <= 0) return { reply: `Asking is turned off for this factory. Decide yourself (${recommended.label}) and record it as an assumption.` };
    if (askedThisStep >= this.limits.perStep) return { reply: `Question limit for this step reached. Decide yourself (${recommended.label}) and record it as an assumption.` };
    if (this.items.length >= this.limits.perRun) return { reply: `Question limit for this run reached. Decide yourself (${recommended.label}) and record it as an assumption.` };
    const q: RunQuestion = { ...args, id: `Q${this.items.length + 1}`, role, askedAt: new Date().toISOString(), status: "open" };
    this.items.push(q);
    this.emit(q, "asked");
    return {
      question: q,
      reply: `Recorded as ${q.id}. The run does not wait for the answer: continue now as if the user chose "${recommended.label}". If they choose differently, you (or a later step) will be told and the plan is updated.`,
    };
  }

  /**
   * The user's answer: an option id, or free text (matched to an option by id or label when possible).
   * A different answer than recommended is sent to the run as a change request.
   */
  answer(id: string, input: { optionId?: string; text?: string }, actor?: string): RunQuestion {
    const q = this.get(id);
    if (!q) throw new QuestionRejected(`No question ${id}`);
    if (q.status !== "open") throw new QuestionRejected(q.status === "answered" ? `${id} is already answered` : `${id} is closed: the run went with the recommended option`);
    const text = input.text?.trim() ?? "";
    const option = input.optionId
      ? q.options.find((o) => o.id === input.optionId)
      : q.options.find((o) => o.id.toLowerCase() === text.toLowerCase() || o.label.toLowerCase() === text.toLowerCase());
    if (input.optionId && !option) throw new QuestionRejected(`${id} has no option "${input.optionId}"`);
    if (!option && !text) throw new QuestionRejected("Choose an option or write an answer");
    const at = new Date().toISOString();
    if (option?.id === q.recommendedOptionId) {
      q.answer = { optionId: option.id, text: option.label, at, ...(actor ? { actor } : {}), outcome: "kept_default" };
    } else {
      const answerText = option ? `${option.label} (${option.tradeoffs})` : text;
      try {
        const change = this.changes.submit(`Answer to ${q.id} ("${q.question}"): ${answerText}. The run had gone with "${q.options.find((o) => o.id === q.recommendedOptionId)?.label}"; follow this answer instead.`, { mode: "steer", ...(actor ? { actor } : {}) });
        q.answer = { ...(option ? { optionId: option.id } : {}), text: option?.label ?? text, at, ...(actor ? { actor } : {}), outcome: "sent_as_change", changeId: change.id };
      } catch (e) {
        if (e instanceof ChangeRejected) throw new QuestionRejected(`The run no longer takes changes, so ${id} keeps the recommended option. ${e.message}`);
        throw e;
      }
    }
    q.status = "answered";
    this.emit(q, "answered");
    return q;
  }

  /** The run stopped taking changes: open questions keep the recommendation. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const q of this.items.filter((x) => x.status === "open")) {
      q.status = "closed";
      this.emit(q, "closed");
    }
  }

  get isClosed(): boolean {
    return this.closed;
  }
}

/** Roles that may ask: the ones that decide what gets built (and the failure analyst, for knowledge gaps). */
const ASKERS = new Set(["triage", "explorer", "planner", "replanner", "implementer", "analyst"]);
export const mayAsk = (role: string) => ASKERS.has(role.toLowerCase());

export const ASK_USER_TOOL = "ask_user";

/** The ask_user tool for one agent step. */
export function createAskUserTool(board: QuestionBoard, role: string) {
  let askedThisStep = 0;
  return defineTool({
    name: ASK_USER_TOOL,
    label: "Ask the user",
    description: `Ask the user a question WITHOUT waiting for the answer: you continue at once with your recommended option.
Use it ONLY when
- an assumption you must make is crucial: if it is wrong, the result would be built differently (behaviour, data, API, scope), or
- you lack knowledge you cannot find in the repository or your other tools (an unknown API, stack or business rule).
Never ask about naming, style, file layout or anything you can decide or look up. At most ${board.limits.perStep} per step.`,
    promptSnippet: "Ask the user about a crucial assumption or a knowledge gap (non-blocking)",
    parameters: AskUserArgs,
    executionMode: "sequential",
    async execute(_id, params) {
      const r = board.ask(role, params as AskUserArgs, askedThisStep);
      if (r.question) askedThisStep++;
      return { content: [{ type: "text", text: r.reply }], details: { questionId: r.question?.id } };
    },
  });
}

/** Prompt section for agents that may ask. */
export const ASKING_RULES = `

## Asking the user
You may call ask_user when an assumption is crucial (if wrong, the result would be built differently) or you lack knowledge the repository and your tools cannot give you. The run does not wait: continue at once with your recommended option. Do not ask about anything you can decide or look up.`;
