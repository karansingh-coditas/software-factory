import { describe, expect, it } from "vitest";
import { classifyProviderError } from "../src/index.ts";

describe("classifyProviderError", () => {
  it.each([
    // Real messages seen from Gemini's endpoints.
    ['{"error":{"message":"{\\n  \\"error\\": {\\n    \\"code\\": 429,\\n    \\"message\\": \\"You exceeded your current quota"}}', "rate_limit"],
    ['400 [{"error":{"code":400,"message":"Invalid JSON payload received. Unknown name \\"store\\""}}]', "bad_request"],
    ['400 [{"error":{"code":400,"message":"Function call is missing a thought_signature"}}]', "bad_request"],
    ["429 Too Many Requests", "rate_limit"],
    ["RESOURCE_EXHAUSTED", "rate_limit"],
    ['401 {"error":{"message":"Incorrect API key provided"}}', "auth"],
    ["API key not valid. Please pass a valid API key.", "auth"],
    ["404 model gemini-9 not found", "not_found"],
    ["503 Service Unavailable", "server"],
    ["fetch failed: ECONNREFUSED 127.0.0.1:9", "network"],
    ["something odd happened", "unknown"],
  ])("%s → %s", (message, kind) => {
    expect(classifyProviderError(message)).toBe(kind);
  });
});
