import { describe, it, expect } from "vitest";
import { getRetentionForPlan, getUserDisplayedRetention, type BillingPlan } from "../../src/embedding/retention-tier.js";

const ALL_PLANS: BillingPlan[] = ["Free", "Beta", "Paid", "Lifetime", "Premium", "Internal", "Enterprise"];

describe("Plan-to-retention mapping and displayed retention always agree", () => {
  it.each(ALL_PLANS.map((plan) => ({ plan })))("plan=$plan — retentionDuration matches plan-to-retention mapping", ({ plan }) => {
    const retention = getRetentionForPlan(plan);

    if (plan === "Free" || plan === "Beta") expect(retention.retentionDuration).toBe("P1Y");
    if (plan === "Paid" || plan === "Lifetime") expect(retention.retentionDuration).toBe("P5Y");
    if (plan === "Premium" || plan === "Internal" || plan === "Enterprise") expect(retention.retentionDuration).toBe("P1000Y");
  });

  it.each(ALL_PLANS.map((plan) => ({ plan })))("plan=$plan — deterministic (same plan → same result)", ({ plan }) => {
    const r1 = getRetentionForPlan(plan);
    const r2 = getRetentionForPlan(plan);
    expect(r1).toEqual(r2);
  });

  it.each(ALL_PLANS.map((plan) => ({ plan })))("plan=$plan — getUserDisplayedRetention derives valid display", ({ plan }) => {
    const retention = getRetentionForPlan(plan);
    const display = getUserDisplayedRetention(retention.retentionDuration);
    expect(["1 year", "5 years", "forever"]).toContain(display);
  });
});
