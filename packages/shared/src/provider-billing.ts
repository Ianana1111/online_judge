import { z } from "zod";
import { providerBillingSnapshotSchema } from "./operations.js";
const dollars = z.number().finite().nonnegative();
const iso = z.string().refine(s => Number.isFinite(Date.parse(s))).transform(s => new Date(s).toISOString());
const minor = (value: number) => Math.round(value * 100);
export function railwaySnapshot(input: unknown) {
  const data = z.object({
    billingPeriod: z.object({ start: iso, end: iso }), workspace: z.object({ name: z.string() }),
    currentUsageDollars: dollars, currentBillDollars: dollars.nullable(), estimatedBillDollars: dollars.nullable(),
    lineItems: z.array(z.object({ label: z.string(), currentUsageDollars: dollars })),
  }).parse(input);
  return providerBillingSnapshotSchema.parse({
    currency: "USD", scope: `Railway Workspace · ${data.workspace.name}`, source: "Railway CLI usage",
    periodStart: data.billingPeriod.start, periodEnd: data.billingPeriod.end,
    usageMinor: minor(data.currentUsageDollars), billedMinor: data.currentBillDollars === null ? null : minor(data.currentBillDollars),
    forecastMinor: data.estimatedBillDollars === null ? null : minor(data.estimatedBillDollars),
    breakdown: data.lineItems.filter(row => row.currentUsageDollars > 0).map(row => ({ label: row.label, amountMinor: minor(row.currentUsageDollars) })),
    note: "工作區整體用量，可能含其他專案。計費與預估以 Railway 回報為準；方案底費、抵扣與稅額請核對帳單，勿與月均固定費直接相加。",
  });
}
const vercelPeriod = z.object({ from: iso, to: iso });
// Older CLI reports: each service carries its own effective (list) and billed (after credit) cost.
const vercelLegacyReport = z.object({
  period: vercelPeriod, context: z.string(), pricingUnit: z.literal("USD"),
  services: z.array(z.object({ name: z.string(), pricingUnit: z.literal("USD"), effectiveCost: dollars, billedCost: dollars })),
});
// Vercel CLI 69+: one list cost per service, tagged subscription or usage, plus the plan's monthly usage credit.
const vercelReport = z.object({
  period: vercelPeriod, context: z.string(), costUnit: z.literal("USD"),
  services: z.array(z.object({ name: z.string(), cost: dollars.nullable(), category: z.string() })),
  creditBalance: z.object({ currency: z.literal("USD"), allocated: dollars }).nullable().optional(),
});
export function vercelSnapshot(input: unknown) {
  const legacy = vercelLegacyReport.safeParse(input);
  const data = legacy.success
    ? { ...legacy.data, rows: legacy.data.services.map(row => ({ name: row.name, cost: row.effectiveCost })), billed: legacy.data.services.reduce((sum, row) => sum + row.billedCost, 0) }
    : (() => {
      const report = vercelReport.parse(input), rows = report.services.map(row => ({ name: row.name, cost: row.cost ?? 0, subscription: row.category === "subscription" }));
      const sum = (subscription: boolean) => rows.filter(row => row.subscription === subscription).reduce((total, row) => total + row.cost, 0);
      // The plan fee is charged as is; usage is charged only beyond the included credit.
      const billed = report.creditBalance ? sum(true) + Math.max(0, sum(false) - report.creditBalance.allocated) : null;
      return { period: report.period, context: report.context, rows, billed };
    })();
  return providerBillingSnapshotSchema.parse({
    currency: "USD", scope: `Vercel Team · ${data.context}`, source: "Vercel CLI usage",
    periodStart: data.period.from, periodEnd: data.period.to,
    usageMinor: minor(data.rows.reduce((sum, row) => sum + row.cost, 0)),
    billedMinor: data.billed === null ? null : minor(data.billed), forecastMinor: null,
    breakdown: data.rows.filter(row => row.cost > 0).map(row => ({ label: row.name, amountMinor: minor(row.cost) })).sort((a, b) => b.amountMinor - a.amountMinor),
    note: "團隊範圍的用量原價，可能包含其他專案及按天計算的方案費。計費金額為扣除方案內含額度後的估算，並非信用卡最終帳單；不可把本期 Pro 項目當成每月訂閱價。",
  });
}
