"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { apiFetch, ApiError } from "@/lib/api";
import { storeReferralCode, type InviterPreview } from "@/lib/referral";
import { useAuthStore } from "@/store/auth";
import { useT } from "@/lib/i18n/LocaleContext";
import Avatar from "@/components/Avatar";
import { Skeleton } from "@/components/Skeleton";
import { CheckCircleIcon, SparklesIcon } from "@/components/icons";

type Lookup = { state: "loading" } | { state: "found"; inviter: InviterPreview } | { state: "invalid" } | { state: "error" };

/** Where a shared invite link lands. The code is remembered as soon as a signed-out visitor
 * arrives, so they can look around first and still be credited to their friend when they sign
 * up. An invalid or stale code never blocks anything: the page just becomes a normal welcome. */
export default function InviteLanding({ code }: { code: string | null }) {
  const t = useT();
  const { user, status } = useAuthStore();
  const [lookup, setLookup] = useState<Lookup>(code ? { state: "loading" } : { state: "invalid" });

  useEffect(() => {
    if (!code) return;
    let cancelled = false;
    apiFetch<InviterPreview>(`/referrals/codes/${code}`)
      .then((inviter) => { if (!cancelled) setLookup({ state: "found", inviter }); })
      .catch((error) => { if (!cancelled) setLookup({ state: error instanceof ApiError && error.status === 404 ? "invalid" : "error" }); });
    return () => { cancelled = true; };
  }, [code]);

  useEffect(() => {
    // A lookup error (network, cold start) still keeps the code: the server validates it at signup.
    if (status === "ready" && !user && code && lookup.state !== "invalid") storeReferralCode(code);
  }, [status, user, code, lookup.state]);

  const inviter = lookup.state === "found" ? lookup.inviter : null;
  const ownLink = !!user && !!inviter && inviter.handle === user.handle;
  const registerHref = code && lookup.state !== "invalid" ? `/register?ref=${code}` : "/register";
  const perks = [t("Free to start: practise UVa, CPE and GPE problems with instant judging"), t("Timed virtual CPE / GPE mock exams"), t("Editorials in Traditional Chinese, with judge-verified code")];

  return (
    <div className="mx-auto flex max-w-lg flex-col py-6 sm:py-12">
      <section aria-labelledby="invite-landing-title" className="oj-card overflow-hidden">
        <div className="border-b border-ink-700/70 bg-brand/[0.06] px-6 py-7 text-center sm:px-8">
          {lookup.state === "loading" ? (
            <div className="flex flex-col items-center gap-3" aria-busy="true">
              <Skeleton className="h-16 w-16 rounded-full" />
              <Skeleton className="h-6 w-56" />
            </div>
          ) : inviter ? (
            <div className="flex flex-col items-center gap-3">
              <Avatar avatarUrl={inviter.avatarUrl} handle={inviter.handle} size={64} />
              <p className="font-mono text-xs tracking-[0.18em] text-brand">INVITE</p>
              <h1 id="invite-landing-title" className="font-display text-xl font-bold leading-snug text-ink-50 sm:text-2xl">
                {t("{handle} invited you to practise on judge.", { handle: inviter.handle })}
              </h1>
              {/* The welcome month is the reason to use this link rather than sign up directly. */}
              <div className="mt-1 w-full rounded-xl border border-brand/40 bg-brand/15 px-3 py-3 sm:px-4">
                <p className="flex items-center justify-center gap-1.5 whitespace-nowrap font-display text-base font-bold text-ink-50 sm:gap-2 sm:text-xl">
                  <SparklesIcon className="h-4 w-4 shrink-0 text-brand sm:h-5 sm:w-5" />
                  {t("Join now and get 1 month of Pro free")}
                </p>
                <p className="mt-1 text-xs leading-5 text-ink-300">
                  {t("Verify your email and solve your first problem: you and {handle} each get 1 month of Pro. No card needed.", { handle: inviter.handle })}
                </p>
              </div>
            </div>
          ) : (
            <div className="flex flex-col items-center gap-2">
              <p className="font-mono text-xs tracking-[0.18em] text-brand">JUDGE.</p>
              <h1 id="invite-landing-title" className="font-display text-xl font-bold text-ink-50 sm:text-2xl">{t("Practise programming on judge.")}</h1>
              {lookup.state === "invalid" && <p className="text-sm text-ink-400">{t("This invite link is invalid or no longer active, but you can still sign up for free.")}</p>}
            </div>
          )}
        </div>

        <div className="space-y-5 px-6 py-6 sm:px-8">
          <ul className="space-y-2.5">
            {perks.map((perk) => (
              <li key={perk} className="flex items-start gap-2.5 text-sm leading-6 text-ink-200">
                <CheckCircleIcon className="mt-1 h-4 w-4 shrink-0 text-verdict-ac" />{perk}
              </li>
            ))}
          </ul>

          {status !== "ready" ? (
            <Skeleton className="h-11 w-full rounded-lg" />
          ) : ownLink ? (
            <div role="status" className="space-y-3 rounded-lg border border-brand/30 bg-brand/10 p-4 text-sm text-ink-200">
              <p>{t("This is your own invite link. Share it with friends — signing up through it yourself doesn't count.")}</p>
              <Link href="/invite" className="font-semibold text-brand underline-offset-4 hover:underline">{t("See invite progress →")}</Link>
            </div>
          ) : user ? (
            <div role="status" className="space-y-3 rounded-lg border border-ink-700 bg-ink-800/50 p-4 text-sm text-ink-200">
              <p>{t("You're already signed in. Invite links only apply to new accounts.")}</p>
              <div className="flex flex-wrap gap-x-4 gap-y-2">
                <Link href="/problems" className="font-semibold text-brand underline-offset-4 hover:underline">{t("Go to problems →")}</Link>
                <Link href="/invite" className="text-ink-300 underline-offset-4 hover:underline">{t("Get your own invite link")}</Link>
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              <Link href={registerHref} className="oj-btn-primary flex min-h-12 w-full items-center justify-center text-base font-semibold">
                {inviter ? t("Accept invite and get 1 month of Pro") : t("Sign up free")}
              </Link>
              <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                <Link href="/problems" className="text-ink-300 underline-offset-4 hover:text-brand hover:underline">{t("Browse problems first")}</Link>
                <Link href="/login" className="text-ink-300 underline-offset-4 hover:text-brand hover:underline">{t("I already have an account")}</Link>
              </div>
              {inviter && (
                <p className="text-xs leading-5 text-ink-400">
                  {t("Your invite is remembered on this device for 30 days, so you can look around first. Only new accounts qualify, and each mailbox can receive the welcome month once.")}
                </p>
              )}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
