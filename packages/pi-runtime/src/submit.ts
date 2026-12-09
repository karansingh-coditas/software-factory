/**
 * `submit_result`: the single exit door for every agent (BLUEPRINT AD-4).
 *
 * Its parameters ARE the agent's output schema. Valid arguments are captured and the run terminates;
 * invalid ones come back to the model as a tool error listing exactly what is wrong, so it can retry.
 * Pi validates arguments against the schema before execute(); the check here is defence in depth plus
 * the spec's semantic `validate` hook.
 */
import { defineTool } from "@earendil-works/pi-coding-agent";
import type { TSchema, Static } from "typebox";
import { Value } from "typebox/value";
import type { ConstrainedSamplingMode } from "@factory/config";

export const SUBMIT_TOOL_NAME = "submit_result";

export interface SubmitCapture<T> {
  value: T | undefined;
}

/** Human-readable schema errors, capped so a confused model is not drowned in output. */
export function describeErrors(schema: TSchema, value: unknown, max = 8): string[] {
  const errors = [...Value.Errors(schema, value)].slice(0, max);
  return errors.map((e) => {
    const where = (e as { instancePath?: string }).instancePath || "(root)";
    return `${where}: ${e.message}`;
  });
}

export function createSubmitTool<S extends TSchema>(
  schema: S,
  opts: { description: string; constrainedSampling: ConstrainedSamplingMode; validate?: (v: Static<S>) => string[] },
) {
  const capture: SubmitCapture<Static<S>> = { value: undefined };

  const tool = defineTool({
    name: SUBMIT_TOOL_NAME,
    label: "Submit result",
    description: `${opts.description}\nCall this exactly once, when your work is complete. Your turn ends when the result is accepted.`,
    promptSnippet: "Submit your final structured result (ends your turn)",
    parameters: schema,
    ...(opts.constrainedSampling === "off"
      ? {}
      : { constrainedSampling: { type: "json_schema" as const, strict: opts.constrainedSampling } }),
    executionMode: "sequential",
    async execute(_id, params) {
      const problems = Value.Check(schema, params) ? (opts.validate?.(params as Static<S>) ?? []) : describeErrors(schema, params);
      if (problems.length > 0) {
        return {
          content: [{ type: "text", text: `Result rejected. Fix these problems and call ${SUBMIT_TOOL_NAME} again:\n- ${problems.join("\n- ")}` }],
          details: { accepted: false, problems },
          isError: true,
        };
      }
      capture.value = params as Static<S>;
      return {
        content: [{ type: "text", text: "Result accepted." }],
        details: { accepted: true, problems: [] as string[] },
        terminate: true,
      };
    },
  });

  return { tool, capture };
}
