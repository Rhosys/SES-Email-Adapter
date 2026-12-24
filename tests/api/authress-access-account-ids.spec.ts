import { describe, it, expect } from "vitest";
import { accountIdsOf } from "../../src/api/authress-access.js";

describe("accountIdsOf", () => {
  it("names each account the user holds a grant in once", () => {
    expect(accountIdsOf(["accounts/acc-1", "accounts/acc-1/webhooks/w-1", "/accounts/acc-2"])).toEqual(["acc-1", "acc-2"]);
  });

  it.each(["*", "accounts/*", "accounts"])("never turns %s into an account id", (granted) => {
    expect(accountIdsOf([granted, "accounts/acc-1"])).toEqual(["acc-1"]);
  });
});
