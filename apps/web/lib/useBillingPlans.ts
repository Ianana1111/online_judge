"use client";

import { useQuery } from "@tanstack/react-query";
import { apiFetch } from "./api";
import type { BillingPlans } from "./types";

/** Current Pro prices. When they cannot be loaded or refreshed, `data` is empty so nobody can check
 * out with an unconfirmed price; the API also rejects a quote that is no longer current. */
export function useBillingPlans() {
  const query = useQuery({
    queryKey: ["billing", "plans"],
    queryFn: async ({ signal }) => {
      const plans = await apiFetch<BillingPlans>("/billing/plans", { signal });
      if (!plans.pricingVersion || !plans.effectivePricing) throw new Error("Pricing unavailable");
      return plans;
    },
    retry: 1,
    staleTime: 60_000,
  });
  return { ...query, data: query.isError ? undefined : query.data };
}
