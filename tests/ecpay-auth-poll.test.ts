import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../apps/api/src/billing/billing.service", () => ({ BillingService: class {} }));
vi.mock("../apps/api/src/billing/ecpay.util", () => ({ ecpayConfig: () => ({ isSandbox: false }), queryEcpayCreditTrade: vi.fn() }));
import { prisma } from "../packages/db/src/index";
import { EcpayAuthPollService } from "../apps/api/src/billing/ecpay-auth-poll.service";

describe("ECPay authorization polling", () => {
  const unhandled = vi.fn();
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date("2026-12-13T14:11:00Z"), toFake: ["setInterval", "clearInterval", "Date"] });
    process.on("unhandledRejection", unhandled);
  });
  afterEach(() => { process.off("unhandledRejection", unhandled); vi.useRealTimers(); vi.restoreAllMocks(); });

  // 2026-12-13: Railway restarted Postgres, this query rejected, and the whole API process exited.
  it("survives a dropped database connection and polls again", async () => {
    const findMany = vi.spyOn(prisma.payment, "findMany").mockRejectedValueOnce(new Error("Server has closed the connection.")).mockResolvedValue([]);
    const service = new EcpayAuthPollService({ listAuthorizedPending: async () => [] } as never);
    const warn = vi.spyOn((service as never as { logger: { warn(m: string): void } }).logger, "warn").mockImplementation(() => {});
    service.onModuleInit();
    try {
      vi.advanceTimersByTime(10_000);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(findMany).toHaveBeenCalledTimes(1);
      expect(unhandled).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("Server has closed the connection."));
      vi.advanceTimersByTime(10_000);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(findMany).toHaveBeenCalledTimes(2);
    } finally { service.onModuleDestroy(); }
  });
});
