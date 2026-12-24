import { describe, it, expect } from "vitest";
import { RULE_ACTION_TYPES } from "../../src/types/index.js";
import { CreateRuleRequest } from "../../src/api/requests.js";

// 01c9a19 removed the pong action type: whether to pong is decided by shouldPong in
// processSideEffect, not by a rule action.
describe("pong as a rule action", () => {
  it("is not in RULE_ACTION_TYPES", () => {
    expect(RULE_ACTION_TYPES).not.toContain("pong");
  });

  it("is rejected when a user rule is created with it", () => {
    expect(CreateRuleRequest.safeParse({ name: "r", actions: [{ type: "pong" }] }).success).toBe(false);
  });
});
