import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "../packages/db/src/index";
import { canonicalEmail, REFERRAL_LIFETIME_CAP, REFERRAL_REWARD_DAYS } from "../packages/shared/src/referral";
import { AuthService } from "../apps/api/src/auth/auth.service";
import { AccountSecurityService } from "../apps/api/src/auth/account-security.service";
import { BillingService, isProActive } from "../apps/api/src/billing/billing.service";
import { SubmissionsService } from "../apps/api/src/submissions/submissions.service";
import { createRedisConnection } from "../apps/api/src/common/redis.providers";
import { computeCheckMacValue, cancelEcpayPeriod } from "../apps/api/src/billing/ecpay.util";
import {
  attributeReferral,
  ensureReferralCode,
  evaluateInvitee,
  grantReferral,
  referralAnnouncement,
  referralOverview,
  revokeReferralReward,
  sweepReferrals,
  refreshReferrals,
} from "../apps/api/src/referrals/referral-engine";

vi.mock("../apps/api/src/billing/ecpay.util", async (importOriginal) => ({
  ...await importOriginal<typeof import("../apps/api/src/billing/ecpay.util")>(),
  ecpayConfig: () => ({ merchantId: "3002607", hashKey: "pwFHCqoQZGmho4w6", hashIv: "EkRm7iFT261dpevs", isSandbox: false }),
  cancelEcpayPeriod: vi.fn(),
}));

const DAY = 86_400_000;
const expectNear = (actual: Date | null | undefined, expected: number, toleranceMs = 120_000) => {
  expect(actual).toBeTruthy();
  expect(Math.abs(+actual! - expected)).toBeLessThan(toleranceMs);
};

describe.skipIf(process.env.RUN_DB_TESTS !== "1")("invite rewards with real PostgreSQL", () => {
  const users: string[] = [], problems: string[] = [];
  const suffix = randomUUID().replace(/-/g, "").slice(0, 10);
  const billing = new BillingService();
  const notifications = { create: vi.fn() };
  const auth = new AuthService({} as never, notifications as never, {} as never);
  let problemId: string;
  let counter = 0;

  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL ?? "invalid:");
    if (url.hostname !== "127.0.0.1" || url.port !== "55432" || url.pathname !== "/oj_test") throw new Error("Disposable database required");
    const problem = await prisma.problem.create({ data: { title: "Referral sum", slug: `referral-${suffix}`, statementMd: "Add", testCases: { create: { ord: 0, input: "1 2", output: "3" } } } });
    problems.push(problem.id); problemId = problem.id;
  });
  afterAll(async () => {
    await prisma.referral.deleteMany({ where: { OR: [{ inviterId: { in: users } }, { inviteeId: { in: users } }, { inviteeEmailHash: { startsWith: "fixture-" } }] } });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
    await prisma.referral.deleteMany({ where: { inviterId: null, inviteeId: null, channel: { in: ["PASSWORD", "GOOGLE"] }, createdAt: { gte: new Date(Date.now() - 3600_000) } } });
    await prisma.problem.deleteMany({ where: { id: { in: problems } } });
    await prisma.$disconnect();
  });

  async function account(label: string, extra: Record<string, unknown> = {}) {
    counter++;
    const user = await prisma.user.create({ data: { handle: `ref_${suffix}_${label}_${counter}`.slice(0, 40), email: `ref_${suffix}_${label}_${counter}@example.test`, ...extra } });
    users.push(user.id); return user;
  }
  async function inviter(label: string, extra: Record<string, unknown> = {}) {
    const user = await account(label, extra);
    return { ...user, code: await ensureReferralCode(user.id) };
  }
  // restoreMocks resets spies between tests, so stub session issuance (Redis/JWT) per call.
  const stubSessions = () => vi.spyOn(auth, "issueSession").mockImplementation(async (id) => ({ user: { id } }) as never);
  async function register(label: string, code: unknown, email?: string) {
    counter++;
    stubSessions();
    const session = await auth.register({ handle: `rf_${suffix}_${label}_${counter}`.slice(0, 24), email: email ?? `rf_${suffix}_${label}_${counter}@example.test`, password: "DisposablePass123!", ref: code as string });
    users.push(session.user.id); return session.user.id;
  }
  async function qualify(inviteeId: string) {
    await prisma.user.update({ where: { id: inviteeId }, data: { emailVerifiedAt: new Date() } });
    await prisma.submission.create({ data: { userId: inviteeId, problemId, sourceCode: "int main(){}", languageKey: "cpp17", status: "AC", verdict: "AC", judgedOn: "SELF" } });
  }
  const user = (id: string) => prisma.user.findUniqueOrThrow({ where: { id } });
  const referralOf = (inviteeId: string) => prisma.referral.findUniqueOrThrow({ where: { inviteeId } });

  it("keeps the SQL and TypeScript mailbox canonicalisation identical", async () => {
    const samples = ["A.B.C+x@GoogleMail.com", " Mixed.Case@Example.COM ", "ab+@x.org", "+lead@x.org", "noat", "a@b@c.com", "...@gmail.com", "x+y+z@outlook.com"];
    for (const sample of samples) {
      const [{ value }] = await prisma.$queryRaw<{ value: string }[]>`SELECT canonical_email(${sample}) AS value`;
      expect(value, sample).toBe(canonicalEmail(sample));
    }
  });

  it("attributes a password signup once, grants nothing at signup, and ignores bad codes", async () => {
    const a = await inviter("pw");
    const invitee = await register("pw", a.code.toLowerCase());
    const referral = await referralOf(invitee);
    expect(referral).toMatchObject({ inviterId: a.id, channel: "PASSWORD", status: "PENDING", rewardedAt: null });
    const created = await user(invitee);
    expect(created.plan).toBe("FREE"); expect(created.planExpiresAt).toBeNull();
    expect(await prisma.notification.count({ where: { userId: invitee, type: "referral" } })).toBe(1);
    // Attribution is set once: a second attempt for the same account never re-points it.
    const other = await inviter("pw_other");
    expect(await attributeReferral({ inviteeId: invitee, inviteeEmail: created.email, code: other.code, channel: "PASSWORD" })).toBeNull();
    expect((await referralOf(invitee)).inviterId).toBe(a.id);
    // Unknown, malformed, and deleted-inviter codes: signup still works, just without attribution.
    for (const code of ["ZZZZZZZZ", "not a code!", 42, undefined]) {
      const id = await register("bad", code);
      expect(await prisma.referral.findUnique({ where: { inviteeId: id } })).toBeNull();
    }
    const leaving = await inviter("leaving", { deletionRequestedAt: new Date() });
    const orphan = await register("orphan", leaving.code);
    expect(await prisma.referral.findUnique({ where: { inviteeId: orphan } })).toBeNull();
  });

  it("attributes a Google signup but never an existing Google account", async () => {
    const a = await inviter("google");
    stubSessions();
    const googleId = `ref-google-${suffix}`;
    const email = `ref_${suffix}_google@example.test`;
    const first = await auth.loginWithGoogle(googleId, email, `ref_${suffix}_g`, a.code); users.push(first.user.id);
    expect(await referralOf(first.user.id)).toMatchObject({ inviterId: a.id, channel: "GOOGLE", status: "PENDING" });
    const b = await inviter("google_b");
    await auth.loginWithGoogle(googleId, email, "ignored", b.code);
    expect(await prisma.referral.count({ where: { inviteeId: first.user.id } })).toBe(1);
    expect((await referralOf(first.user.id)).inviterId).toBe(a.id);
  });

  it("blocks self-referral and second accounts behind the same mailbox", async () => {
    const self = await inviter("self", { email: `Self.Ref.${suffix}@gmail.com` });
    const variant = await register("self", self.code, `selfref${suffix}+alt@googlemail.com`);
    expect(await referralOf(variant)).toMatchObject({ status: "NOT_ELIGIBLE", ineligibleReason: "SELF_REFERRAL" });
    await qualify(variant);
    await evaluateInvitee(variant);
    expect((await user(self.id)).plan).toBe("FREE");

    await account("twin", { email: `twin.${suffix}@gmail.com` });
    const a = await inviter("twin_inviter");
    const twin = await register("twin", a.code, `twin${suffix}+second@gmail.com`);
    expect(await referralOf(twin)).toMatchObject({ status: "NOT_ELIGIBLE", ineligibleReason: "DUPLICATE_IDENTITY" });
  });


  it("rewards both sides only after email verification and a first AC, through the real hooks", async () => {
    const a = await inviter("hooks");
    const invitee = await register("hooks", a.code);
    const redis = createRedisConnection();
    try {
      const queue = { add: vi.fn().mockResolvedValue({ id: "fixture" }) };
      const submissions = new SubmissionsService(queue as never, queue as never, redis, billing, { evaluateAfterAc: vi.fn().mockResolvedValue(undefined) } as never);
      const judged = await prisma.submission.create({ data: { userId: invitee, problemId, sourceCode: "int main(){}", languageKey: "cpp17", status: "JUDGING", verdict: "JUDGING", judgedOn: "SELF" } });
      await submissions.applyJudgeResult(judged.id, { submissionId: judged.id, status: "AC", judgedOn: "SELF" });
      // AC alone is not enough: the email is still unverified.
      expect((await referralOf(invitee)).status).toBe("PENDING");
      expect((await user(a.id)).plan).toBe("FREE");
      expect((await user(invitee)).plan).toBe("FREE");
      expect((await referralOverview(a.id)).invitees[0].stage).toBe("VERIFY_EMAIL");
      expect((await referralOverview(invitee)).welcome).toMatchObject({ inviterHandle: a.handle, stage: "VERIFY_EMAIL" });

      const token = randomUUID().replace(/-/g, "") + "abcdefghijk";
      const created = await user(invitee);
      await prisma.authChallenge.create({ data: { userId: invitee, purpose: "VERIFY_EMAIL", tokenHash: createHash("sha256").update(token).digest("hex"),
        targetEmail: created.email, authVersion: created.authVersion, expiresAt: new Date(Date.now() + 3600_000) } });
      await new AccountSecurityService({} as never, {} as never).verifyEmail(token);
    } finally { await redis.quit(); }

    const referral = await referralOf(invitee);
    expect(referral).toMatchObject({ status: "REWARDED", inviterRewardDays: REFERRAL_REWARD_DAYS, inviteeRewardDays: REFERRAL_REWARD_DAYS });
    for (const id of [a.id, invitee]) {
      const now = await user(id);
      expect(now.plan).toBe("PRO");
      expectNear(now.planExpiresAt, Date.now() + REFERRAL_REWARD_DAYS * DAY);
      expect(isProActive(now)).toBe(true);
      const status = await billing.status(id);
      expect(status.plan).toBe("PRO"); expect(status.submits.limit).toBeNull(); expect(status.subscription).toBeNull();
      expect(await prisma.payment.count({ where: { userId: id } })).toBe(0);
    }
    expect(await prisma.notification.count({ where: { userId: a.id, title: "邀請成功！你獲得了 1 個月 Pro" } })).toBe(1);
    expect(await prisma.notification.count({ where: { userId: invitee, title: "歡迎禮：你獲得了 1 個月 Pro" } })).toBe(1);
    expect(await referralAnnouncement(a.id)).toMatchObject({ inviter: { count: 1, days: REFERRAL_REWARD_DAYS, banked: false }, invitee: null });
    expect(await referralAnnouncement(invitee)).toMatchObject({ invitee: { days: REFERRAL_REWARD_DAYS, banked: false, inviterHandle: a.handle }, inviter: null });
    expect((await referralOverview(invitee)).welcome).toMatchObject({ stage: "REWARDED", rewardDays: REFERRAL_REWARD_DAYS });
  });

  it("never pays an invite twice under concurrent retries", async () => {
    const a = await inviter("race");
    const invitee = await register("race", a.code);
    await qualify(invitee);
    const { id } = await referralOf(invitee);
    await Promise.all([
      ...Array.from({ length: 6 }, () => evaluateInvitee(invitee)),
      ...Array.from({ length: 4 }, () => grantReferral(id)),
      refreshReferrals(a.id), refreshReferrals(invitee), sweepReferrals(),
    ]);
    expect(await prisma.referral.count({ where: { inviterId: a.id, status: "REWARDED" } })).toBe(1);
    expectNear((await user(a.id)).planExpiresAt, Date.now() + REFERRAL_REWARD_DAYS * DAY);
    expectNear((await user(invitee)).planExpiresAt, Date.now() + REFERRAL_REWARD_DAYS * DAY);
    expect(await prisma.notification.count({ where: { userId: a.id, type: "referral" } })).toBe(1);
    expect(await prisma.notification.count({ where: { userId: invitee, title: { startsWith: "歡迎禮" } } })).toBe(1);
  });

  it("caps the inviter at three months even when friends complete at the same moment, but every friend still gets Pro", async () => {
    const a = await inviter("cap");
    const invitees: string[] = [];
    for (let i = 0; i < REFERRAL_LIFETIME_CAP + 2; i++) invitees.push(await register(`cap${i}`, a.code));
    for (const id of invitees) await qualify(id);
    await Promise.all(invitees.map((id) => evaluateInvitee(id)));

    expect(await prisma.referral.count({ where: { inviterId: a.id, status: "REWARDED" } })).toBe(REFERRAL_LIFETIME_CAP + 2);
    expect(await prisma.referral.count({ where: { inviterId: a.id, inviterRewardDays: { not: null } } })).toBe(REFERRAL_LIFETIME_CAP);
    expectNear((await user(a.id)).planExpiresAt, Date.now() + REFERRAL_LIFETIME_CAP * REFERRAL_REWARD_DAYS * DAY);
    for (const id of invitees) expectNear((await user(id)).planExpiresAt, Date.now() + REFERRAL_REWARD_DAYS * DAY);

    const overview = await referralOverview(a.id);
    expect(overview.caps).toEqual({ lifetime: REFERRAL_LIFETIME_CAP, lifetimeUsed: REFERRAL_LIFETIME_CAP });
    expect(overview.counts).toMatchObject({ registered: REFERRAL_LIFETIME_CAP + 2, rewarded: REFERRAL_LIFETIME_CAP, overCap: 2, inProgress: 0 });
    expect(overview.invitees.filter((i) => i.stage === "CAP_REACHED")).toHaveLength(2);
    expect(overview.invitees.every((i) => i.name.includes("•••"))).toBe(true);
    expect(await prisma.notification.count({ where: { userId: a.id, title: "又有一位朋友加入了" } })).toBe(2);
    expect(await referralAnnouncement(a.id)).toMatchObject({ inviter: { count: REFERRAL_LIFETIME_CAP, days: REFERRAL_LIFETIME_CAP * REFERRAL_REWARD_DAYS } });
  });

  it("counts a revoked reward toward the cap, so revoking never frees a slot", async () => {
    const a = await inviter("capfix");
    const old = new Date(Date.now() - 400 * DAY);
    await prisma.referral.createMany({ data: Array.from({ length: REFERRAL_LIFETIME_CAP }, (_, i) => ({
      inviterId: a.id, inviteeEmailHash: `fixture-${suffix}-${i}`, rewardedEmailHash: `fixture-${suffix}-${i}`, channel: "PASSWORD",
      status: i === 0 ? "REVOKED" as const : "REWARDED" as const, qualifiedAt: old, rewardedAt: old,
      inviterRewardDays: REFERRAL_REWARD_DAYS, inviterRewardAppliedAt: old, inviteeRewardDays: REFERRAL_REWARD_DAYS, inviteeRewardAppliedAt: old,
    })) });
    const invitee = await register("capfix", a.code);
    await qualify(invitee); await evaluateInvitee(invitee);
    expect(await referralOf(invitee)).toMatchObject({ status: "REWARDED", inviterRewardDays: null, inviteeRewardDays: REFERRAL_REWARD_DAYS });
    expect((await user(a.id)).planExpiresAt).toBeNull();
    expect((await user(invitee)).plan).toBe("PRO");
    // The database refuses a zero-day reward or a grant without the friend's side.
    await expect(prisma.referral.update({ where: { inviteeId: invitee }, data: { inviterRewardDays: 0 } })).rejects.toThrow();
    await expect(prisma.referral.update({ where: { inviteeId: invitee }, data: { inviteeRewardDays: null } })).rejects.toThrow();
  });

  it("banks the inviter's month during a Stripe subscription and adds it after the paid period", async () => {
    const paidUntil = new Date(Date.now() + 10 * DAY);
    const a = await inviter("stripe", { plan: "PRO", planExpiresAt: paidUntil });
    const subscription = await prisma.subscription.create({ data: { userId: a.id, period: "MONTHLY", amountNtd: 200, merchantTradeNo: `RS${suffix}`.slice(0, 20), provider: "STRIPE", status: "ACTIVE" } });
    const invitee = await register("stripe", a.code);
    await qualify(invitee); await evaluateInvitee(invitee);
    const banked = await referralOf(invitee);
    expect(banked.status).toBe("REWARDED"); expect(banked.inviterRewardAppliedAt).toBeNull();
    // The friend has no subscription, so their month applies at once.
    expect(banked.inviteeRewardAppliedAt).not.toBeNull();
    expect((await user(a.id)).planExpiresAt).toEqual(paidUntil);
    expect((await billing.status(a.id)).referralBankedDays).toBe(REFERRAL_REWARD_DAYS);
    expect((await referralOverview(a.id)).invitees[0].stage).toBe("BANKED");

    // Subscription ends (as a Stripe cancellation or terminal webhook records it).
    await prisma.subscription.update({ where: { id: subscription.id }, data: { status: "CANCELLED", cancelledAt: new Date() } });
    const status = await billing.status(a.id);
    expect(status.referralBankedDays).toBe(0);
    expect(new Date(status.planExpiresAt!)).toEqual(new Date(+paidUntil + REFERRAL_REWARD_DAYS * DAY));
    expect((await referralOf(invitee)).inviterRewardStartsAt).toEqual(paidUntil);
    // Applying again is a no-op.
    await billing.status(a.id);
    expect((await user(a.id)).planExpiresAt).toEqual(new Date(+paidUntil + REFERRAL_REWARD_DAYS * DAY));
  });

  it("banks the friend's month too when the friend already pays, while the inviter gets theirs at once", async () => {
    const a = await inviter("paidfriend");
    const invitee = await register("paidfriend", a.code);
    const paidUntil = new Date(Date.now() + 20 * DAY);
    await prisma.user.update({ where: { id: invitee }, data: { plan: "PRO", planExpiresAt: paidUntil } });
    const subscription = await prisma.subscription.create({ data: { userId: invitee, period: "MONTHLY", amountNtd: 200, merchantTradeNo: `RF${suffix}`.slice(0, 20), provider: "STRIPE", status: "ACTIVE" } });
    await qualify(invitee); await evaluateInvitee(invitee);
    const referral = await referralOf(invitee);
    expect(referral.inviteeRewardAppliedAt).toBeNull();
    expect(referral.inviterRewardAppliedAt).not.toBeNull();
    expect((await user(invitee)).planExpiresAt).toEqual(paidUntil);
    expect((await referralOverview(invitee)).welcome).toMatchObject({ stage: "BANKED" });
    expect(await referralAnnouncement(invitee)).toMatchObject({ invitee: { banked: true } });
    expect((await billing.status(invitee)).referralBankedDays).toBe(REFERRAL_REWARD_DAYS);

    await prisma.subscription.update({ where: { id: subscription.id }, data: { status: "CANCELLED", cancelledAt: new Date() } });
    await sweepReferrals();
    expect((await user(invitee)).planExpiresAt).toEqual(new Date(+paidUntil + REFERRAL_REWARD_DAYS * DAY));
    expect((await referralOf(invitee)).inviteeRewardStartsAt).toEqual(paidUntil);
  });

  it("applies banked months right after an ECPay subscriber cancels, without touching the gateway twice", async () => {
    const paidUntil = new Date(Date.now() + 5 * DAY);
    const a = await inviter("ecpay", { plan: "PRO", planExpiresAt: paidUntil });
    await prisma.subscription.create({ data: { userId: a.id, period: "MONTHLY", amountNtd: 200, merchantTradeNo: `RE${suffix}`.slice(0, 20), provider: "ECPAY", status: "ACTIVE" } });
    const invitee = await register("ecpay", a.code);
    await qualify(invitee); await evaluateInvitee(invitee);
    expect((await user(a.id)).planExpiresAt).toEqual(paidUntil);
    vi.mocked(cancelEcpayPeriod).mockResolvedValue({ RtnCode: 1, RtnMsg: "OK", MerchantID: "3002607", MerchantTradeNo: `RE${suffix}`.slice(0, 20) });
    const result = await billing.cancelSubscription(a.id);
    expect(cancelEcpayPeriod).toHaveBeenCalledTimes(1);
    expect(result.planExpiresAt).toEqual(new Date(+paidUntil + REFERRAL_REWARD_DAYS * DAY));
  });

  it("a later purchase starts after the invite month instead of overlapping it", async () => {
    const a = await inviter("buy");
    const invitee = await register("buy", a.code);
    await qualify(invitee); await evaluateInvitee(invitee);
    const rewardEnd = (await user(a.id)).planExpiresAt!;
    const tradeNo = `JR${suffix}`.slice(0, 20);
    await prisma.payment.create({ data: { userId: a.id, period: "MONTHLY", amountNtd: 200, method: "ECPAY", ecpayMethod: "CREDIT", merchantTradeNo: tradeNo, isRecurring: true } });
    const paid = new Date(Date.now() - 10_000);
    const gatewayDate = new Date(+paid + 8 * 3600_000).toISOString().slice(0, 19).replace(/-/g, "/").replace("T", " ");
    const body = { MerchantID: "3002607", MerchantTradeNo: tradeNo, TradeNo: `GW${suffix}`, TradeAmt: "200", PaymentDate: gatewayDate, RtnCode: "1" };
    await billing.handleEcpayReturn({ ...body, CheckMacValue: await computeCheckMacValue(body, { hashKey: "pwFHCqoQZGmho4w6", hashIv: "EkRm7iFT261dpevs" }) });
    const payment = await prisma.payment.findUniqueOrThrow({ where: { merchantTradeNo: tradeNo } });
    expect(payment.entitlementStartsAt).toEqual(rewardEnd);
    expect(+(await user(a.id)).planExpiresAt! - +rewardEnd).toBeGreaterThanOrEqual(28 * DAY);
  });

  it("returns both sides to Free when the invite Pro expires", async () => {
    const a = await inviter("expiry");
    const invitee = await register("expiry", a.code);
    await qualify(invitee); await evaluateInvitee(invitee);
    for (const id of [a.id, invitee]) {
      await prisma.user.update({ where: { id }, data: { planExpiresAt: new Date(Date.now() - 1000) } });
      const status = await billing.status(id);
      expect(status.plan).toBe("FREE"); expect(status.planExpiresAt).toBeNull(); expect(status.submits.limit).not.toBeNull();
      expect((await referralOverview(id)).plan).toBe("FREE");
    }
  });

  it("never rewards the same mailbox twice, even after the invitee account is deleted", async () => {
    const a = await inviter("mailbox_a");
    const email = `mailbox.${suffix}@gmail.com`;
    const first = await register("mb1", a.code, email);
    await qualify(first); await evaluateInvitee(first);
    expect((await referralOf(first)).status).toBe("REWARDED");
    await prisma.user.delete({ where: { id: first } });
    const b = await inviter("mailbox_b");
    const again = await register("mb2", b.code, `mailbox${suffix}+again@gmail.com`);
    expect(await referralOf(again)).toMatchObject({ status: "NOT_ELIGIBLE", ineligibleReason: "DUPLICATE_IDENTITY" });
    await qualify(again); await evaluateInvitee(again);
    expect((await user(again)).plan).toBe("FREE");
    expect((await user(b.id)).plan).toBe("FREE");
  });

  it("lets an admin revoke an abusive invite on both sides, taking back only the unused days", async () => {
    const a = await inviter("revoke");
    const admin = await account("revoke_admin", { role: "ADMIN" });
    const invitee = await register("revoke", a.code);
    await qualify(invitee); await evaluateInvitee(invitee);
    const referral = await referralOf(invitee);
    const result = await revokeReferralReward(referral.id, admin.id, "Farming: same device as inviter");
    expect(result.ok).toBe(true);
    expect(isProActive(await user(a.id))).toBe(false);
    expect(isProActive(await user(invitee))).toBe(false);
    expect(await referralOf(invitee)).toMatchObject({ status: "REVOKED", revokedById: admin.id, rewardedEmailHash: referral.inviteeEmailHash });
    expect((await revokeReferralReward(referral.id, admin.id, "again")).ok).toBe(false);
    for (const id of [a.id, invitee]) expect(await prisma.notification.count({ where: { userId: id, title: "一筆邀請獎勵已撤銷" } })).toBe(1);
    expect((await referralOverview(invitee)).welcome).toMatchObject({ stage: "REVOKED" });
  });
});
