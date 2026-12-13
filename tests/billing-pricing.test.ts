import { afterEach, describe, expect, it, vi } from "vitest";
import { billingCatalog } from "../packages/shared/src/billingPricing";

describe("Pro price list", () => {
  afterEach(() => vi.unstubAllEnvs());
  it("is NT$200 a month or NT$2,000 a year on any date, without an offer or a deadline", () => {
    for (const date of ["2026-09-20T00:00:00Z", "2026-11-01T00:00:00Z", "2026-12-13T00:00:00Z", "2040-01-01T00:00:00Z"]) {
      expect(billingCatalog(new Date(date))).toEqual({
        effectivePricing: { MONTHLY: 200, YEARLY: 2000 }, pricingVersion: "standard-v1/200/2000", serverNow: new Date(date).toISOString(),
      });
    }
  });
  it("ignores the settings of the ended launch campaign, complete or partial", () => {
    vi.stubEnv("PRO_REGULAR_YEARLY_PRICE_NTD", "4000");
    expect(billingCatalog().effectivePricing).toEqual({ MONTHLY: 200, YEARLY: 2000 });
    vi.stubEnv("LAUNCH_PROMO_STARTS_AT", "2026-09-15T00:00:00+08:00"); vi.stubEnv("LAUNCH_PROMO_ENDS_AT", "2026-11-01T00:00:00+08:00");
    expect(billingCatalog().effectivePricing).toEqual({ MONTHLY: 200, YEARLY: 2000 });
  });
});
