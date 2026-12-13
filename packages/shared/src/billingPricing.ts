import { PLAN_PRICING, type BillingPeriod } from "./billing.js";

export interface BillingCatalog {
  checkoutProvider?: "ecpay" | "stripe";
  effectivePricing: Record<BillingPeriod, number>;
  pricingVersion: string;
  serverNow: string;
}

/** The one public price list for new subscriptions. It has no dates and reads no configuration, so
 * it can only change with a code change. The version contains the amounts: checkout compares it with
 * the one the customer saw, so a page still showing an older price must be confirmed again.
 * Renewals and webhooks never call this: a subscription keeps the amount saved when it was created. */
export function billingCatalog(now = new Date()): BillingCatalog {
  const { MONTHLY, YEARLY } = PLAN_PRICING;
  return {
    effectivePricing: { MONTHLY: MONTHLY.amountNtd, YEARLY: YEARLY.amountNtd },
    pricingVersion: `standard-v1/${MONTHLY.amountNtd}/${YEARLY.amountNtd}`,
    serverNow: now.toISOString(),
  };
}
