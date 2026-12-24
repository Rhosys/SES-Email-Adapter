import { describe, it, expect } from "vitest";
import { RULE_ACTION_TYPES } from "../../src/types/index.js";
import { RuleActionType } from "../../src/api/schemas.js";
import { CreateRuleRequest, UpdateRuleRequest } from "../../src/api/requests.js";

// Every rule action is available everywhere a rule is defined: system rules, user rules created
// through the API, and the published API schema. There is one list, RULE_ACTION_TYPES.
describe("rule action types", () => {
  it("the published API schema lists exactly RULE_ACTION_TYPES", () => {
    expect(RuleActionType.options).toEqual([...RULE_ACTION_TYPES]);
  });

  it.each(RULE_ACTION_TYPES)("a user rule can be created and updated with the %s action", (type) => {
    expect(CreateRuleRequest.safeParse({ name: "r", actions: [{ type }] }).success).toBe(true);
    expect(UpdateRuleRequest.safeParse({ actions: [{ type }] }).success).toBe(true);
  });
});
