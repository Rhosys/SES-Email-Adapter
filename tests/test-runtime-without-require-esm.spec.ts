import { describe, it, expect } from "vitest"

describe("the test runtime matches production Lambda, which cannot require() an ES module", () => {
  it("runs with require(esm) disabled", () => {
    expect(process.features.require_module).toBe(false)
  })
})
