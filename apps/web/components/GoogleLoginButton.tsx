import { apiUrl } from "@/lib/api";
import { useT } from "@/lib/i18n/LocaleContext";
import { readReferralCode } from "@/lib/referral";

export default function GoogleLoginButton({ disabled = false }: { disabled?: boolean }) {
  const t = useT();
  return (
    <a
      href={disabled ? undefined : apiUrl("/auth/google")}
      aria-disabled={disabled}
      onClick={(e) => {
        if (disabled) { e.preventDefault(); return; }
        // A pending invite rides along; the API only uses it if Google creates a new account.
        // Read at click time so removing the invite on the register page takes effect.
        const ref = readReferralCode();
        if (ref) { e.preventDefault(); window.location.assign(`${apiUrl("/auth/google")}?ref=${encodeURIComponent(ref)}`); }
      }}
      className={`oj-btn-secondary flex w-full items-center justify-center gap-2 ${disabled ? "cursor-not-allowed opacity-50" : ""}`}
    >
      <svg width="16" height="16" viewBox="0 0 48 48" aria-hidden="true">
        <path
          fill="#FFC107"
          d="M43.6 20.5H42V20H24v8h11.3c-1.6 4.7-6.1 8-11.3 8-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.1 8 3l5.7-5.7C34.5 6 29.5 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.7-.4-3.5z"
        />
        <path
          fill="#FF3D00"
          d="M6.3 14.7l6.6 4.8C14.6 15.9 18.9 13 24 13c3.1 0 5.8 1.1 8 3l5.7-5.7C34.5 6 29.5 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"
        />
        <path
          fill="#4CAF50"
          d="M24 44c5.4 0 10.3-1.8 14-5.7l-6.5-5.5c-2 1.5-4.6 2.4-7.5 2.4-5.2 0-9.6-3.3-11.3-7.9l-6.5 5C9.6 39.6 16.3 44 24 44z"
        />
        <path
          fill="#1976D2"
          d="M43.6 20.5H42V20H24v8h11.3c-.8 2.3-2.2 4.2-4.1 5.6l6.5 5.5C41.4 36 44 30.5 44 24c0-1.3-.1-2.7-.4-3.5z"
        />
      </svg>
      {t("Continue with Google")}
    </a>
  );
}
