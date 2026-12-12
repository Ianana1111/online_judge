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
  REFERRAL_REWARD_DAYS,
  type ReferralAnnouncement,
  type ReferralInviteeView,
  type ReferralOverview,
  type ReferralStage,
  type ReferralWelcome,
} from "@oj/shared";

/**
 * Invite rewards (邀請好友送 Pro).
 *
 * Rules, all enforced here:
 * - Attribution happens once, inside the signup request, for a brand-new account only. The
 *   referral row's unique inviteeId means it can never be re-pointed later.
 * - An invite completes only after the invitee verifies their email AND gets a first AC. Signing
 *   up alone earns nothing: free Pro for merely creating accounts is exactly what ended the
 *   earlier new-member gift.
 * - At that moment BOTH sides get REFERRAL_REWARD_DAYS of Pro, in one transaction: the friend
 *   (their welcome month) and the inviter.
 * - The inviter earns at most REFERRAL_LIFETIME_CAP rewards, ever. Friends who complete after that
 *   still get their own month; the friend's reward never counts toward the cap.
 * - Same mailbox (Gmail dots/+tags normalised) as the inviter or as any other existing account,
 *   or a mailbox that was already referred before, pays out to nobody.
 * - Rewards use the same entitlement as every other Pro source (plan + planExpiresAt), extended
 *   from the later of now and the current expiry. While a recipient pays for a subscription (or
 *   has a Stripe checkout open), their reward is banked instead and added after the paid period,
 *   so provider billing is never touched.
 *
 * Plain functions over the shared Prisma client rather than an injectable service, so billing,
 * auth and submissions can call them without new module dependencies.
 */

const logger = new Logger("Referrals");

export type ReferralChannel = "PASSWORD" | "GOOGLE";
type Tx = Prisma.TransactionClient;
type Side = "inviter" | "invitee";

export function emailDigest(email: string): string {
  return createHash("sha256").update(canonicalEmail(email)).digest("hex");
}

/** Serialises with checkout, webhooks and refunds for the same user (stripe-billing/billing use
 * the same key), so "does this user have a paid subscription" cannot change mid-grant. Several
 * users are always locked in id order, so two grants touching the same pair cannot deadlock. */
async function lockBilling(tx: Tx, ...userIds: (string | null | undefined)[]) {
  const ids = [...new Set(userIds.filter((id): id is string => !!id))].sort();
  for (const id of ids) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('billing_order'), hashtext(${id}))`;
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
        title: `${inviter.handle} 邀請你加入，你們都能獲得 1 個月 Pro`,
        body: input.channel === "GOOGLE"
          ? `完成第一題 AC 後，你和 ${inviter.handle} 都會獲得 1 個月 Pro。挑一題簡單的題目開始吧！`
          : `驗證帳號信箱並完成第一題 AC 後，你和 ${inviter.handle} 都會獲得 1 個月 Pro。可到「設定 → 安全性」寄送驗證信。`,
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

async function solvedAny(ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const solved = await prisma.submission.findMany({ where: { userId: { in: ids }, verdict: "AC" }, distinct: ["userId"], select: { userId: true } });
  return new Set(solved.map((s) => s.userId));
}

/** Invitees (among `ids`) that currently meet every condition. */
async function qualifiedInvitees(ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const users = await prisma.user.findMany({
    where: { id: { in: ids }, role: "USER", deletionRequestedAt: null, emailVerifiedAt: { not: null } },
    select: { id: true },
  });
  return solvedAny(users.map((u) => u.id));
}

/** Marks qualified any of these PENDING referrals whose invitee now meets the conditions, and
 * returns the ids that are now ready to be granted. */
async function markQualified(referrals: Pick<Referral, "id" | "inviteeId">[]): Promise<string[]> {
  const ok = await qualifiedInvitees(referrals.map((r) => r.inviteeId).filter((id): id is string => !!id));
  const ready: string[] = [];
  for (const referral of referrals) {
    if (!referral.inviteeId || !ok.has(referral.inviteeId)) continue;
    await prisma.referral.updateMany({ where: { id: referral.id, status: "PENDING", qualifiedAt: null }, data: { qualifiedAt: new Date() } });
    ready.push(referral.id);
  }
  return ready;
}

/**
 * Entry point after anything that can complete an invite: an AC verdict, an email verification.
 * Cheap for the common case (no referral or already done): a single unique lookup.
 */
export async function evaluateInvitee(inviteeId: string): Promise<void> {
  const referral = await prisma.referral.findUnique({ where: { inviteeId }, select: { id: true, inviteeId: true, status: true, qualifiedAt: true } });
  if (!referral || referral.status !== "PENDING") return;
  if (!referral.qualifiedAt && (await markQualified([referral])).length === 0) return;
  await grantReferral(referral.id);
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

/** Adds one side's days now and records the interval, so a revoke can take back what is unused. */
async function applySide(tx: Tx, referralId: string, side: Side, userId: string, days: number, now: Date) {
  const interval = await extendPro(tx, userId, days);
  await tx.referral.update({ where: { id: referralId }, data: side === "inviter"
    ? { inviterRewardAppliedAt: now, inviterRewardStartsAt: interval.startsAt, inviterRewardEndsAt: interval.endsAt }
    : { inviteeRewardAppliedAt: now, inviteeRewardStartsAt: interval.startsAt, inviteeRewardEndsAt: interval.endsAt } });
  return interval;
}

/** Rewards banked for this user on either side (they paid at grant time). Caller holds the lock. */
async function applyBankedTx(tx: Tx, userId: string, now: Date): Promise<number> {
  const [asInviter, asInvitee] = await Promise.all([
    tx.referral.findMany({ where: { inviterId: userId, status: "REWARDED", inviterRewardDays: { not: null }, inviterRewardAppliedAt: null }, orderBy: [{ rewardedAt: "asc" }, { id: "asc" }] }),
    tx.referral.findMany({ where: { inviteeId: userId, status: "REWARDED", inviteeRewardDays: { not: null }, inviteeRewardAppliedAt: null } }),
  ]);
  const banked = [...asInvitee.map((r) => ({ id: r.id, side: "invitee" as const, days: r.inviteeRewardDays! })), ...asInviter.map((r) => ({ id: r.id, side: "inviter" as const, days: r.inviterRewardDays! }))];
  if (banked.length === 0 || await hasPaidSubscription(tx, userId, now)) return 0;
  let last: Date | null = null;
  for (const reward of banked) last = (await applySide(tx, reward.id, reward.side, userId, reward.days, now)).endsAt;
  const days = banked.reduce((sum, reward) => sum + reward.days, 0);
  await tx.notification.create({ data: {
    userId, type: "referral", title: `存入的 ${days} 天邀請獎勵已開始使用`,
    body: `你的付費訂閱已結束，先前存下的邀請獎勵 Pro 已接續生效，可使用至 ${formatTaipeiDate(last!)}（台灣時間）。到期不會自動扣款。`,
    link: "/invite",
  } });
  logger.log({ event: "referral_banked_applied", userId, rewards: banked.length, days, planExpiresAt: last?.toISOString() });
  return banked.length;
}

function bankedWhere(userId: string): Prisma.ReferralWhereInput {
  return { status: "REWARDED", OR: [
    { inviterId: userId, inviterRewardDays: { not: null }, inviterRewardAppliedAt: null },
    { inviteeId: userId, inviteeRewardDays: { not: null }, inviteeRewardAppliedAt: null },
  ] };
}

/** Applies banked rewards once the user no longer has a paid subscription. Safe to call often:
 * without banked rewards it is one indexed count. */
export async function applyBankedReferralRewards(userId: string, now = new Date()): Promise<number> {
  if (await prisma.referral.count({ where: bankedWhere(userId) }) === 0) return 0;
  return prisma.$transaction(async (tx) => {
    await lockBilling(tx, userId);
    return applyBankedTx(tx, userId, now);
  });
}

/** Banked days still waiting for this user, on both sides. */
export async function bankedReferralDays(userId: string): Promise<number> {
  const rows = await prisma.referral.findMany({ where: bankedWhere(userId), select: { inviterId: true, inviteeId: true, inviterRewardDays: true, inviteeRewardDays: true, inviterRewardAppliedAt: true, inviteeRewardAppliedAt: true } });
  return rows.reduce((sum, r) => sum
    + (r.inviterId === userId && !r.inviterRewardAppliedAt ? r.inviterRewardDays ?? 0 : 0)
    + (r.inviteeId === userId && !r.inviteeRewardAppliedAt ? r.inviteeRewardDays ?? 0 : 0), 0);
}

/** Rewards that count toward the inviter's lifetime cap. A revoked reward still counts, so a
 * revoke can never be used to free a slot for more farming. */
function inviterRewardsWhere(inviterId: string): Prisma.ReferralWhereInput {
  return { inviterId, inviterRewardDays: { not: null }, status: { in: ["REWARDED", "REVOKED"] } };
}

/**
 * Grants a qualified invite: the friend's welcome month and, within the lifetime cap, the
 * inviter's month, in one transaction under both users' billing locks. Idempotent: the grant is
 * a conditional PENDING -> REWARDED update, and rewardedEmailHash is unique, so retries,
 * concurrent AC callbacks and several API replicas can never pay one invite twice. Returns
 * whether this call granted it.
 */
export async function grantReferral(referralId: string, now = new Date()): Promise<boolean> {
  const peek = await prisma.referral.findUnique({ where: { id: referralId }, select: { inviterId: true, inviteeId: true, status: true } });
  if (!peek || peek.status !== "PENDING" || !peek.inviteeId) return false;
  const outcome = await prisma.$transaction(async (tx) => {
    await lockBilling(tx, peek.inviterId, peek.inviteeId);
    const referral = await tx.referral.findUnique({ where: { id: referralId }, include: {
      invitee: { select: { id: true, deletionRequestedAt: true } },
      inviter: { select: { id: true, handle: true, deletionRequestedAt: true } },
    } });
    if (!referral || referral.status !== "PENDING" || !referral.qualifiedAt) return null;
    const invitee = referral.invitee;
    if (!invitee || invitee.deletionRequestedAt) {
      await tx.referral.updateMany({ where: { id: referralId, status: "PENDING" }, data: { status: "NOT_ELIGIBLE", ineligibleReason: "ACCOUNT_DELETED" } });
      return null;
    }
    if (await tx.referral.findUnique({ where: { rewardedEmailHash: referral.inviteeEmailHash }, select: { id: true } })) {
      await tx.referral.updateMany({ where: { id: referralId, status: "PENDING" }, data: { status: "NOT_ELIGIBLE", ineligibleReason: "DUPLICATE_IDENTITY" } });
      return null;
    }
    const inviter = referral.inviter && !referral.inviter.deletionRequestedAt ? referral.inviter : null;
    const inviterEarns = !!inviter && await tx.referral.count({ where: inviterRewardsWhere(inviter.id) }) < REFERRAL_LIFETIME_CAP;
    const claimed = await tx.referral.updateMany({
      where: { id: referralId, status: "PENDING" },
      data: { status: "REWARDED", rewardedAt: now, rewardedEmailHash: referral.inviteeEmailHash,
        inviteeRewardDays: REFERRAL_REWARD_DAYS, inviterRewardDays: inviterEarns ? REFERRAL_REWARD_DAYS : null },
    });
    if (claimed.count === 0) return null;

    const inviteeBanked = await hasPaidSubscription(tx, invitee.id, now);
    const inviteeEnds = inviteeBanked ? null : (await applySide(tx, referralId, "invitee", invitee.id, REFERRAL_REWARD_DAYS, now)).endsAt;
    const from = inviter?.handle ?? "邀請你的朋友";
    await tx.notification.create({ data: {
      userId: invitee.id, type: "referral",
      title: inviteeBanked ? "歡迎禮：1 個月 Pro 已存入" : "歡迎禮：你獲得了 1 個月 Pro",
      body: inviteeBanked
        ? `感謝你透過 ${from} 的邀請加入並解出第一題。因為你目前有付費訂閱，這 1 個月會先存著，訂閱結束後自動接續生效，不會影響扣款。`
        : `感謝你透過 ${from} 的邀請加入並解出第一題。Pro 可使用至 ${formatTaipeiDate(inviteeEnds!)}（台灣時間），到期不會自動扣款。`,
      link: "/invite",
    } });

    let inviterBanked = false, inviterEnds: Date | null = null;
    if (inviter && inviterEarns) {
      inviterBanked = await hasPaidSubscription(tx, inviter.id, now);
      if (!inviterBanked) inviterEnds = (await applySide(tx, referralId, "inviter", inviter.id, REFERRAL_REWARD_DAYS, now)).endsAt;
      await tx.notification.create({ data: {
        userId: inviter.id, type: "referral",
        title: inviterBanked ? "邀請成功！1 個月 Pro 已存入" : "邀請成功！你獲得了 1 個月 Pro",
        body: inviterBanked
          ? "你邀請的朋友已完成驗證並解出第一題，你們各獲得 1 個月 Pro。因為你目前有付費訂閱，你的這 1 個月會先存著，訂閱結束後自動接續生效，不會影響扣款。"
          : `你邀請的朋友已完成驗證並解出第一題，你們各獲得 1 個月 Pro。你的 Pro 已延長至 ${formatTaipeiDate(inviterEnds!)}（台灣時間），到期不會自動扣款。`,
        link: "/invite",
      } });
    } else if (inviter) {
      await tx.notification.create({ data: {
        userId: inviter.id, type: "referral", title: "又有一位朋友加入了",
        body: `你邀請的朋友已完成驗證並解出第一題，並獲得了 1 個月 Pro。你已經領滿 ${REFERRAL_LIFETIME_CAP} 個月的邀請獎勵，這次你不會再獲得 Pro，謝謝你持續推薦 judge.！`,
        link: "/invite",
      } });
    }
    return { inviterId: inviter?.id ?? null, inviteeId: invitee.id, inviterEarns, inviterBanked, inviterEnds, inviteeBanked, inviteeEnds };
  });
  if (!outcome) return false;
  logger.log({ event: "referral_reward_granted", referralId, days: REFERRAL_REWARD_DAYS,
    inviteeId: outcome.inviteeId, inviteeBanked: outcome.inviteeBanked, inviteePlanExpiresAt: outcome.inviteeEnds?.toISOString() ?? null,
    inviterId: outcome.inviterId, inviterRewarded: outcome.inviterEarns, inviterBanked: outcome.inviterBanked, inviterPlanExpiresAt: outcome.inviterEnds?.toISOString() ?? null });
  return true;
}

/** Re-checks this user's unfinished invites (both the ones they sent and their own) and applies
 * anything banked; the safety net behind the AC/verification hooks whenever they look at it. */
export async function refreshReferrals(userId: string): Promise<void> {
  const pending = await prisma.referral.findMany({
    where: { status: "PENDING", OR: [{ inviterId: userId }, { inviteeId: userId }] }, select: { id: true, inviteeId: true, qualifiedAt: true }, take: 200,
  });
  const ready = [...pending.filter((r) => r.qualifiedAt).map((r) => r.id), ...await markQualified(pending.filter((r) => !r.qualifiedAt))];
  for (const id of ready) await grantReferral(id);
  await applyBankedReferralRewards(userId);
}

/** Periodic catch-up: invites whose hook was missed or whose grant was interrupted, and banked
 * rewards whose subscription has ended. Every step is idempotent, so several replicas may run it. */
export async function sweepReferrals(): Promise<void> {
  const missed = await prisma.$queryRaw<{ id: string; inviteeId: string }[]>`
    SELECT r.id, r."inviteeId" FROM referrals r JOIN users u ON u.id = r."inviteeId"
    WHERE r.status = 'PENDING' AND r."qualifiedAt" IS NULL
      AND u."emailVerifiedAt" IS NOT NULL AND u."deletionRequestedAt" IS NULL
      AND EXISTS (SELECT 1 FROM submissions s WHERE s."userId" = u.id AND s.verdict = 'AC')
    LIMIT 200`;
  await markQualified(missed);
  const ready = await prisma.referral.findMany({ where: { status: "PENDING", qualifiedAt: { not: null } }, select: { id: true }, take: 200 });
  for (const { id } of ready) {
    await grantReferral(id).catch((error) => logger.error({ event: "referral_sweep_failed", referralId: id, error: error instanceof Error ? error.message : String(error) }));
  }
  const [inviters, invitees] = await Promise.all([
    prisma.referral.findMany({ where: { status: "REWARDED", inviterRewardDays: { not: null }, inviterRewardAppliedAt: null, inviterId: { not: null } }, distinct: ["inviterId"], select: { inviterId: true }, take: 200 }),
    prisma.referral.findMany({ where: { status: "REWARDED", inviteeRewardDays: { not: null }, inviteeRewardAppliedAt: null, inviteeId: { not: null } }, select: { inviteeId: true }, take: 200 }),
  ]);
  const users = new Set([...inviters.map((r) => r.inviterId!), ...invitees.map((r) => r.inviteeId!)]);
  for (const userId of users) {
    await applyBankedReferralRewards(userId).catch((error) => logger.error({ event: "referral_sweep_failed", userId, error: error instanceof Error ? error.message : String(error) }));
  }
}

function stageOf(referral: Referral & { invitee: { emailVerifiedAt: Date | null } | null }, solved: Set<string>): ReferralStage {
  if (referral.status === "REWARDED") {
    if (referral.inviterRewardDays === null) return "CAP_REACHED";
    return referral.inviterRewardAppliedAt ? "REWARDED" : "BANKED";
  }
  if (referral.status === "REVOKED") return "REVOKED";
  if (referral.status === "NOT_ELIGIBLE") return "NOT_ELIGIBLE";
  if (referral.qualifiedAt) return "PROCESSING";
  if (!referral.invitee?.emailVerifiedAt) return "VERIFY_EMAIL";
  return referral.inviteeId && solved.has(referral.inviteeId) ? "PROCESSING" : "FIRST_AC";
}

async function welcomeOf(userId: string, emailVerified: boolean): Promise<ReferralWelcome | null> {
  const referral = await prisma.referral.findUnique({ where: { inviteeId: userId }, include: { inviter: { select: { handle: true } } } });
  if (!referral) return null;
  let stage: ReferralWelcome["stage"];
  if (referral.status === "REWARDED") stage = referral.inviteeRewardAppliedAt ? "REWARDED" : "BANKED";
  else if (referral.status === "REVOKED" || referral.status === "NOT_ELIGIBLE") stage = referral.status;
  else if (referral.qualifiedAt) stage = "PROCESSING";
  else if (!emailVerified) stage = "VERIFY_EMAIL";
  else stage = (await solvedAny([userId])).has(userId) ? "PROCESSING" : "FIRST_AC";
  return { inviterHandle: referral.inviter?.handle ?? null, stage, rewardDays: referral.inviteeRewardDays ?? REFERRAL_REWARD_DAYS };
}

function proActive(user: Pick<User, "plan" | "planExpiresAt" | "isStudent" | "role">, now: Date): boolean {
  return user.role === "ADMIN" || user.isStudent || (user.plan === "PRO" && !!user.planExpiresAt && +user.planExpiresAt > +now);
}

export async function referralOverview(userId: string, now = new Date()): Promise<ReferralOverview> {
  const code = await ensureReferralCode(userId);
  try { await refreshReferrals(userId); } catch (error) {
    logger.error({ event: "referral_refresh_failed", userId, error: error instanceof Error ? error.message : String(error) });
  }
  const [user, referrals, activeSubscriptions, lifetimeUsed, bankedDays] = await Promise.all([
    prisma.user.findUniqueOrThrow({ where: { id: userId } }),
    prisma.referral.findMany({ where: { inviterId: userId }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 200,
      include: { invitee: { select: { handle: true, emailVerifiedAt: true } } } }),
    prisma.subscription.count({ where: { userId, status: "ACTIVE" } }),
    prisma.referral.count({ where: inviterRewardsWhere(userId) }),
    bankedReferralDays(userId),
  ]);
  const solved = await solvedAny(referrals.filter((r) => r.status === "PENDING" && r.inviteeId).map((r) => r.inviteeId!));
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
    caps: { lifetime: REFERRAL_LIFETIME_CAP, lifetimeUsed: Math.min(lifetimeUsed, REFERRAL_LIFETIME_CAP) },
    counts: {
      registered: referrals.length,
      inProgress: invitees.filter((i) => ["VERIFY_EMAIL", "FIRST_AC", "PROCESSING"].includes(i.stage)).length,
      rewarded: invitees.filter((i) => i.stage === "REWARDED" || i.stage === "BANKED").length,
      overCap: invitees.filter((i) => i.stage === "CAP_REACHED").length,
    },
    bankedDays,
    plan: pro ? "PRO" : "FREE",
    planExpiresAt: pro && user.planExpiresAt && +user.planExpiresAt > +now ? user.planExpiresAt.toISOString() : null,
    hasActiveSubscription: activeSubscriptions > 0,
    invitees,
    welcome: await welcomeOf(userId, !!user.emailVerifiedAt),
  };
}

export async function referralAnnouncement(userId: string): Promise<ReferralAnnouncement | null> {
  const [asInviter, asInvitee] = await Promise.all([
    prisma.referral.findMany({ where: { inviterId: userId, status: "REWARDED", inviterRewardDays: { not: null }, inviterAnnouncedAt: null }, select: { inviterRewardDays: true, inviterRewardAppliedAt: true } }),
    prisma.referral.findFirst({ where: { inviteeId: userId, status: "REWARDED", inviteeAnnouncedAt: null }, select: { inviteeRewardDays: true, inviteeRewardAppliedAt: true, inviter: { select: { handle: true } } } }),
  ]);
  if (asInviter.length === 0 && !asInvitee) return null;
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { planExpiresAt: true } });
  return {
    invitee: asInvitee ? { days: asInvitee.inviteeRewardDays ?? REFERRAL_REWARD_DAYS, banked: !asInvitee.inviteeRewardAppliedAt, inviterHandle: asInvitee.inviter?.handle ?? null } : null,
    inviter: asInviter.length ? {
      count: asInviter.length,
      days: asInviter.reduce((sum, r) => sum + (r.inviterRewardDays ?? 0), 0),
      banked: asInviter.some((r) => !r.inviterRewardAppliedAt),
    } : null,
    planExpiresAt: user?.planExpiresAt && +user.planExpiresAt > Date.now() ? user.planExpiresAt.toISOString() : null,
  };
}

export async function acknowledgeReferralAnnouncement(userId: string): Promise<{ ok: true }> {
  const now = new Date();
  await prisma.referral.updateMany({ where: { inviterId: userId, status: "REWARDED", inviterAnnouncedAt: null }, data: { inviterAnnouncedAt: now } });
  await prisma.referral.updateMany({ where: { inviteeId: userId, status: "REWARDED", inviteeAnnouncedAt: null }, data: { inviteeAnnouncedAt: now } });
  return { ok: true };
}

/** Takes back the unused part of one side's applied interval (the same arithmetic as a refund).
 * A banked reward that was never applied simply never will be. */
async function takeBack(tx: Tx, userId: string, startsAt: Date | null, endsAt: Date | null, appliedAt: Date | null, now: Date): Promise<Date | null> {
  await tx.$executeRaw`SELECT 1 FROM users WHERE id = ${userId} FOR UPDATE`;
  const user = await tx.user.findUnique({ where: { id: userId } });
  if (!user) return null;
  if (!appliedAt || !startsAt || !endsAt || !user.planExpiresAt) return user.planExpiresAt;
  const access = accessAfterRefund(user.planExpiresAt, startsAt, endsAt, now);
  await tx.user.update({ where: { id: userId }, data: access });
  return access.planExpiresAt;
}

/**
 * Admin action against an abusive invite. Revokes BOTH sides at once: the pair was granted as one
 * event, and farming almost always means one person controls both accounts, so a half-revoke would
 * leave the abuser holding the other half. Takes back only what is still unused on each side,
 * keeps the mailbox marked as already rewarded, still counts toward the inviter's cap, and tells
 * both users.
 */
export async function revokeReferralReward(referralId: string, adminId: string, reason: string, now = new Date()) {
  const referral = await prisma.referral.findUnique({ where: { id: referralId } });
  if (!referral) return { ok: false as const, error: "NOT_FOUND" as const };
  if (referral.status !== "REWARDED") return { ok: false as const, error: "NOT_REWARDED" as const };
  const result = await prisma.$transaction(async (tx) => {
    await lockBilling(tx, referral.inviterId, referral.inviteeId);
    const current = await tx.referral.findUniqueOrThrow({ where: { id: referralId } });
    if (current.status !== "REWARDED") return null;
    const inviterExpiry = current.inviterId && current.inviterRewardDays
      ? await takeBack(tx, current.inviterId, current.inviterRewardStartsAt, current.inviterRewardEndsAt, current.inviterRewardAppliedAt, now) : undefined;
    const inviteeExpiry = current.inviteeId && current.inviteeRewardDays
      ? await takeBack(tx, current.inviteeId, current.inviteeRewardStartsAt, current.inviteeRewardEndsAt, current.inviteeRewardAppliedAt, now) : undefined;
    await tx.referral.update({ where: { id: referralId }, data: { status: "REVOKED", revokedAt: now, revokedById: adminId, revokeReason: reason } });
    const body = "經審核，這筆邀請不符合「邀請新朋友」的規則，相關的邀請獎勵已撤銷，尚未使用的 Pro 天數已收回。如有疑問，請透過常見問題頁聯絡我們。";
    for (const userId of [current.inviterRewardDays ? current.inviterId : null, current.inviteeId]) {
      if (userId) await tx.notification.create({ data: { userId, type: "referral", title: "一筆邀請獎勵已撤銷", body, link: "/invite" } });
    }
    return { inviterExpiry, inviteeExpiry };
  });
  if (result === null) return { ok: false as const, error: "NOT_REWARDED" as const };
  logger.warn({ event: "referral_reward_revoked", referralId, adminId, inviterId: referral.inviterId, inviteeId: referral.inviteeId,
    inviterPlanExpiresAt: result.inviterExpiry?.toISOString() ?? null, inviteePlanExpiresAt: result.inviteeExpiry?.toISOString() ?? null });
  return { ok: true as const, inviterPlanExpiresAt: result.inviterExpiry ?? null, inviteePlanExpiresAt: result.inviteeExpiry ?? null };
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
  const [rewarded, banked, revoked, overCap] = await Promise.all([
    prisma.referral.count({ where: { status: "REWARDED" } }),
    prisma.referral.count({ where: { status: "REWARDED", OR: [
      { inviterRewardDays: { not: null }, inviterRewardAppliedAt: null },
      { inviteeRewardDays: { not: null }, inviteeRewardAppliedAt: null },
    ] } }),
    prisma.referral.count({ where: { status: "REVOKED" } }),
    prisma.referral.count({ where: { status: "REWARDED", inviterRewardDays: null } }),
  ]);
  return {
    summary: { rewarded, banked, revoked, overCap },
    items: rows.map((row) => ({
      id: row.id,
      inviter: row.inviter,
      invitee: row.invitee ? { id: row.invitee.id, handle: row.invitee.handle, emailVerified: !!row.invitee.emailVerifiedAt } : null,
      channel: row.channel, status: row.status, ineligibleReason: row.ineligibleReason,
      createdAt: row.createdAt.toISOString(), qualifiedAt: row.qualifiedAt?.toISOString() ?? null,
      rewardedAt: row.rewardedAt?.toISOString() ?? null,
      inviterRewardDays: row.inviterRewardDays, inviterRewardAppliedAt: row.inviterRewardAppliedAt?.toISOString() ?? null,
      inviteeRewardDays: row.inviteeRewardDays, inviteeRewardAppliedAt: row.inviteeRewardAppliedAt?.toISOString() ?? null,
      revokedAt: row.revokedAt?.toISOString() ?? null, revokeReason: row.revokeReason,
      inviterBurst: nearby.filter((other) => other.inviterId === row.inviterId && other.id !== row.id && Math.abs(+other.createdAt - +row.createdAt) <= 3600_000).length,
    })),
  };
}
