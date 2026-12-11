/**
 * Right-sized planning (BLUEPRINT §8.1): deterministic signals set a floor; the final tier is the higher
 * of the floor and the Triage agent's tier. Small models tend to under-estimate scope; the floor stops a
 * multi-file change from being attempted as one blind edit.
 */
import { TIERS, type TaskBrief, type Tier } from "@factory/core";

const ORDER: readonly Tier[] = TIERS;
export const maxTier = (a: Tier, b: Tier): Tier => (ORDER.indexOf(a) >= ORDER.indexOf(b) ? a : b);

/**
 * Only unambiguous, structural changes, matched in the brief's one-line summary. Requirements prose is
 * not scanned: a real brief said the endpoint "requires no authentication", and an "authentication"
 * keyword rule raised a 7-line change from routine to complex (4 review passes). Words like "API" or "schema" are
 * everywhere in ordinary feature work.
 */
const HIGH_IMPACT = /\b(database migrations?|schema migrations?|migrations?|alembic|alter table|drop table|breaking changes?)\b/i;

export interface TierSignals {
  /** Files the Explorer says must change or be created, if exploration ran. */
  files?: number;
  newFiles?: number;
}

export function tierFloor(brief: TaskBrief, signals: TierSignals = {}): { tier: Tier; reasons: string[] } {
  const reasons: string[] = [];
  let tier: Tier = "trivial";
  const bump = (t: Tier, why: string) => {
    if (ORDER.indexOf(t) > ORDER.indexOf(tier)) tier = t;
    reasons.push(why);
  };
  if (HIGH_IMPACT.test(brief.summary)) bump("complex", "migration or breaking change");
  // Requirement count is deliberately NOT a signal: Triage lists each example as a requirement, and in
  // evals a ">= 5 requirements" rule promoted 11 of 18 one-file tasks to moderate (planner + 3 reviews for nothing).
  if ((signals.files ?? 0) >= 6) bump("complex", `${signals.files} files involved`);
  else if ((signals.files ?? 0) >= 3) bump("moderate", `${signals.files} files involved`);
  if ((signals.newFiles ?? 0) > 0) bump("moderate", "creates new files");
  return { tier, reasons };
}
