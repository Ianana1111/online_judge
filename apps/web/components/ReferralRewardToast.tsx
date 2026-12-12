"use client";

import { useEffect } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { ReferralAnnouncement } from "@oj/shared";
import { apiFetch } from "@/lib/api";
import { useAuthStore } from "@/store/auth";
import { useLocale, useT } from "@/lib/i18n/LocaleContext";
import { SparklesIcon } from "@/components/icons";

export const REFERRAL_ANNOUNCEMENT_KEY = ["referrals", "announcement"] as const;

/** One-time "your invite paid off" message on the inviter's next visit. Checked once per page
 * load (not polled); the notification bell keeps the permanent record. */
export default function ReferralRewardToast() {
  const t = useT();
  const { locale } = useLocale();
  const pathname = usePathname();
  const queryClient = useQueryClient();
  const { user, patchUser } = useAuthStore();
  // Same gate as NotificationBell: a session that still owes MFA (or is pending deletion) gets
  // MFA_REQUIRED from the API, and apiFetch answers that by navigating to /verify-mfa. This
  // component is on every page, so querying then would bounce users off pages that must work
  // mid-MFA, such as /verify-school.
  const active = !!user && !user.mfaRequired && !user.mfaEnrollmentRequired && !user.deletionRequestedAt;
  const { data } = useQuery({
    queryKey: REFERRAL_ANNOUNCEMENT_KEY,
    queryFn: () => apiFetch<{ announcement: ReferralAnnouncement | null }>("/referrals/announcement"),
    enabled: active,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const announcement = data?.announcement;

  // The account menu reads the plan from the session snapshot; bring it up to date now that Pro
  // has been added, instead of waiting for the next login.
  const applied = !!announcement && (!!(announcement.invitee && !announcement.invitee.banked) || !!(announcement.inviter && !announcement.inviter.banked));
  useEffect(() => {
    if (user && applied && announcement?.planExpiresAt && user.plan !== "PRO") patchUser(user.id, { plan: "PRO" });
  }, [user, applied, announcement, patchUser]);

  // The invite page shows the same news in place, and the upgrade flow stays distraction-free.
  if (!active || !user || !announcement || pathname?.startsWith("/invite") || pathname?.startsWith("/upgrade")) return null;

  function dismiss() {
    queryClient.setQueryData(REFERRAL_ANNOUNCEMENT_KEY, { announcement: null });
    void apiFetch("/referrals/announcement/ack", { method: "POST" }).catch(() => undefined);
  }

  const until = announcement.planExpiresAt
    ? new Date(announcement.planExpiresAt).toLocaleDateString(locale, { timeZone: "Asia/Taipei", year: "numeric", month: "numeric", day: "numeric" })
    : null;
  const { invitee, inviter } = announcement;
  const months = (days: number) => Math.max(1, Math.round(days / 30));
  const lines: string[] = [];
  if (invitee) {
    lines.push(invitee.inviterHandle
      ? t("Thanks for joining with {name}'s invite. You both got 1 month of Pro.", { name: invitee.inviterHandle })
      : t("Thanks for joining with a friend's invite. You got 1 month of Pro."));
  }
  if (inviter) {
    lines.push(inviter.banked
      ? t("{months} month(s) of Pro from your invites are saved. They start after your paid subscription ends.", { months: months(inviter.days) })
      : t("You earned {months} month(s) of Pro from your invites.", { months: months(inviter.days) }));
  }
  if (invitee?.banked) lines.push(t("Your welcome month is saved and starts after your paid subscription ends."));
  if (until && applied) lines.push(t("Pro is active until {date}.", { date: until }));
  const title = invitee
    ? t("Welcome gift: 1 month of Pro")
    : inviter && inviter.count > 1 ? t("{count} invites completed!", { count: inviter.count }) : t("Your invite worked!");

  return (
    <div className="pointer-events-none fixed inset-x-3 bottom-3 z-50 flex justify-center sm:inset-x-auto sm:bottom-5 sm:right-5 sm:justify-end">
      <section
        role="status"
        aria-labelledby="referral-toast-title"
        className="oj-card pointer-events-auto w-full max-w-sm border-brand/40 p-4 shadow-2xl shadow-black/30"
      >
        <div className="flex items-start gap-3">
          <span aria-hidden className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-brand/15 text-brand">
            <SparklesIcon className="h-4 w-4" />
          </span>
          <div className="min-w-0 flex-1">
            <h2 id="referral-toast-title" className="text-sm font-semibold text-ink-50">
              {title}
            </h2>
            <p className="mt-1 text-xs leading-5 text-ink-300">{lines.join(" ")}</p>
            <Link href="/invite" onClick={dismiss} className="mt-2 inline-block text-xs font-semibold text-brand underline-offset-4 hover:underline">
              {invitee && !inviter ? t("Invite your own friends →") : t("See invite progress →")}
            </Link>
          </div>
          <button type="button" onClick={dismiss} aria-label={t("Dismiss")} className="-mr-1 -mt-1 flex h-8 w-8 shrink-0 items-center justify-center rounded text-ink-400 hover:bg-ink-800 hover:text-ink-50">
            ✕
          </button>
        </div>
      </section>
    </div>
  );
}
