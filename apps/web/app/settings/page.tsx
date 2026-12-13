"use client";

import { Suspense, useEffect, useState } from "react";
import Link from "next/link";
import { useAuthStore } from "@/store/auth";
import AccountSecuritySettings from "@/components/AccountSecuritySettings";
import { useT } from "@/lib/i18n/LocaleContext";
import SchoolVerifiedBanner from "@/components/settings/SchoolVerifiedBanner";
import ProfileSettingsForm from "@/components/settings/ProfileSettingsForm";
import ChangeHandleForm from "@/components/settings/ChangeHandleForm";
import DeleteAccountSection from "@/components/settings/DeleteAccountSection";
import ChangePasswordForm from "@/components/settings/ChangePasswordForm";
import PreferencesForm from "@/components/settings/PreferencesForm";

const SECTIONS = [
  { key: "profile", label: "Profile", render: () => <ProfileSettingsForm /> },
  {
    key: "account",
    label: "Account",
    render: () => (
      <div className="space-y-4">
        <ChangeHandleForm />
        <DeleteAccountSection />
      </div>
    ),
  },
  { key: "password", label: "Password", render: () => <ChangePasswordForm /> },
  { key: "security", label: "Security", render: () => <AccountSecuritySettings /> },
  { key: "preferences", label: "Preferences", render: () => <PreferencesForm /> },
] as const;

export default function SettingsPage() {
  const t = useT();
  const { user, status } = useAuthStore();
  // Lands on "account" when returning from the Google re-auth round trip DeleteAccountSection
  // kicks off (?reauth=1 / ?reauthError=1) — otherwise that section, and the effect in it that
  // reopens the delete dialog, would never even mount. Read directly off window.location rather
  // than useSearchParams() so this initializer doesn't need a Suspense boundary.
  const [active, setActive] = useState<(typeof SECTIONS)[number]["key"]>("profile");
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    setActive(params.get("section") === "security" ? "security" : params.get("reauth") === "1" || params.get("reauthError") === "1" ? "account" : "profile");
  }, []);
  const activeSection = SECTIONS.find((s) => s.key === active) ?? SECTIONS[0];

  // Previously this rendered the heading and all four (non-functional) tabs regardless of auth
  // state — an anonymous visitor saw a page that looked interactive but was permanently empty,
  // since every section's form bails out internally on `!user`. Gate at the top instead, same
  // pattern as /contests and /classes.
  if (status === "ready" && !user) {
    return (
      <div className="mx-auto max-w-3xl py-8">
        <h1 className="mb-6 font-display text-2xl font-bold text-ink-50">{t("Settings")}</h1>
        <div className="oj-card p-6 text-center">
          <p className="text-sm text-ink-300">{t("Log in to manage your account settings.")}</p>
          <Link href="/login" className="oj-btn-primary mt-3 inline-block px-4 py-2 text-sm">
            {t("Log in")}
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-3xl py-8">
      <h1 className="mb-6 font-display text-2xl font-bold text-ink-50">{t("Settings")}</h1>
      <Suspense>
        <SchoolVerifiedBanner />
      </Suspense>
      <div className="flex flex-col gap-4 sm:flex-row sm:gap-8">
        <aside className="shrink-0 sm:w-40">
          <div
            role="tablist"
            aria-label={t("Settings sections")}
            aria-orientation="vertical"
            className="flex flex-row flex-wrap gap-1 sm:flex-col"
            onKeyDown={(e) => {
              if (!["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight"].includes(e.key)) return;
              e.preventDefault();
              const dir = e.key === "ArrowDown" || e.key === "ArrowRight" ? 1 : -1;
              const i = SECTIONS.findIndex((s) => s.key === active);
              const next = (i + dir + SECTIONS.length) % SECTIONS.length;
              setActive(SECTIONS[next].key);
              document.getElementById(`settings-tab-${SECTIONS[next].key}`)?.focus();
            }}
          >
            {SECTIONS.map((s) => (
              <button
                key={s.key}
                id={`settings-tab-${s.key}`}
                role="tab"
                aria-selected={active === s.key}
                aria-controls={`settings-tabpanel-${s.key}`}
                tabIndex={active === s.key ? 0 : -1}
                onClick={() => setActive(s.key)}
                className={`rounded px-3 py-1.5 text-left text-sm font-medium transition-colors ${
                  active === s.key ? "bg-brand/10 text-brand" : "text-ink-300 hover:bg-ink-800 hover:text-ink-50"
                }`}
              >
                {t(s.label)}
              </button>
            ))}
          </div>
        </aside>
        <div
          id={`settings-tabpanel-${activeSection.key}`}
          role="tabpanel"
          aria-labelledby={`settings-tab-${activeSection.key}`}
          className="min-w-0 flex-1"
        >
          {activeSection.render()}
        </div>
      </div>
    </div>
  );
}
