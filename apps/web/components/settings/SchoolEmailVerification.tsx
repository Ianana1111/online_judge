"use client";

import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { getSchoolEmailDomains, verifySchoolEmailDomain } from "@oj/shared";
import { apiFetch, ApiError } from "@/lib/api";
import { useAuthStore } from "@/store/auth";
import SchoolDomainAssistance from "@/components/SchoolDomainAssistance";
import { useLocale, useT } from "@/lib/i18n/LocaleContext";
import { useSchoolVerificationSync } from "@/lib/useSchoolVerificationSync";

const RESEND_COOLDOWN_MS = 60_000;

/** Only rendered once a school is picked and while it is still unverified (see
 * ProfileSettingsForm) — lets the user prove they actually belong to that school by verifying an
 * address on its registered domain, which is what lets the leaderboard trust school groupings
 * instead of anyone typing in a prestigious name. "其他" (the catch-all option) has no known
 * domain and so never gets this section at all. */
export default function SchoolEmailVerification({ school }: { school: string }) {
  const t = useT(); const { locale } = useLocale(); const zh = locale === "zh-TW";
  const { user, patchUser } = useAuthStore();
  const verification = useSchoolVerificationSync();
  const supported = useQuery({ queryKey: ["school-domains", user?.id, school], queryFn: () => apiFetch<{ roots: string[]; exact: string[] }>(`/users/me/school/domains?school=${encodeURIComponent(school)}`), enabled: !!user });
  const approved = supported.data?.exact ?? [];
  const domains = [...getSchoolEmailDomains(school), ...approved], domain = domains[0];
  const [email, setEmail] = useState(user?.schoolEmail ?? "");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cooldownUntil, setCooldownUntil] = useState(0);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (cooldownUntil <= now) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [cooldownUntil, now]);

  if (!user) return null;
  if (!domain) return <SchoolDomainAssistance school={school} />;
  const cooling = cooldownUntil > now;
  const domainMismatch = email.length > 0 && !verifySchoolEmailDomain(email, school) && !approved.includes(email.trim().toLowerCase().split("@")[1]);

  async function send() {
    setError(null);
    setSending(true);
    try {
      await apiFetch("/users/me/school/verify/request", { method: "POST", body: { email: email.trim().toLowerCase() } });
      setCooldownUntil(Date.now() + RESEND_COOLDOWN_MS);
      if (user) patchUser(user.id, { schoolEmail: email.trim().toLowerCase() });
    } catch (e) {
      setError(e instanceof ApiError ? e.message : t("Couldn't send the verification email — try again in a moment."));
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="mt-2 rounded border border-ink-700 bg-ink-900/40 p-3">
      <p className="text-xs text-ink-400">
        {t("Verify a @{domain} email to attach {school} to your leaderboard entry.", { domain, school })}
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <input
          className="oj-input min-w-0 flex-1 text-sm"
          type="email"
          aria-label={zh ? "學校電子信箱" : "School email address"}
          maxLength={254}
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder={`you@${domain}`}
        />
        <button
          type="button"
          onClick={send}
          disabled={sending || cooling || !email || domainMismatch}
          className="oj-btn-secondary shrink-0 px-3 py-1.5 text-xs"
        >
          {sending
            ? t("Sending…")
            : cooling
              ? t("Wait {n}s", { n: Math.ceil((cooldownUntil - now) / 1000) })
              : user.schoolEmail
                ? t("Resend")
                : t("Send verification email")}
        </button>
      </div>
      {domains.length > 1 && <p className="mt-2 text-xs text-ink-400">{zh ? "支援的網域：" : "Supported domains: "}{domains.join(", ")}</p>}
      {domainMismatch && <p className="mt-1.5 text-xs text-verdict-wa">{t("That doesn't look like a @{domain} address.", { domain })}</p>}
      {!domainMismatch && user.schoolEmail && !error && (
        <div className="mt-3 space-y-2 text-xs leading-5 text-ink-400">
        <p>
          {t("Verification email sent to {email} — check your inbox for the link.", { email: user.schoolEmail })}
        </p>
        <p>{zh ? "信件在另一個 Chrome 個人檔案開啟也沒關係，按確認後會驗證到原本的 judge. 帳號。回到此頁會自動更新，不必用學校 Google 帳號重新登入。" : "The email can open in another Chrome profile. Confirmation verifies your original judge. account and this page updates when you return. You do not need to sign in with your school Google account."}</p>
        <button type="button" className="text-brand underline disabled:opacity-50" disabled={verification.checking} onClick={() => void verification.refresh(true)}>
          {verification.checking ? (zh ? "確認中…" : "Checking…") : (zh ? "已點信件確認？更新驗證狀態" : "Already confirmed? Refresh verification status")}
        </button>
        {verification.result && <p role="status">{verification.result === "error"
          ? (zh ? "暫時無法取得最新狀態，請稍後重試。" : "Unable to get the latest status. Try again shortly.")
          : (zh ? "尚未收到驗證結果。請在最新信件開啟的頁面按「確認驗證學校信箱」。" : "Verification is still pending. Open the latest email link and press Confirm school email.")}</p>}
        </div>
      )}
      {error && <p className="mt-1.5 text-xs text-verdict-wa">{error}</p>}
      <SchoolDomainAssistance school={school} />
    </div>
  );
}
