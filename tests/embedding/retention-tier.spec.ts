import { describe, it, expect } from "vitest";
import {
  getRetentionForPlan,
  getUserDisplayedRetention,
  retentionDurationToSeconds,
  tierIndex,
  isWithinPlanLimit,
  BillingPlan,
  RetentionDuration,
} from "../../src/embedding/retention-tier.js";

// ---------------------------------------------------------------------------
// Tests for getRetentionForPlan
// ---------------------------------------------------------------------------

describe("getRetentionForPlan", () => {
  it.each([
    ["Free", "P1Y"], ["Beta", "P1Y"],
    ["Paid", "P5Y"], ["Lifetime", "P5Y"],
    ["Premium", "P1000Y"], ["Internal", "P1000Y"],
  ] as const)("%s plan returns only retentionDuration %s", (plan, duration) => {
    expect(getRetentionForPlan(plan)).toEqual({ retentionDuration: duration });
  });
});

// ---------------------------------------------------------------------------
// Tests for getUserDisplayedRetention
// ---------------------------------------------------------------------------

describe("getUserDisplayedRetention", () => {
  it("returns '1 year' for P1Y", () => {
    expect(getUserDisplayedRetention('P1Y')).toBe('1 year');
  });

  it("returns '5 years' for P5Y", () => {
    expect(getUserDisplayedRetention('P5Y')).toBe('5 years');
  });

  it("returns 'forever' for P1000Y", () => {
    expect(getUserDisplayedRetention('P1000Y')).toBe('forever');
  });
});

// ---------------------------------------------------------------------------
// Tests for retentionDurationToSeconds
// ---------------------------------------------------------------------------

describe("retentionDurationToSeconds", () => {
  it("returns 365 days in seconds for P1Y", () => {
    expect(retentionDurationToSeconds('P1Y')).toBe(365 * 24 * 60 * 60);
  });

  it("returns 5*365 days in seconds for P5Y", () => {
    expect(retentionDurationToSeconds('P5Y')).toBe(5 * 365 * 24 * 60 * 60);
  });

  it("returns 1000*365 days in seconds for P1000Y", () => {
    expect(retentionDurationToSeconds('P1000Y')).toBe(1000 * 365 * 24 * 60 * 60);
  });

  it("throws for invalid ISO 8601 durations", () => {
    expect(() => retentionDurationToSeconds("not-valid" as RetentionDuration)).toThrow("Invalid ISO 8601 duration");
  });
});

// ---------------------------------------------------------------------------
// Tests for tierIndex
// ---------------------------------------------------------------------------

describe("tierIndex", () => {
  it("returns 0 for P1Y", () => {
    expect(tierIndex('P1Y')).toBe(0);
  });

  it("returns 1 for P5Y", () => {
    expect(tierIndex('P5Y')).toBe(1);
  });

  it("returns 2 for P1000Y", () => {
    expect(tierIndex('P1000Y')).toBe(2);
  });

  it("higher index means more retention", () => {
    expect(tierIndex('P1Y')).toBeLessThan(tierIndex('P5Y'));
    expect(tierIndex('P5Y')).toBeLessThan(tierIndex('P1000Y'));
  });
});

// ---------------------------------------------------------------------------
// Tests for isWithinPlanLimit
// ---------------------------------------------------------------------------

describe("isWithinPlanLimit", () => {
  describe("Free tier", () => {
    it("allows P1Y", () => {
      expect(isWithinPlanLimit('P1Y', 'Free')).toBe(true);
    });

    it("does not allow P5Y", () => {
      expect(isWithinPlanLimit('P5Y', 'Free')).toBe(false);
    });

    it("does not allow P1000Y", () => {
      expect(isWithinPlanLimit('P1000Y', 'Free')).toBe(false);
    });
  });

  describe("Paid tier", () => {
    it("allows P1Y", () => {
      expect(isWithinPlanLimit('P1Y', 'Paid')).toBe(true);
    });

    it("allows P5Y", () => {
      expect(isWithinPlanLimit('P5Y', 'Paid')).toBe(true);
    });

    it("does not allow P1000Y", () => {
      expect(isWithinPlanLimit('P1000Y', 'Paid')).toBe(false);
    });
  });

  describe("Premium tier", () => {
    it("allows P1Y", () => {
      expect(isWithinPlanLimit('P1Y', 'Premium')).toBe(true);
    });

    it("allows P5Y", () => {
      expect(isWithinPlanLimit('P5Y', 'Premium')).toBe(true);
    });

    it("allows P1000Y", () => {
      expect(isWithinPlanLimit('P1000Y', 'Premium')).toBe(true);
    });
  });
});

// ---------------------------------------------------------------------------
// Tier requests above plan max are rejected
// ---------------------------------------------------------------------------

describe("Tier requests above plan max are rejected", () => {
  const ALL_PLANS: BillingPlan[] = ["Trial", "Free", "Beta", "Paid", "Lifetime", "Premium", "Internal", "Enterprise"];
  const ALL_DURATIONS: RetentionDuration[] = ["P1Y", "P5Y", "P1000Y"];

  const planMaxMap: Record<BillingPlan, RetentionDuration> = {
    Trial: "P1Y", Free: "P1Y", Beta: "P1Y", Paid: "P5Y", Lifetime: "P5Y", Premium: "P1000Y", Internal: "P1000Y", Enterprise: "P1000Y",
  };

  const cases = ALL_PLANS.flatMap((plan) =>
    ALL_DURATIONS.map((duration) => ({
      plan,
      duration,
      expected: tierIndex(duration) <= tierIndex(planMaxMap[plan]),
    })),
  );

  it.each(cases)("isWithinPlanLimit($duration, $plan) = $expected", ({ plan, duration, expected }) => {
    expect(isWithinPlanLimit(duration, plan)).toBe(expected);
  });
});

describe("Determinism: getRetentionForPlan is pure", () => {
  const ALL_PLANS: BillingPlan[] = ["Trial", "Free", "Beta", "Paid", "Lifetime", "Premium", "Internal", "Enterprise"];

  it.each(ALL_PLANS.map((plan) => ({ plan })))("plan=$plan returns same result on repeated calls", ({ plan }) => {
    expect(JSON.stringify(getRetentionForPlan(plan))).toBe(JSON.stringify(getRetentionForPlan(plan)));
  });
});

describe("Consistency: getUserDisplayedRetention matches getRetentionForPlan", () => {
  const ALL_PLANS: BillingPlan[] = ["Trial", "Free", "Beta", "Paid", "Lifetime", "Premium", "Internal", "Enterprise"];

  it.each(ALL_PLANS.map((plan) => ({ plan })))("plan=$plan produces valid display string", ({ plan }) => {
    const retention = getRetentionForPlan(plan);
    const display = getUserDisplayedRetention(retention.retentionDuration);
    expect(["1 year", "5 years", "forever"]).toContain(display);
  });
});
