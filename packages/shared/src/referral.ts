import { z } from "zod";

/** Invite rewards ("邀請好友送 Pro"). The rules live here so the API that enforces them and the
 * pages that explain them can never disagree. */

/** A successful invite gives this many days of Pro (shown as "1 個月") to BOTH sides: the friend
 * who joined and the inviter. The same 30-day unit the rest of billing uses for a month. */
export const REFERRAL_REWARD_DAYS = 30;
/** Rewards an inviter can ever earn: three successful invites, three months. Further friends can
 * still join through the link and still get their own month, but the inviter earns nothing more.
 * The friend's reward never counts toward this cap. */
export const REFERRAL_LIFETIME_CAP = 3;
/** How long an invite link click is remembered in the browser before signing up. */
export const REFERRAL_ATTRIBUTION_DAYS = 30;

/** Codes avoid look-alike characters (0/O, 1/I/L) so they survive being read aloud or retyped. */
export const REFERRAL_CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
export const REFERRAL_CODE_LENGTH = 8;
export const REFERRAL_CODE_PATTERN = /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{8}$/;

/** Accepts any casing and surrounding whitespace; anything else is "no code" rather than an error,
 * so a mangled link never blocks a signup. */
export function normalizeReferralCode(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const code = value.trim().toUpperCase();
  return REFERRAL_CODE_PATTERN.test(code) ? code : null;
}

/** Signup bodies may carry a code; a malformed one is silently dropped instead of rejecting the
 * whole registration. */
export const referralCodeField = z.unknown().transform((value) => normalizeReferralCode(value) ?? undefined);

const GMAIL_DOMAINS = new Set(["gmail.com", "googlemail.com"]);

/** The mailbox an address actually delivers to, for telling "the same person again" apart from a
 * new invitee: case and surrounding space are ignored, a "+tag" suffix is dropped (Gmail,
 * Outlook, iCloud and most providers deliver those to the base mailbox), and for Gmail dots are
 * ignored and googlemail.com is gmail.com. Must match the SQL canonical_email() function in the
 * referrals migration, which the existing-account check uses through an index. */
export function canonicalEmail(address: string): string {
  const email = address.trim().toLowerCase();
  const at = email.lastIndexOf("@");
  if (at <= 0) return email;
  const domain = email.slice(at + 1);
  let local = email.slice(0, at);
  const plus = local.indexOf("+");
  if (plus > 0) local = local.slice(0, plus);
  if (GMAIL_DOMAINS.has(domain)) {
    const undotted = local.replace(/\./g, "");
    return `${undotted || local}@gmail.com`;
  }
  return `${local}@${domain}`;
}

/** Shows enough of a handle to recognise a friend without publishing it in full. */
export function maskHandle(handle: string): string {
  const chars = Array.from(handle);
  if (chars.length <= 2) return `${chars[0] ?? ""}•••`;
  if (chars.length <= 4) return `${chars[0]}•••${chars[chars.length - 1]}`;
  return `${chars.slice(0, 2).join("")}•••${chars[chars.length - 1]}`;
}

export type ReferralStatus = "PENDING" | "REWARDED" | "NOT_ELIGIBLE" | "REVOKED";

/** Where one invitee stands, as the inviter's progress list shows it. */
export type ReferralStage =
  | "VERIFY_EMAIL" // signed up, email not verified yet
  | "FIRST_AC" // verified, has not solved a problem yet
  | "PROCESSING" // met every condition; the rewards are being granted right now
  | "REWARDED" // the inviter's month was added
  | "BANKED" // the inviter's month is stored; starts after their paid subscription ends
  | "CAP_REACHED" // the friend joined and got their month; the inviter had already earned the maximum
  | "NOT_ELIGIBLE"
  | "REVOKED";

export interface ReferralInviteeView {
  id: string;
  name: string;
  joinedAt: string;
  stage: ReferralStage;
  rewardedAt: string | null;
}

/** The signed-in user's own welcome month, when they joined through someone's link. */
export interface ReferralWelcome {
  inviterHandle: string | null;
  stage: "VERIFY_EMAIL" | "FIRST_AC" | "PROCESSING" | "REWARDED" | "BANKED" | "NOT_ELIGIBLE" | "REVOKED";
  rewardDays: number;
}

export interface ReferralOverview {
  code: string;
  rewardDays: number;
  caps: { lifetime: number; lifetimeUsed: number };
  /** overCap: friends who completed after the inviter had reached the cap (they still got Pro). */
  counts: { registered: number; inProgress: number; rewarded: number; overCap: number };
  bankedDays: number;
  plan: "FREE" | "PRO";
  planExpiresAt: string | null;
  hasActiveSubscription: boolean;
  invitees: ReferralInviteeView[];
  welcome: ReferralWelcome | null;
}

export interface ReferralInviter {
  handle: string;
  avatarUrl: string | null;
}

/** Rewards the user has not been told about yet. `invitee` is their own welcome month (they joined
 * through a link); `inviter` sums the months earned from friends. */
export interface ReferralAnnouncement {
  invitee: { days: number; banked: boolean; inviterHandle: string | null } | null;
  inviter: { count: number; days: number; banked: boolean } | null;
  planExpiresAt: string | null;
}

export const adminReferralListSchema = z.object({
  status: z.enum(["PENDING", "REWARDED", "NOT_ELIGIBLE", "REVOKED"]).optional(),
  q: z.string().trim().max(64).optional(),
});
export type AdminReferralListDto = z.infer<typeof adminReferralListSchema>;

export const adminRevokeReferralSchema = z.object({ reason: z.string().trim().min(2).max(300) });
export type AdminRevokeReferralDto = z.infer<typeof adminRevokeReferralSchema>;

export interface AdminReferralRow {
  id: string;
  inviter: { id: string; handle: string } | null;
  invitee: { id: string; handle: string; emailVerified: boolean } | null;
  channel: string;
  status: ReferralStatus;
  ineligibleReason: string | null;
  createdAt: string;
  qualifiedAt: string | null;
  rewardedAt: string | null;
  /** Null when the inviter had already reached the lifetime cap (the friend was still rewarded). */
  inviterRewardDays: number | null;
  inviterRewardAppliedAt: string | null;
  inviteeRewardDays: number | null;
  inviteeRewardAppliedAt: string | null;
  revokedAt: string | null;
  revokeReason: string | null;
  /** Other referrals of the same inviter created within an hour of this one: bursts are the
   * usual farming signature and worth a look before revoking anything. */
  inviterBurst: number;
}
