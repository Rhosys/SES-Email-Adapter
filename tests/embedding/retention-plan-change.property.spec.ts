import { describe, it, expect } from "vitest";
import { getRetentionForPlan, type BillingPlan } from "../../src/embedding/retention-tier.js";
import * as retentionTierModule from "../../src/embedding/retention-tier.js";

const ALL_PLANS: BillingPlan[] = ["Free", "Beta", "Paid", "Lifetime", "Premium", "Internal"];

describe("Plan changes never retroactively change retention", () => {
  describe("getRetentionForPlan is pure", () => {
    it.each(ALL_PLANS.map((plan) => ({ plan })))("plan=$plan — same plan always produces same result", ({ plan }) => {
      expect(getRetentionForPlan(plan)).toEqual(getRetentionForPlan(plan));
    });

    it("interleaved calls do not affect each other", () => {
      const beforeA = getRetentionForPlan("Free");
      getRetentionForPlan("Premium");
      const afterA = getRetentionForPlan("Free");
      expect(beforeA).toEqual(afterA);
    });

    it("mutating returned object does not affect subsequent calls", () => {
      const result1 = getRetentionForPlan("Paid");
      (result1 as unknown as Record<string, unknown>).retentionDuration = "MUTATED";
      const result2 = getRetentionForPlan("Paid");
      expect(result2.retentionDuration).not.toBe("MUTATED");
    });
  });

  describe("no exported update-retention-by-signal-ID function exists", () => {
    it("retention-tier module has no signal mutation functions", () => {
      const exportedFunctions = Object.entries(retentionTierModule)
        .filter(([, value]) => typeof value === "function")
        .map(([name]) => name);

      const signalMutationPatterns = [/updateRetention/i, /changeRetention/i, /retagSignal/i, /setRetention/i, /modifyRetention/i];
      for (const fnName of exportedFunctions) {
        for (const pattern of signalMutationPatterns) {
          expect(fnName).not.toMatch(pattern);
        }
      }
    });
  });

  describe("retention decision carries no batch state", () => {
    it.each(ALL_PLANS.map((plan) => ({ plan })))("plan=$plan — retention decision is only a retentionDuration", ({ plan }) => {
      expect(Object.keys(getRetentionForPlan(plan))).toEqual(["retentionDuration"]);
    });
  });
});
