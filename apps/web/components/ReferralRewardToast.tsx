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
  const { data } = useQuery({
    queryKey: REFERRAL_ANNOUNCEMENT_KEY,
    queryFn: () => apiFetch<{ announcement: ReferralAnnouncement | null }>("/referrals/announcement"),
    enabled: !!user,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const announcement = data?.announcement;

  // The account menu reads the plan from the session snapshot; bring it up to date now that Pro
  // has been added, instead of waiting for the next login.
  useEffect(() => {
    if (user && announcement && !announcement.banked && announcement.planExpiresAt && user.plan !== "PRO") patchUser(user.id, { plan: "PRO" });
  }, [user, announcement, patchUser]);

  // The invite page shows the same news in place, and the upgrade flow stays distraction-free.
  if (!user || !announcement || pathname?.startsWith("/invite") || pathname?.startsWith("/upgrade")) return null;

  function dismiss() {
    queryClient.setQueryData(REFERRAL_ANNOUNCEMENT_KEY, { announcement: null });
    void apiFetch("/referrals/announcement/ack", { method: "POST" }).catch(() => undefined);
  }

  const months = Math.max(1, Math.round(announcement.days / 30));
  const until = announcement.planExpiresAt
    ? new Date(announcement.planExpiresAt).toLocaleDateString(locale, { timeZone: "Asia/Taipei", year: "numeric", month: "numeric", day: "numeric" })
    : null;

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
              {announcement.count > 1 ? t("{count} invites completed!", { count: announcement.count }) : t("Your invite worked!")}
            </h2>
            <p className="mt-1 text-xs leading-5 text-ink-300">
              {announcement.banked
                ? t("{months} month(s) of Pro saved. They start after your paid subscription ends.", { months })
                : until
                  ? t("You earned {months} month(s) of Pro, now active until {date}.", { months, date: until })
                  : t("You earned {months} month(s) of Pro.", { months })}
            </p>
            <Link href="/invite" onClick={dismiss} className="mt-2 inline-block text-xs font-semibold text-brand underline-offset-4 hover:underline">
              {t("See invite progress →")}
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
