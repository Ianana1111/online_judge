import { normalizeReferralCode, REFERRAL_ATTRIBUTION_DAYS } from "@oj/shared";

/** Remembers an invite link click until the visitor signs up, on this device only. Both
 * localStorage and a first-party cookie are written: storage can be blocked or wiped (private
 * mode, in-app browsers such as LINE's), and whichever survives is used. Last click wins. */

const KEY = "oj_ref";
const MAX_AGE_MS = REFERRAL_ATTRIBUTION_DAYS * 86_400_000;

export function storeReferralCode(value: unknown): string | null {
  const code = normalizeReferralCode(value);
  if (!code || typeof window === "undefined") return null;
  try { localStorage.setItem(KEY, JSON.stringify({ code, at: Date.now() })); } catch { /* cookie below still applies */ }
  document.cookie = `${KEY}=${code}; Max-Age=${Math.floor(MAX_AGE_MS / 1000)}; Path=/; SameSite=Lax${location.protocol === "https:" ? "; Secure" : ""}`;
  return code;
}

export function readReferralCode(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as { code?: unknown; at?: unknown };
      if (typeof parsed.at === "number" && Date.now() - parsed.at <= MAX_AGE_MS) {
        const code = normalizeReferralCode(parsed.code);
        if (code) return code;
      }
    }
  } catch { /* fall back to the cookie */ }
  const match = document.cookie.match(/(?:^|; )oj_ref=([^;]*)/);
  return match ? normalizeReferralCode(decodeURIComponent(match[1])) : null;
}

export function clearReferralCode(): void {
  if (typeof window === "undefined") return;
  try { localStorage.removeItem(KEY); } catch { /* ignore */ }
  document.cookie = `${KEY}=; Max-Age=0; Path=/; SameSite=Lax`;
}

/** Same shape the API returns for GET /referrals/codes/:code. */
export interface InviterPreview {
  handle: string;
  avatarUrl: string | null;
}

export function inviteUrl(code: string): string {
  const origin = typeof window === "undefined" ? (process.env.NEXT_PUBLIC_SITE_URL ?? "https://judge.tw") : window.location.origin;
  return `${origin}/i/${code}`;
}
