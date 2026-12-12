import { createHash, randomBytes } from "node:crypto";
import { Logger } from "@nestjs/common";
import { prisma, Prisma } from "@oj/db";
import type { Referral, User } from "@oj/db";
import {
  accessAfterRefund,
  canonicalEmail,
  maskHandle,
  normalizeReferralCode,
  REFERRAL_CODE_ALPHABET,
  REFERRAL_CODE_LENGTH,
  REFERRAL_LIFETIME_CAP,
  REFERRAL_MONTHLY_CAP,
  REFERRAL_REWARD_DAYS,
  type ReferralAnnouncement,
  type ReferralInviteeView,
  type ReferralOverview,
  type ReferralStage,
} from "@oj/shared";

/**
 * Invite rewards (邀請好友送 Pro).
 *
 * Rules, all enforced here:
 * - Attribution happens once, inside the signup request, for a brand-new account only. The
 *   referral row's unique inviteeId means it can never be re-pointed later.
 * - An invite counts only after the invitee verifies their email AND gets a first AC. Signing up
 *   alone earns nothing: free Pro for merely creating accounts is exactly what ended the earlier
 *   new-member gift.
 * - The new account itself receives no Pro.
 * - Same mailbox (Gmail dots/+tags normalised) as the inviter or as any other existing account,
 *   or a mailbox that was already referred before, never pays out.
 * - At most REFERRAL_MONTHLY_CAP rewards per Taipei calendar month (extra qualified invites queue
 *   for later months) and REFERRAL_LIFETIME_CAP rewards per account.
 * - Rewards use the same entitlement as every other Pro source (plan + planExpiresAt), extended
 *   from the later of now and the current expiry. While the inviter pays for a subscription (or
 *   has a Stripe checkout open), the reward is banked instead and added after the paid period,
 *   so provider billing is never touched.
 *
 * Plain functions over the shared Prisma client rather than an injectable service, so billing,
 * auth and submissions can call them without new module dependencies.
 */

const logger = new Logger("Referrals");

export type ReferralChannel = "PASSWORD" | "GOOGLE";
type Tx = Prisma.TransactionClient;

export function emailDigest(email: string): string {
  return createHash("sha256").update(canonicalEmail(email)).digest("hex");
}

/** Serialises with checkout, webhooks and refunds for the same user (stripe-billing/billing use
 * the same key), so "does this user have a paid subscription" cannot change mid-grant. */
async function lockBilling(tx: Tx, userId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('billing_order'), hashtext(${userId}))`;
}

/** Midnight on the 1st of the current month in Asia/Taipei (fixed UTC+8, no DST). */
export function taipeiMonthStart(now: Date = new Date()): Date {
  const taipei = new Date(+now + 8 * 3600_000);
  return new Date(Date.UTC(taipei.getUTCFullYear(), taipei.getUTCMonth(), 1) - 8 * 3600_000);
}

function formatTaipeiDate(date: Date): string {
  return date.toLocaleDateString("zh-TW", { timeZone: "Asia/Taipei", year: "numeric", month: "2-digit", day: "2-digit" });
}

function generateCode(): string {
  const bytes = randomBytes(REFERRAL_CODE_LENGTH);
  // 256 % 31 leaves a tiny bias; irrelevant for an identifier that only needs to be hard to guess.
  return Array.from(bytes, (b) => REFERRAL_CODE_ALPHABET[b % REFERRAL_CODE_ALPHABET.length]).join("");
}

/** The user's stable invite code, created on first use. */
export async function ensureReferralCode(userId: string): Promise<string> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const existing = await prisma.user.findUnique({ where: { id: userId }, select: { referralCode: true } });
    if (!existing) throw new Error("User not found");
    if (existing.referralCode) return existing.referralCode;
    try {
      // Conditional so two first visits racing each other converge on one code.
      await prisma.user.updateMany({ where: { id: userId, referralCode: null }, data: { referralCode: generateCode() } });
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")) throw error;
    }
  }
  throw new Error("Could not allocate an invite code");
}

export async function findInviter(code: unknown): Promise<{ id: string; handle: string; avatarUrl: string | null } | null> {
  const normalized = normalizeReferralCode(code);
  if (!normalized) return null;
  const inviter = await prisma.user.findUnique({ where: { referralCode: normalized }, select: { id: true, handle: true, avatarUrl: true, deletionRequestedAt: true } });
  return inviter && !inviter.deletionRequestedAt ? { id: inviter.id, handle: inviter.handle, avatarUrl: inviter.avatarUrl } : null;
}

/**
 * Records who invited a just-created account. Called by both signup paths right after the user
 * row is created; never throws into signup (an unknown, expired or self code simply means no
 * attribution). Returns the created referral's status, or null when nothing was recorded.
 */
export async function attributeReferral(input: { inviteeId: string; inviteeEmail: string; code: unknown; channel: ReferralChannel }): Promise<"PENDING" | "NOT_ELIGIBLE" | null> {
  try {
    const inviter = await findInviter(input.code);
    if (!inviter || inviter.id === input.inviteeId) return null;
    const hash = emailDigest(input.inviteeEmail);
    // Any other account behind the same mailbox (the inviter's own a.b@gmail vs ab+x@gmail, or a
    // second account of someone who already has one) means this is not a new person.
    const twins = await prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM users WHERE canonical_email(email) = canonical_email(${input.inviteeEmail}) AND id <> ${input.inviteeId} LIMIT 5`;
    let reason: string | null = null;
    if (twins.some((twin) => twin.id === inviter.id)) reason = "SELF_REFERRAL";
    else if (twins.length > 0) reason = "DUPLICATE_IDENTITY";
    else if (await prisma.referral.findFirst({ where: { inviteeEmailHash: hash }, select: { id: true } })) reason = "DUPLICATE_IDENTITY";
    const referral = await prisma.referral.create({
      data: { inviterId: inviter.id, inviteeId: input.inviteeId, inviteeEmailHash: hash, channel: input.channel,
        status: reason ? "NOT_ELIGIBLE" : "PENDING", ineligibleReason: reason },
    });
    logger.log({ event: "referral_attributed", referralId: referral.id, inviterId: inviter.id, inviteeId: input.inviteeId, channel: input.channel, status: referral.status, reason });
    if (!reason) {
      await prisma.notification.create({ data: {
        userId: input.inviteeId, type: "referral",
        title: `你是由 ${inviter.handle} 邀請加入的`,
        body: input.channel === "GOOGLE"
          ? `完成第一題 AC 後，${inviter.handle} 就會獲得 1 個月 Pro。挑一題簡單的題目開始吧！`
          : `驗證帳號信箱並完成第一題 AC 後，${inviter.handle} 就會獲得 1 個月 Pro。可到「設定 → 安全性」寄送驗證信。`,
        link: input.channel === "GOOGLE" ? "/problems" : "/settings?section=security",
      } }).catch(() => undefined);
    }
    return referral.status as "PENDING" | "NOT_ELIGIBLE";
  } catch (error) {
    // A duplicate inviteeId (P2002) means this account was already attributed: never re-point.
    if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")) {
      logger.error({ event: "referral_attribution_failed", inviteeId: input.inviteeId, error: error instanceof Error ? error.message : String(error) });
    }
    return null;
  }
}

/** Invitees (among `ids`) that currently meet every condition. */
async function qualifiedInvitees(ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const users = await prisma.user.findMany({
    where: { id: { in: ids }, role: "USER", deletionRequestedAt: null, emailVerifiedAt: { not: null } },
    select: { id: true },
  });
  if (users.length === 0) return new Set();
  const solved = await prisma.submission.findMany({
    where: { userId: { in: users.map((u) => u.id) }, verdict: "AC" },
    distinct: ["userId"], select: { userId: true },
  });
  return new Set(solved.map((s) => s.userId));
}

async function solvedAny(ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const solved = await prisma.submission.findMany({ where: { userId: { in: ids }, verdict: "AC" }, distinct: ["userId"], select: { userId: true } });
  return new Set(solved.map((s) => s.userId));
}

/** Marks qualified any of these PENDING referrals whose invitee now meets the conditions, and
 * returns the inviters that may now be owed a reward. */
async function markQualified(referrals: Pick<Referral, "id" | "inviteeId" | "inviterId">[]): Promise<Set<string>> {
  const ok = await qualifiedInvitees(referrals.map((r) => r.inviteeId).filter((id): id is string => !!id));
  const inviters = new Set<string>();
  for (const referral of referrals) {
    if (!referral.inviteeId || !referral.inviterId || !ok.has(referral.inviteeId)) continue;
    await prisma.referral.updateMany({ where: { id: referral.id, status: "PENDING", qualifiedAt: null }, data: { qualifiedAt: new Date() } });
    inviters.add(referral.inviterId);
  }
  return inviters;
}

/**
 * Entry point after anything that can complete an invite: an AC verdict, an email verification.
 * Cheap for the common case (no referral or already done): a single unique lookup.
 */
export async function evaluateInvitee(inviteeId: string): Promise<void> {
  const referral = await prisma.referral.findUnique({ where: { inviteeId }, select: { id: true, inviteeId: true, inviterId: true, status: true, qualifiedAt: true } });
  if (!referral || referral.status !== "PENDING" || !referral.inviterId) return;
  if (!referral.qualifiedAt && !(await markQualified([referral])).size) return;
  await processInviter(referral.inviterId);
}

/** Pro is extended from the later of now and the current expiry, like every other Pro source.
 * One atomic UPDATE under the row lock, so concurrent grants stack instead of overwriting. */
async function extendPro(tx: Tx, userId: string, days: number): Promise<{ startsAt: Date; endsAt: Date }> {
  const rows = await tx.$queryRaw<{ startsAt: Date; endsAt: Date }[]>`
    WITH current AS (
      SELECT id, GREATEST(now() AT TIME ZONE 'UTC', COALESCE("planExpiresAt", now() AT TIME ZONE 'UTC')) AS starts
      FROM users WHERE id = ${userId} FOR UPDATE
    )
    UPDATE users SET "planExpiresAt" = current.starts + make_interval(days => ${days}::int), plan = 'PRO', "updatedAt" = now() AT TIME ZONE 'UTC'
    FROM current WHERE users.id = current.id
    RETURNING current.starts::timestamp(3) AS "startsAt", users."planExpiresAt" AS "endsAt"`;
  if (rows.length === 0) throw new Error("User not found");
  return rows[0];
}

/** A paid subscription is running (or a Stripe checkout could create one at any moment): rewards
 * wait until it ends instead of being swallowed by the provider's own period dates. */
async function hasPaidSubscription(tx: Tx, userId: string, now: Date): Promise<boolean> {
  const [subscriptions, openCheckouts] = await Promise.all([
    tx.subscription.count({ where: { userId, status: "ACTIVE" } }),
    tx.payment.count({ where: { userId, method: "STRIPE", status: "PENDING", stripeCheckoutExpiresAt: { gt: now } } }),
  ]);
  return subscriptions > 0 || openCheckouts > 0;
}

async function applyBankedTx(tx: Tx, userId: string, now: Date): Promise<number> {
  const banked = await tx.referral.findMany({
    where: { inviterId: userId, status: "REWARDED", rewardAppliedAt: null },
    orderBy: [{ rewardedAt: "asc" }, { id: "asc" }],
  });
  if (banked.length === 0 || await hasPaidSubscription(tx, userId, now)) return 0;
  let last: Date | null = null;
  for (const reward of banked) {
    const interval = await extendPro(tx, userId, reward.rewardDays ?? REFERRAL_REWARD_DAYS);
    await tx.referral.update({ where: { id: reward.id }, data: { rewardAppliedAt: now, rewardStartsAt: interval.startsAt, rewardEndsAt: interval.endsAt } });
    last = interval.endsAt;
  }
  const days = banked.reduce((sum, reward) => sum + (reward.rewardDays ?? REFERRAL_REWARD_DAYS), 0);
  await tx.notification.create({ data: {
    userId, type: "referral", title: `存入的 ${days} 天邀請獎勵已開始使用`,
    body: `你的付費訂閱已結束，先前邀請好友存下的 Pro 已接續生效，可使用至 ${formatTaipeiDate(last!)}（台灣時間）。到期不會自動扣款。`,
    link: "/invite",
  } });
  logger.log({ event: "referral_banked_applied", userId, rewards: banked.length, days, planExpiresAt: last?.toISOString() });
  return banked.length;
}

/** Applies banked rewards once the user no longer has a paid subscription. Safe to call often:
 * without banked rewards it is one indexed count. */
export async function applyBankedReferralRewards(userId: string, now = new Date()): Promise<number> {
  const banked = await prisma.referral.count({ where: { inviterId: userId, status: "REWARDED", rewardAppliedAt: null } });
  if (banked === 0) return 0;
  return prisma.$transaction(async (tx) => {
    await lockBilling(tx, userId);
    return applyBankedTx(tx, userId, now);
  });
}

/**
 * Grants every reward this inviter is owed right now, oldest qualification first, within the
 * monthly and lifetime caps. Serialised per inviter and idempotent: each grant is a conditional
 * PENDING -> REWARDED update, and rewardedEmailHash is unique, so retries, concurrent AC
 * callbacks and several API replicas can never pay one invite twice.
 */
export async function processInviter(inviterId: string, now = new Date()): Promise<number> {
  const granted = await prisma.$transaction(async (tx) => {
    await lockBilling(tx, inviterId);
    const inviter = await tx.user.findUnique({ where: { id: inviterId }, select: { id: true, deletionRequestedAt: true } });
    if (!inviter || inviter.deletionRequestedAt) return [] as { id: string; banked: boolean; endsAt: Date | null }[];
    const queue = await tx.referral.findMany({
      where: { inviterId, status: "PENDING", qualifiedAt: { not: null } },
      orderBy: [{ qualifiedAt: "asc" }, { id: "asc" }],
      include: { invitee: { select: { id: true, deletionRequestedAt: true } } },
    });
    const results: { id: string; banked: boolean; endsAt: Date | null }[] = [];
    if (queue.length > 0) {
      let lifetime = await tx.referral.count({ where: { inviterId, status: "REWARDED" } });
      let monthly = await tx.referral.count({ where: { inviterId, status: "REWARDED", rewardedAt: { gte: taipeiMonthStart(now) } } });
      const banked = await hasPaidSubscription(tx, inviterId, now);
      for (const referral of queue) {
        if (lifetime >= REFERRAL_LIFETIME_CAP) {
          await tx.referral.updateMany({ where: { id: referral.id, status: "PENDING" }, data: { status: "NOT_ELIGIBLE", ineligibleReason: "LIFETIME_CAP" } });
          continue;
        }
        if (monthly >= REFERRAL_MONTHLY_CAP) break; // stays queued for next month
        if (!referral.invitee || referral.invitee.deletionRequestedAt) {
          await tx.referral.updateMany({ where: { id: referral.id, status: "PENDING" }, data: { status: "NOT_ELIGIBLE", ineligibleReason: "ACCOUNT_DELETED" } });
          continue;
        }
        if (await tx.referral.findUnique({ where: { rewardedEmailHash: referral.inviteeEmailHash }, select: { id: true } })) {
          await tx.referral.updateMany({ where: { id: referral.id, status: "PENDING" }, data: { status: "NOT_ELIGIBLE", ineligibleReason: "DUPLICATE_IDENTITY" } });
          continue;
        }
        const claimed = await tx.referral.updateMany({
          where: { id: referral.id, status: "PENDING" },
          data: { status: "REWARDED", rewardedAt: now, rewardDays: REFERRAL_REWARD_DAYS, rewardedEmailHash: referral.inviteeEmailHash },
        });
        if (claimed.count === 0) continue;
        let endsAt: Date | null = null;
        if (!banked) {
          const interval = await extendPro(tx, inviterId, REFERRAL_REWARD_DAYS);
          endsAt = interval.endsAt;
          await tx.referral.update({ where: { id: referral.id }, data: { rewardAppliedAt: now, rewardStartsAt: interval.startsAt, rewardEndsAt: interval.endsAt } });
        }
        await tx.notification.create({ data: {
          userId: inviterId, type: "referral",
          title: banked ? "邀請成功！1 個月 Pro 已存入" : "邀請成功！你獲得了 1 個月 Pro",
          body: banked
            ? "你邀請的朋友已完成驗證並解出第一題。因為你目前有付費訂閱，這 1 個月會先存著，訂閱結束後自動接續生效，不會影響扣款。"
            : `你邀請的朋友已完成驗證並解出第一題。Pro 已延長至 ${formatTaipeiDate(endsAt!)}（台灣時間），到期不會自動扣款。`,
          link: "/invite",
        } });
        results.push({ id: referral.id, banked, endsAt });
        lifetime++;
        monthly++;
      }
    }
    await applyBankedTx(tx, inviterId, now);
    return results;
  });
  for (const grant of granted) {
    logger.log({ event: "referral_reward_granted", referralId: grant.id, inviterId, days: REFERRAL_REWARD_DAYS, banked: grant.banked, planExpiresAt: grant.endsAt?.toISOString() ?? null });
  }
  return granted.length;
}

/** Re-checks this inviter's unfinished invites; the safety net behind the AC/verification hooks
 * whenever the inviter looks at their progress. */
export async function refreshInviter(inviterId: string): Promise<void> {
  const pending = await prisma.referral.findMany({
    where: { inviterId, status: "PENDING", qualifiedAt: null }, select: { id: true, inviteeId: true, inviterId: true }, take: 200,
  });
  await markQualified(pending);
  const queued = await prisma.referral.count({ where: { inviterId, status: "PENDING", qualifiedAt: { not: null } } });
  const banked = await prisma.referral.count({ where: { inviterId, status: "REWARDED", rewardAppliedAt: null } });
  if (queued > 0 || banked > 0) await processInviter(inviterId);
}

/** Periodic catch-up: monthly slots that reopened, invites whose hook was missed, and banked
 * rewards whose subscription has ended. Every step is idempotent, so several replicas may run it. */
export async function sweepReferrals(): Promise<void> {
  const missed = await prisma.$queryRaw<{ id: string; inviteeId: string; inviterId: string }[]>`
    SELECT r.id, r."inviteeId", r."inviterId" FROM referrals r JOIN users u ON u.id = r."inviteeId"
    WHERE r.status = 'PENDING' AND r."qualifiedAt" IS NULL AND r."inviterId" IS NOT NULL
      AND u."emailVerifiedAt" IS NOT NULL AND u."deletionRequestedAt" IS NULL
      AND EXISTS (SELECT 1 FROM submissions s WHERE s."userId" = u.id AND s.verdict = 'AC')
    LIMIT 200`;
  const inviters = await markQualified(missed);
  const queued = await prisma.referral.findMany({ where: { status: "PENDING", qualifiedAt: { not: null }, inviterId: { not: null } }, distinct: ["inviterId"], select: { inviterId: true }, take: 200 });
  const banked = await prisma.referral.findMany({ where: { status: "REWARDED", rewardAppliedAt: null, inviterId: { not: null } }, distinct: ["inviterId"], select: { inviterId: true }, take: 200 });
  for (const row of [...queued, ...banked]) if (row.inviterId) inviters.add(row.inviterId);
  for (const inviterId of inviters) {
    await processInviter(inviterId).catch((error) => logger.error({ event: "referral_sweep_failed", inviterId, error: error instanceof Error ? error.message : String(error) }));
  }
}

function stageOf(referral: Referral & { invitee: { emailVerifiedAt: Date | null } | null }, solved: Set<string>): ReferralStage {
  if (referral.status === "REWARDED") return referral.rewardAppliedAt ? "REWARDED" : "BANKED";
  if (referral.status === "REVOKED") return "REVOKED";
  if (referral.status === "NOT_ELIGIBLE") return "NOT_ELIGIBLE";
  if (referral.qualifiedAt) return "QUEUED";
  if (!referral.invitee?.emailVerifiedAt) return "VERIFY_EMAIL";
  return referral.inviteeId && solved.has(referral.inviteeId) ? "QUEUED" : "FIRST_AC";
}

function proActive(user: Pick<User, "plan" | "planExpiresAt" | "isStudent" | "role">, now: Date): boolean {
  return user.role === "ADMIN" || user.isStudent || (user.plan === "PRO" && !!user.planExpiresAt && +user.planExpiresAt > +now);
}

export async function referralOverview(userId: string, now = new Date()): Promise<ReferralOverview> {
  const code = await ensureReferralCode(userId);
  try { await refreshInviter(userId); } catch (error) {
    logger.error({ event: "referral_refresh_failed", inviterId: userId, error: error instanceof Error ? error.message : String(error) });
  }
  const [user, referrals, activeSubscriptions] = await Promise.all([
    prisma.user.findUniqueOrThrow({ where: { id: userId } }),
    prisma.referral.findMany({ where: { inviterId: userId }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 200,
      include: { invitee: { select: { handle: true, emailVerifiedAt: true } } } }),
    prisma.subscription.count({ where: { userId, status: "ACTIVE" } }),
  ]);
  const solved = await solvedAny(referrals.filter((r) => r.status === "PENDING" && r.inviteeId).map((r) => r.inviteeId!));
  const monthStart = taipeiMonthStart(now);
  const [lifetimeUsed, monthlyUsed, counts] = await Promise.all([
    prisma.referral.count({ where: { inviterId: userId, status: "REWARDED" } }),
    prisma.referral.count({ where: { inviterId: userId, status: "REWARDED", rewardedAt: { gte: monthStart } } }),
    prisma.referral.groupBy({ by: ["status"], where: { inviterId: userId }, _count: { _all: true } }),
  ]);
  const queued = await prisma.referral.count({ where: { inviterId: userId, status: "PENDING", qualifiedAt: { not: null } } });
  const byStatus = Object.fromEntries(counts.map((c) => [c.status, c._count._all])) as Partial<Record<string, number>>;
  const registered = counts.reduce((sum, c) => sum + c._count._all, 0);
  const invitees: ReferralInviteeView[] = referrals.map((referral) => ({
    id: referral.id,
    name: referral.invitee ? maskHandle(referral.invitee.handle) : "",
    joinedAt: referral.createdAt.toISOString(),
    stage: stageOf(referral, solved),
    rewardedAt: referral.rewardedAt?.toISOString() ?? null,
  }));
  const pro = proActive(user, now);
  return {
    code,
    rewardDays: REFERRAL_REWARD_DAYS,
    caps: { lifetime: REFERRAL_LIFETIME_CAP, monthly: REFERRAL_MONTHLY_CAP, lifetimeUsed, monthlyUsed },
    counts: { registered, inProgress: (byStatus.PENDING ?? 0) - queued, queued, rewarded: byStatus.REWARDED ?? 0 },
    bankedDays: referrals.filter((r) => r.status === "REWARDED" && !r.rewardAppliedAt).reduce((sum, r) => sum + (r.rewardDays ?? 0), 0),
    plan: pro ? "PRO" : "FREE",
    planExpiresAt: pro && user.planExpiresAt && +user.planExpiresAt > +now ? user.planExpiresAt.toISOString() : null,
    hasActiveSubscription: activeSubscriptions > 0,
    invitees,
  };
}

export async function referralAnnouncement(userId: string): Promise<ReferralAnnouncement | null> {
  const unseen = await prisma.referral.findMany({ where: { inviterId: userId, status: "REWARDED", announcedAt: null }, select: { rewardDays: true, rewardAppliedAt: true } });
  if (unseen.length === 0) return null;
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { planExpiresAt: true } });
  return {
    count: unseen.length,
    days: unseen.reduce((sum, r) => sum + (r.rewardDays ?? 0), 0),
    banked: unseen.some((r) => !r.rewardAppliedAt),
    planExpiresAt: user?.planExpiresAt && +user.planExpiresAt > Date.now() ? user.planExpiresAt.toISOString() : null,
  };
}

export async function acknowledgeReferralAnnouncement(userId: string): Promise<{ ok: true }> {
  await prisma.referral.updateMany({ where: { inviterId: userId, status: "REWARDED", announcedAt: null }, data: { announcedAt: new Date() } });
  return { ok: true };
}

/**
 * Admin action against an abusive reward. Takes back only the part of the reward's Pro interval
 * that has not been used yet (the same arithmetic as a refund), keeps the mailbox marked as
 * already rewarded, and tells the inviter.
 */
export async function revokeReferralReward(referralId: string, adminId: string, reason: string, now = new Date()) {
  const referral = await prisma.referral.findUnique({ where: { id: referralId } });
  if (!referral) return { ok: false as const, error: "NOT_FOUND" as const };
  if (referral.status !== "REWARDED" || !referral.inviterId) return { ok: false as const, error: "NOT_REWARDED" as const };
  const inviterId = referral.inviterId;
  const result = await prisma.$transaction(async (tx) => {
    await lockBilling(tx, inviterId);
    const current = await tx.referral.findUniqueOrThrow({ where: { id: referralId } });
    if (current.status !== "REWARDED") return null;
    await tx.$executeRaw`SELECT 1 FROM users WHERE id = ${inviterId} FOR UPDATE`;
    const user = await tx.user.findUniqueOrThrow({ where: { id: inviterId } });
    let planExpiresAt = user.planExpiresAt;
    if (current.rewardAppliedAt && current.rewardStartsAt && current.rewardEndsAt && user.planExpiresAt) {
      const access = accessAfterRefund(user.planExpiresAt, current.rewardStartsAt, current.rewardEndsAt, now);
      await tx.user.update({ where: { id: inviterId }, data: access });
      planExpiresAt = access.planExpiresAt;
    }
    await tx.referral.update({ where: { id: referralId }, data: { status: "REVOKED", revokedAt: now, revokedById: adminId, revokeReason: reason } });
    await tx.notification.create({ data: {
      userId: inviterId, type: "referral", title: "一筆邀請獎勵已撤銷",
      body: "經審核，這筆邀請不符合「邀請新朋友」的規則，尚未使用的 Pro 天數已收回。如有疑問，請透過常見問題頁聯絡我們。",
      link: "/invite",
    } });
    return planExpiresAt;
  });
  if (result === null) return { ok: false as const, error: "NOT_REWARDED" as const };
  logger.warn({ event: "referral_reward_revoked", referralId, inviterId, adminId, applied: !!referral.rewardAppliedAt, planExpiresAt: result?.toISOString() ?? null });
  return { ok: true as const, planExpiresAt: result };
}

export async function adminListReferrals(filter: { status?: Referral["status"]; q?: string }) {
  const q = filter.q?.trim();
  const rows = await prisma.referral.findMany({
    where: {
      ...(filter.status ? { status: filter.status } : {}),
      ...(q ? { OR: [{ inviter: { handle: { contains: q, mode: "insensitive" } } }, { invitee: { handle: { contains: q, mode: "insensitive" } } }] } : {}),
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 200,
    include: { inviter: { select: { id: true, handle: true } }, invitee: { select: { id: true, handle: true, emailVerifiedAt: true } } },
  });
  const inviterIds = [...new Set(rows.map((r) => r.inviterId).filter((id): id is string => !!id))];
  const nearby = inviterIds.length
    ? await prisma.referral.findMany({ where: { inviterId: { in: inviterIds } }, select: { id: true, inviterId: true, createdAt: true } })
    : [];
  const [rewarded, banked, revoked, monthly] = await Promise.all([
    prisma.referral.count({ where: { status: "REWARDED" } }),
    prisma.referral.count({ where: { status: "REWARDED", rewardAppliedAt: null } }),
    prisma.referral.count({ where: { status: "REVOKED" } }),
    prisma.referral.count({ where: { status: "REWARDED", rewardedAt: { gte: taipeiMonthStart() } } }),
  ]);
  return {
    summary: { rewarded, banked, revoked, rewardedThisMonth: monthly },
    items: rows.map((row) => ({
      id: row.id,
      inviter: row.inviter,
      invitee: row.invitee ? { id: row.invitee.id, handle: row.invitee.handle, emailVerified: !!row.invitee.emailVerifiedAt } : null,
      channel: row.channel, status: row.status, ineligibleReason: row.ineligibleReason,
      createdAt: row.createdAt.toISOString(), qualifiedAt: row.qualifiedAt?.toISOString() ?? null,
      rewardedAt: row.rewardedAt?.toISOString() ?? null, rewardAppliedAt: row.rewardAppliedAt?.toISOString() ?? null,
      rewardDays: row.rewardDays, revokedAt: row.revokedAt?.toISOString() ?? null, revokeReason: row.revokeReason,
      inviterBurst: nearby.filter((other) => other.inviterId === row.inviterId && other.id !== row.id && Math.abs(+other.createdAt - +row.createdAt) <= 3600_000).length,
    })),
  };
}
