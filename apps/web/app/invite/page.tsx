"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { REFERRAL_LIFETIME_CAP, type ReferralAnnouncement, type ReferralOverview, type ReferralStage, type ReferralWelcome } from "@oj/shared";
import { apiFetch } from "@/lib/api";
import { inviteUrl } from "@/lib/referral";
import { useAuthStore } from "@/store/auth";
import { useLocale, useT } from "@/lib/i18n/LocaleContext";
import { Skeleton } from "@/components/Skeleton";
import { CheckCircleIcon, SparklesIcon } from "@/components/icons";
import { REFERRAL_ANNOUNCEMENT_KEY } from "@/components/ReferralRewardToast";

const STAGE_STYLE: Record<ReferralStage, { label: string; hint: string; tone: string }> = {
  VERIFY_EMAIL: { label: "Waiting for email verification", hint: "Your friend needs to verify their email.", tone: "border-ink-700 bg-ink-800/60 text-ink-300" },
  FIRST_AC: { label: "Waiting for a first AC", hint: "Verified. One accepted solution to go.", tone: "border-ink-700 bg-ink-800/60 text-ink-300" },
  PROCESSING: { label: "Done, adding Pro", hint: "Both of your months are being added. Refresh in a moment.", tone: "border-brand/30 bg-brand/10 text-brand" },
  REWARDED: { label: "You both got 1 month of Pro", hint: "Added to your Pro time.", tone: "border-verdict-ac/30 bg-verdict-ac/10 text-verdict-ac" },
  BANKED: { label: "Your month is saved", hint: "Starts after your paid subscription ends.", tone: "border-brand/30 bg-brand/10 text-brand" },
  CAP_REACHED: { label: "Joined, got their own Pro", hint: "You had already earned the maximum, so this one adds nothing for you.", tone: "border-ink-700 bg-ink-800/60 text-ink-200" },
  NOT_ELIGIBLE: { label: "Not eligible", hint: "This signup does not meet the invite rules.", tone: "border-ink-700 bg-transparent text-ink-400" },
  REVOKED: { label: "Revoked", hint: "Removed after review.", tone: "border-verdict-wa/30 bg-verdict-wa/10 text-verdict-wa" },
};

function ShareIcon() {
  return (
    <svg aria-hidden width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 12v7a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7" /><polyline points="16 6 12 2 8 6" /><line x1="12" y1="2" x2="12" y2="15" />
    </svg>
  );
}

function CopyIcon({ done }: { done: boolean }) {
  return done ? (
    <svg aria-hidden width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2"><path d="M3 8.5l3 3 7-7" strokeLinecap="round" strokeLinejoin="round" /></svg>
  ) : (
    <svg aria-hidden width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"><rect x="5.5" y="5.5" width="8" height="8" rx="1" /><path d="M2.5 10.5v-7a1 1 0 0 1 1-1h7" /></svg>
  );
}

function InviteLinkCard({ code }: { code: string }) {
  const t = useT();
  const inputRef = useRef<HTMLInputElement>(null);
  const [link, setLink] = useState("");
  const [copy, setCopy] = useState<"idle" | "copied" | "failed">("idle");
  const [canShare, setCanShare] = useState(false);

  // The origin is read in the browser so preview deployments and local runs share their own links.
  useEffect(() => {
    setLink(inviteUrl(code));
    setCanShare(typeof navigator.share === "function");
  }, [code]);
  useEffect(() => {
    if (copy !== "copied") return;
    const timer = setTimeout(() => setCopy("idle"), 4000);
    return () => clearTimeout(timer);
  }, [copy]);

  const message = t("I'm practising CPE / GPE on judge. Sign up with my link and we both get 1 month of Pro:");

  async function onCopy() {
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
      await navigator.clipboard.writeText(link);
      setCopy("copied");
    } catch {
      // Clipboard access can be refused (permissions, in-app browsers): select the text instead
      // so a long-press or Ctrl+C still works.
      inputRef.current?.focus();
      inputRef.current?.select();
      setCopy("failed");
    }
  }

  async function onShare() {
    try {
      await navigator.share({ title: t("Join me on judge."), text: message, url: link });
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "AbortError")) void onCopy();
    }
  }

  return (
    <section aria-labelledby="invite-link-title" className="oj-card p-5 sm:p-6">
      <h2 id="invite-link-title" className="text-sm font-semibold text-ink-100">{t("Your invite link")}</h2>
      <p className="mt-1 text-xs leading-5 text-ink-400">{t("This link is yours for good. Share it as often as you like.")}</p>
      <div className="mt-4 flex flex-col gap-2 sm:flex-row">
        <label htmlFor="invite-link" className="sr-only">{t("Invite link")}</label>
        <input
          id="invite-link"
          ref={inputRef}
          readOnly
          value={link}
          onFocus={(e) => e.currentTarget.select()}
          className="oj-input min-w-0 flex-1 font-mono text-sm"
        />
        <button type="button" onClick={onCopy} disabled={!link} className="oj-btn-primary inline-flex min-h-11 items-center justify-center gap-2 px-5 text-sm">
          <CopyIcon done={copy === "copied"} />
          {copy === "copied" ? t("Copied") : t("Copy link")}
        </button>
      </div>
      <p role="status" aria-live="polite" className={`mt-2 min-h-5 text-xs ${copy === "failed" ? "text-verdict-wa" : "text-verdict-ac"}`}>
        {copy === "copied" ? t("Copied! Paste it into LINE or your class group.") : copy === "failed" ? t("Couldn't copy automatically. The link is selected — long-press or press Ctrl+C to copy it.") : ""}
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {canShare && (
          <button type="button" onClick={onShare} className="oj-btn-secondary inline-flex min-h-11 items-center gap-2 px-4 text-sm">
            <ShareIcon />{t("Share…")}
          </button>
        )}
        <a
          href={link ? `https://social-plugins.line.me/lineit/share?url=${encodeURIComponent(link)}&text=${encodeURIComponent(message)}` : undefined}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-[#06C755]/40 bg-[#06C755]/10 px-4 text-sm font-medium text-ink-100 transition-colors hover:bg-[#06C755]/20"
        >
          <svg aria-hidden width="18" height="18" viewBox="0 0 24 24"><rect width="24" height="24" rx="6" fill="#06C755" /><path fill="#fff" d="M12 5.2c-4.1 0-7.4 2.6-7.4 5.9 0 2.9 2.6 5.4 6.2 5.8.2.1.6.2.6.5l-.1.9c0 .2-.2.8.7.4.9-.4 4.8-2.8 6.5-4.8 1.2-1.3 1.8-2.6 1.8-4 0-3.3-3.3-5.9-7.3-5.9z" /></svg>
          {t("Share on LINE")}
          <span className="sr-only">{t("(opens in a new tab)")}</span>
        </a>
        <span className="ml-auto text-xs text-ink-400">
          {t("Invite code")} <span className="ml-1 font-mono text-sm font-semibold tracking-wider text-ink-100">{code}</span>
        </span>
      </div>
    </section>
  );
}

function Steps() {
  const t = useT();
  const steps = [
    { title: t("Share your link"), body: t("Send it to friends, classmates or your study group.") },
    { title: t("Friend signs up and verifies"), body: t("A new account, with email or Google, and a verified email.") },
    { title: t("Friend solves a first problem"), body: t("At their first AC, you both get 1 month of Pro.") },
  ];
  return (
    <ol className="grid gap-3 sm:grid-cols-3">
      {steps.map((step, index) => (
        <li key={step.title} className="flex gap-3 rounded-xl border border-ink-700 bg-ink-900/40 p-4 sm:flex-col sm:gap-2">
          <span aria-hidden className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-brand/15 font-mono text-sm font-semibold text-brand">{index + 1}</span>
          <div>
            <p className="text-sm font-semibold text-ink-100">{step.title}</p>
            <p className="mt-1 text-xs leading-5 text-ink-400">{step.body}</p>
          </div>
        </li>
      ))}
    </ol>
  );
}

function Rules() {
  const t = useT();
  const rules = [
    t("Each successful invite gives your friend and you 1 month (30 days) of Pro each, starting from today or from the end of your current Pro, whichever is later."),
    t("You can earn up to {lifetime} months from invites. Friends who join after that still get their own month of Pro; you just don't earn more.", { lifetime: REFERRAL_LIFETIME_CAP }),
    t("Only brand-new accounts count. Existing accounts, your own other accounts, and the same mailbox again (including Gmail dot and + variations) do not, for either side."),
    t("Your friend's account is linked to you once, when it is created, and cannot be changed later."),
    t("Anyone paying for a subscription (you or your friend) has their month saved; it starts after the paid period ends. Cards are never charged differently."),
    t("Invite Pro is free: no card needed, and it simply ends when the time runs out — no automatic charge."),
    t("Rewards obtained by fake or duplicate accounts may be revoked."),
  ];
  return (
    <details className="group oj-card p-5">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-3 text-sm font-semibold text-ink-100 [&::-webkit-details-marker]:hidden">
        {t("Full rules")}
        <svg aria-hidden width="12" height="12" viewBox="0 0 10 10" className="text-ink-400 transition-transform group-open:rotate-180"><path d="M1 3l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" /></svg>
      </summary>
      <ul className="mt-4 list-disc space-y-2 pl-5 text-xs leading-5 text-ink-300">
        {rules.map((rule) => <li key={rule}>{rule}</li>)}
      </ul>
    </details>
  );
}

function Stat({ label, value, unit, note }: { label: string; value: number; unit?: string; note?: string }) {
  return (
    <div className="rounded-xl border border-ink-700 bg-ink-900/40 p-3 sm:p-4">
      <p className="text-xs text-ink-400">{label}</p>
      <p className="mt-1 font-mono text-2xl font-semibold tabular-nums text-ink-50">
        {value}{unit && <span className="ml-1 font-sans text-xs font-normal text-ink-400">{unit}</span>}
      </p>
      {note && <p className="mt-1 text-[11px] leading-4 text-ink-500">{note}</p>}
    </div>
  );
}

function Progress({ data }: { data: ReferralOverview }) {
  const t = useT();
  const { locale } = useLocale();
  const until = data.planExpiresAt ? new Date(data.planExpiresAt).toLocaleDateString(locale, { timeZone: "Asia/Taipei", year: "numeric", month: "numeric", day: "numeric" }) : null;
  const monthsLeft = Math.max(0, data.caps.lifetime - data.caps.lifetimeUsed);
  return (
    <section aria-labelledby="invite-progress-title" className="space-y-3">
      <h2 id="invite-progress-title" className="text-sm font-semibold text-ink-100">{t("Your progress")}</h2>
      <div className="grid grid-cols-3 gap-2 sm:gap-3">
        <Stat label={t("Signed up")} value={data.counts.registered} />
        <Stat label={t("In progress")} value={data.counts.inProgress} />
        <Stat label={t("Pro earned")} value={data.caps.lifetimeUsed} unit={t("months")} />
      </div>
      <div className="oj-card space-y-4 p-5">
        <div>
          <div className="flex items-baseline justify-between gap-3 text-xs">
            <span className="font-medium text-ink-200">{t("Months earned")}</span>
            <span className="font-mono tabular-nums text-ink-400">{data.caps.lifetimeUsed} / {data.caps.lifetime}</span>
          </div>
          {/* Drawn by hand: native <progress> ignores the brand colour in Chromium and Safari. */}
          <div
            role="progressbar"
            aria-label={t("Months earned")}
            aria-valuemin={0}
            aria-valuemax={data.caps.lifetime}
            aria-valuenow={data.caps.lifetimeUsed}
            className="mt-2 h-2 w-full overflow-hidden rounded-full bg-ink-800"
          >
            <div className="h-full rounded-full bg-brand transition-[width]" style={{ width: `${Math.min(100, (data.caps.lifetimeUsed / data.caps.lifetime) * 100)}%` }} />
          </div>
          <p className="mt-1.5 text-[11px] leading-4 text-ink-400">
            {monthsLeft > 0
              ? t("{left} more successful invites can earn you Pro.", { left: monthsLeft })
              : t("You've earned the {lifetime}-month maximum. Friends who join from now on still get their own month of Pro, so keep sharing!", { lifetime: data.caps.lifetime })}
          </p>
          {data.counts.overCap > 0 && (
            <p className="mt-1 text-[11px] leading-4 text-ink-400">{t("{count} friends joined after the maximum and got their own Pro.", { count: data.counts.overCap })}</p>
          )}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-ink-700/70 pt-4">
          <div>
            <p className="text-xs text-ink-400">{t("Current plan")}</p>
            <p className="mt-0.5 text-sm font-semibold text-ink-50">
              {data.plan === "PRO" ? (until ? t("Pro · until {date}", { date: until }) : "Pro") : t("Free")}
            </p>
          </div>
          {data.bankedDays > 0 && (
            <p className="rounded-lg border border-brand/30 bg-brand/10 px-3 py-2 text-xs leading-5 text-ink-200">
              {t("{days} days saved — they start after your paid subscription ends.", { days: data.bankedDays })}
            </p>
          )}
          {data.plan === "FREE" && data.caps.lifetimeUsed === 0 && (
            <Link href="/upgrade" className="text-xs text-ink-400 underline-offset-4 hover:text-brand hover:underline">{t("Compare plans")}</Link>
          )}
        </div>
      </div>
    </section>
  );
}

function InviteeList({ data }: { data: ReferralOverview }) {
  const t = useT();
  const { locale } = useLocale();
  if (data.invitees.length === 0) {
    return (
      <div className="rounded-xl border border-dashed border-ink-700 p-6 text-center">
        <p className="text-sm font-medium text-ink-200">{t("No one has joined with your link yet")}</p>
        <p className="mx-auto mt-1 max-w-sm text-xs leading-5 text-ink-400">{t("Share it in your class group or with a friend preparing for CPE. Their progress will show up here.")}</p>
      </div>
    );
  }
  return (
    <ul className="divide-y divide-ink-800 overflow-hidden rounded-xl border border-ink-700">
      {data.invitees.map((invitee) => {
        const stage = STAGE_STYLE[invitee.stage];
        const name = invitee.name || t("Deleted account");
        return (
          <li key={invitee.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 bg-ink-900/30 px-4 py-3">
            <span aria-hidden className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-brand/15 font-display text-sm font-bold text-brand">
              {name.charAt(0).toUpperCase()}
            </span>
            <div className="min-w-0 flex-1">
              <p className="truncate font-mono text-sm text-ink-100">{name}</p>
              <p className="text-[11px] text-ink-500">
                {t("Joined {date}", { date: new Date(invitee.joinedAt).toLocaleDateString(locale, { timeZone: "Asia/Taipei", month: "numeric", day: "numeric", year: "numeric" }) })}
              </p>
            </div>
            <div className="flex w-full flex-col items-start gap-0.5 sm:w-auto sm:items-end">
              <span className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-medium ${stage.tone}`}>
                {invitee.stage === "REWARDED" && <CheckCircleIcon className="h-3.5 w-3.5" />}
                {t(stage.label)}
              </span>
              <span className="text-[11px] text-ink-500">{t(stage.hint)}</span>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

const WELCOME_TEXT: Record<ReferralWelcome["stage"], string> = {
  VERIFY_EMAIL: "Verify your email and solve your first problem to get it.",
  FIRST_AC: "Email verified. Solve your first problem to get it.",
  PROCESSING: "Done! Your month of Pro is being added.",
  REWARDED: "Received. It was added to your Pro time.",
  BANKED: "Received and saved. It starts after your paid subscription ends.",
  NOT_ELIGIBLE: "This account doesn't qualify for the welcome month (for example, the mailbox was used before).",
  REVOKED: "This welcome month was removed after review.",
};

/** The other side of the invite: this user joined through someone's link. */
function WelcomeCard({ welcome }: { welcome: ReferralWelcome }) {
  const t = useT();
  const done = welcome.stage === "REWARDED" || welcome.stage === "BANKED";
  const todo = welcome.stage === "VERIFY_EMAIL" || welcome.stage === "FIRST_AC";
  return (
    <section aria-labelledby="welcome-title" className={`flex items-start gap-3 rounded-xl border p-4 ${done ? "border-verdict-ac/30 bg-verdict-ac/10" : todo ? "border-brand/40 bg-brand/10" : "border-ink-700 bg-ink-900/40"}`}>
      {done ? <CheckCircleIcon className="mt-0.5 h-5 w-5 shrink-0 text-verdict-ac" /> : <SparklesIcon className="mt-0.5 h-5 w-5 shrink-0 text-brand" />}
      <div className="min-w-0 flex-1">
        <h2 id="welcome-title" className="text-sm font-semibold text-ink-50">
          {welcome.inviterHandle ? t("Your welcome gift from {name}'s invite: 1 month of Pro", { name: welcome.inviterHandle }) : t("Your welcome gift: 1 month of Pro")}
        </h2>
        <p className="mt-1 text-xs leading-5 text-ink-300">{t(WELCOME_TEXT[welcome.stage])}</p>
        {todo && (
          <Link href={welcome.stage === "VERIFY_EMAIL" ? "/settings?section=security" : "/problems"} className="mt-2 inline-block text-xs font-semibold text-brand underline-offset-4 hover:underline">
            {welcome.stage === "VERIFY_EMAIL" ? t("Verify my email →") : t("Pick a problem →")}
          </Link>
        )}
      </div>
    </section>
  );
}

function freshText(t: ReturnType<typeof useT>, fresh: ReferralAnnouncement): string {
  const parts: string[] = [];
  if (fresh.invitee) parts.push(fresh.invitee.banked ? t("Your welcome month of Pro is saved for after your subscription.") : t("Your welcome month of Pro has been added."));
  if (fresh.inviter) parts.push(fresh.inviter.banked
    ? t("New: {days} days of Pro saved from your invites.", { days: fresh.inviter.days })
    : t("New: {days} days of Pro added from your invites.", { days: fresh.inviter.days }));
  return parts.join(" ");
}

function LoadingState() {
  return (
    <div aria-busy="true" aria-live="polite" className="space-y-4">
      <span className="sr-only">Loading…</span>
      <Skeleton className="h-36 w-full rounded-xl" />
      <div className="grid grid-cols-3 gap-3"><Skeleton className="h-20 rounded-xl" /><Skeleton className="h-20 rounded-xl" /><Skeleton className="h-20 rounded-xl" /></div>
      <Skeleton className="h-28 w-full rounded-xl" />
    </div>
  );
}

export default function InvitePage() {
  const t = useT();
  const queryClient = useQueryClient();
  const { user, status } = useAuthStore();
  const { data, isLoading, isError, refetch, isFetching } = useQuery({
    queryKey: ["referrals", "me"],
    queryFn: () => apiFetch<ReferralOverview>("/referrals/me"),
    enabled: !!user,
  });
  const announcement = queryClient.getQueryData<{ announcement: ReferralAnnouncement | null }>(REFERRAL_ANNOUNCEMENT_KEY)?.announcement;
  const [fresh, setFresh] = useState<ReferralAnnouncement | null>(null);

  // Seeing the progress page counts as having seen the reward news.
  useEffect(() => {
    if (!data || !announcement) return;
    setFresh(announcement);
    queryClient.setQueryData(REFERRAL_ANNOUNCEMENT_KEY, { announcement: null });
    void apiFetch("/referrals/announcement/ack", { method: "POST" }).catch(() => undefined);
  }, [data, announcement, queryClient]);

  return (
    <div className="mx-auto max-w-3xl space-y-6 py-4 sm:py-8">
      <header>
        <p className="mb-2 font-mono text-xs tracking-[0.18em] text-brand">INVITE</p>
        <h1 className="font-display text-2xl font-bold text-ink-50 sm:text-3xl">{t("Invite friends, you both get Pro")}</h1>
        <p className="mt-2 max-w-2xl text-sm leading-6 text-ink-300">
          {t("When a friend signs up with your link, verifies their email and solves their first problem, your friend gets 1 month of Pro, and so do you (up to {lifetime} months).", { lifetime: REFERRAL_LIFETIME_CAP })}
        </p>
      </header>

      {status === "ready" && !user && (
        <div className="oj-card space-y-4 p-6">
          <Steps />
          <div className="flex flex-wrap items-center gap-3">
            <Link href="/login" className="oj-btn-primary px-5 py-2.5 text-sm">{t("Log in to get your link")}</Link>
            <Link href="/register" className="text-sm text-brand underline-offset-4 hover:underline">{t("New here? Create a free account")}</Link>
          </div>
        </div>
      )}

      {user && (isLoading || status !== "ready") && <LoadingState />}

      {user && isError && (
        <div role="alert" className="oj-card space-y-3 p-6 text-center">
          <p className="text-sm text-ink-200">{t("Couldn't load your invite link. Please try again.")}</p>
          <button type="button" onClick={() => void refetch()} disabled={isFetching} className="oj-btn-secondary px-4 py-2 text-sm">{isFetching ? t("Loading…") : t("Try again")}</button>
        </div>
      )}

      {data && (
        <>
          {fresh && (
            <div role="status" className="flex items-start gap-3 rounded-xl border border-verdict-ac/30 bg-verdict-ac/10 p-4">
              <SparklesIcon className="mt-0.5 h-4 w-4 shrink-0 text-verdict-ac" />
              <p className="text-sm leading-6 text-ink-100">{freshText(t, fresh)}</p>
            </div>
          )}
          {data.welcome && <WelcomeCard welcome={data.welcome} />}
          <InviteLinkCard code={data.code} />
          <Steps />
          <Progress data={data} />
          <section aria-labelledby="invitees-title" className="space-y-3">
            <h2 id="invitees-title" className="text-sm font-semibold text-ink-100">{t("Friends you invited")}</h2>
            <InviteeList data={data} />
            <p className="text-[11px] leading-5 text-ink-500">{t("Names are partly hidden to protect your friends' privacy.")}</p>
          </section>
          <Rules />
        </>
      )}
    </div>
  );
}
