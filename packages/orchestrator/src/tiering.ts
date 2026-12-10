/**
 * Right-sized planning (BLUEPRINT §8.1): deterministic signals set a floor; the final tier is the higher
 * of the floor and the Triage agent's tier. Small models tend to under-estimate scope; the floor stops a
 * multi-file change from being attempted as one blind edit.
 */
import type { TaskBrief, Tier } from "@factory/core";

const ORDER: Tier[] = ["S", "M", "L", "XL"];
export const maxTier = (a: Tier, b: Tier): Tier => (ORDER.indexOf(a) >= ORDER.indexOf(b) ? a : b);

const HIGH_IMPACT = /\b(migrations?|schema|database|breaking change|public api|authentication|authori[sz]ation)\b/i;

export interface TierSignals {
  /** Files the Explorer says must change or be created, if exploration ran. */
  files?: number;
  newFiles?: number;
}

export function tierFloor(brief: TaskBrief, signals: TierSignals = {}): { tier: Tier; reasons: string[] } {
  const reasons: string[] = [];
  let tier: Tier = "S";
  const bump = (t: Tier, why: string) => {
    if (ORDER.indexOf(t) > ORDER.indexOf(tier)) tier = t;
    reasons.push(why);
  };
  const text = [brief.summary, ...brief.requirements.map((r) => r.text)].join(" ");
  if (HIGH_IMPACT.test(text)) bump("L", "touches schema/API/auth");
  // Requirement count is deliberately NOT a signal: Triage lists each example as a requirement, and in
  // evals a ">= 5 requirements" rule promoted 11 of 18 one-file tasks to M (planner + 3 reviews for nothing).
  if ((signals.files ?? 0) >= 6) bump("L", `${signals.files} files involved`);
  else if ((signals.files ?? 0) >= 3) bump("M", `${signals.files} files involved`);
  if ((signals.newFiles ?? 0) > 0) bump("M", "creates new files");
  return { tier, reasons };
}
