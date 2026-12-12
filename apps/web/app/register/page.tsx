"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { apiFetch, ApiError } from "@/lib/api";
import { useAuthStore } from "@/store/auth";
import GoogleLoginButton from "@/components/GoogleLoginButton";
import Avatar from "@/components/Avatar";
import { useT } from "@/lib/i18n/LocaleContext";
import { clearReferralCode, readReferralCode, storeReferralCode, type InviterPreview } from "@/lib/referral";

/** Shown when the visitor arrived through a friend's invite link. Invalid or stale codes are
 * dropped quietly: signing up always works, just without attribution. */
function useInvite() {
  const [invite, setInvite] = useState<{ code: string; inviter: InviterPreview } | null>(null);
  useEffect(() => {
    const fromUrl = new URLSearchParams(window.location.search).get("ref");
    if (fromUrl) storeReferralCode(fromUrl);
    const code = readReferralCode();
    if (!code) return;
    let cancelled = false;
    apiFetch<InviterPreview>(`/referrals/codes/${code}`)
      .then((inviter) => { if (!cancelled) setInvite({ code, inviter }); })
      .catch((error) => { if (error instanceof ApiError && error.status === 404) clearReferralCode(); });
    return () => { cancelled = true; };
  }, []);
  return {
    invite,
    remove() { clearReferralCode(); setInvite(null); },
  };
}

export default function RegisterPage() {
  const t = useT();
  const router = useRouter();
  const hydrate = useAuthStore((s) => s.hydrate);
  const [handle, setHandle] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [agreed, setAgreed] = useState(false);
  const { invite, remove } = useInvite();

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      // The code still in storage is sent even if the inviter preview failed to load; the server
      // decides whether it is valid.
      const ref = readReferralCode() ?? undefined;
      await apiFetch("/auth/register", { method: "POST", body: { handle, email, password, ...(ref ? { ref } : {}) } });
      clearReferralCode();
      await hydrate();
      router.push("/");
    } catch (e) {
      setError(e instanceof ApiError ? e.message : t("Could not create account"));
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="mx-auto max-w-sm py-12">
      {invite && (
        <section aria-label={t("Invitation")} className="mb-6 rounded-xl border border-brand/30 bg-brand/[0.07] p-4">
          <div className="flex items-center gap-3">
            <Avatar avatarUrl={invite.inviter.avatarUrl} handle={invite.inviter.handle} size={36} />
            <p className="min-w-0 text-sm font-semibold leading-5 text-ink-50">
              {t("{handle} invited you to judge.", { handle: invite.inviter.handle })}
            </p>
          </div>
          <p className="mt-2 text-sm font-semibold leading-5 text-brand">{t("Your welcome gift: 1 month of Pro")}</p>
          <p className="mt-1 text-xs leading-5 text-ink-300">
            {t("Verify your email and solve your first problem: you and {handle} each get 1 month of Pro. No card needed.", { handle: invite.inviter.handle })}
          </p>
          <button type="button" onClick={remove} className="mt-2 text-xs text-ink-400 underline underline-offset-4 hover:text-ink-200">
            {t("Not invited by this person? Remove")}
          </button>
        </section>
      )}
      <h1 className="mb-6 font-display text-2xl font-bold text-ink-50">{t("Create an account")}</h1>
      <form onSubmit={onSubmit} className="space-y-4">
        <div>
          <label htmlFor="handle" className="mb-1 block text-sm text-ink-300">
            {t("Handle")}
          </label>
          <input
            id="handle"
            className="oj-input"
            value={handle}
            onChange={(e) => setHandle(e.target.value)}
            pattern="[a-zA-Z0-9_]+"
            minLength={3}
            maxLength={24}
            required
          />
        </div>
        <div>
          <label htmlFor="email" className="mb-1 block text-sm text-ink-300">
            {t("Email")}
          </label>
          <input
            id="email"
            type="email"
            className="oj-input"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
          />
        </div>
        <div>
          <label htmlFor="password" className="mb-1 block text-sm text-ink-300">
            {t("Password")}
          </label>
          <input
            id="password"
            type="password"
            className="oj-input"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            minLength={8}
            required
          />
        </div>
        <label className="flex items-start gap-2 text-xs text-ink-400">
          <input
            type="checkbox"
            checked={agreed}
            onChange={(e) => setAgreed(e.target.checked)}
            className="mt-0.5"
            required
          />
          <span>
            {t("I agree to the")} <Link href="/terms" className="text-brand underline decoration-brand/50 underline-offset-4 hover:decoration-brand">{t("Terms of Service")}</Link>{" "}
            {t("and")} <Link href="/privacy" className="text-brand underline decoration-brand/50 underline-offset-4 hover:decoration-brand">{t("Privacy Policy")}</Link>.
          </span>
        </label>
        {error && <p className="text-sm text-verdict-wa">{error}</p>}
        <button type="submit" disabled={loading || !agreed} className="oj-btn-primary w-full">
          {loading ? t("Creating account…") : t("Create account")}
        </button>
      </form>

      <div className="my-4 flex items-center gap-3">
        <div className="h-px flex-1 bg-ink-800" />
        <span className="text-xs text-ink-500">{t("or")}</span>
        <div className="h-px flex-1 bg-ink-800" />
      </div>
      <GoogleLoginButton disabled={!agreed} />

      <p className="mt-4 text-sm text-ink-400">
        {t("Already have an account?")}{" "}
        <Link href="/login" className="text-brand underline decoration-brand/50 underline-offset-4 hover:decoration-brand">
          {t("Log in")}
        </Link>
      </p>
    </div>
  );
}
