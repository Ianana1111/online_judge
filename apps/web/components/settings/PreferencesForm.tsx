"use client";

import { useEffect, useState } from "react";
import { apiFetch, ApiError } from "@/lib/api";
import { useAuthStore } from "@/store/auth";
import type { UserSettings } from "@/lib/types";
import { useLocale, useT } from "@/lib/i18n/LocaleContext";

const LANGUAGES = ["cpp17", "c11", "python3", "java17"];

function LanguageToggle() {
  const t = useT();
  const { locale, setLocale } = useLocale();

  return (
    <fieldset>
      <legend className="mb-1.5 block text-sm text-ink-300">{t("Display language")}</legend>
      <div className="grid grid-cols-2 gap-2">
        <button
          type="button"
          onClick={() => setLocale("zh-TW")}
          aria-pressed={locale === "zh-TW"}
          className={`oj-card p-2 text-sm font-medium transition-colors ${
            locale === "zh-TW" ? "border-brand text-brand" : "text-ink-300 hover:border-ink-500"
          }`}
        >
          繁體中文
        </button>
        <button
          type="button"
          onClick={() => setLocale("en")}
          aria-pressed={locale === "en"}
          className={`oj-card p-2 text-sm font-medium transition-colors ${
            locale === "en" ? "border-brand text-brand" : "text-ink-300 hover:border-ink-500"
          }`}
        >
          English
        </button>
      </div>
    </fieldset>
  );
}

export default function PreferencesForm() {
  const t = useT();
  const { user, patchUser } = useAuthStore();
  const [defaultLanguage, setDefaultLanguage] = useState("cpp17");
  const [dailyGoal, setDailyGoal] = useState(1);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    // Falls back to the pre-4e localStorage value on a user's first load after this shipped, so
    // nobody's existing choice silently resets to the default — server value wins once it exists.
    const fallbackLang = localStorage.getItem("oj:settings:language") ?? "cpp17";
    setDefaultLanguage(user?.settings.defaultLanguage ?? fallbackLang);
    setDailyGoal(user?.settings.dailyGoal ?? 1);
  }, [user]);

  async function save() {
    setSaving(true);
    setError(null);
    try {
      const { settings } = await apiFetch<{ settings: UserSettings }>("/users/me/settings", {
        method: "PATCH",
        body: { defaultLanguage, dailyGoal },
      });
      localStorage.setItem("oj:settings:language", defaultLanguage);
      if (user) patchUser(user.id, { settings });
      setSaved(true);
      setTimeout(() => setSaved(false), 1500);
    } catch (e) {
      // Previously had no catch at all — a failed save silently left `saving` reset to false with
      // no confirmation and no error, indistinguishable from a successful save at a glance.
      setError(e instanceof ApiError ? e.message : t("Could not save your preferences"));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="oj-card space-y-4 p-4">
      <h2 className="text-sm font-semibold text-ink-200">{t("Preferences")}</h2>
      <LanguageToggle />
      <div>
        <label htmlFor="settings-default-language" className="mb-1 block text-sm text-ink-300">{t("Default language")}</label>
        <select
          id="settings-default-language"
          value={defaultLanguage}
          onChange={(e) => setDefaultLanguage(e.target.value)}
          className="oj-input"
        >
          {LANGUAGES.map((l) => (
            <option key={l} value={l}>
              {l}
            </option>
          ))}
        </select>
      </div>
      <div>
        <label htmlFor="settings-daily-goal" className="mb-1 block text-sm text-ink-300">{t("Daily goal")}</label>
        <input
          id="settings-daily-goal"
          type="number"
          min={1}
          max={50}
          className="oj-input"
          value={dailyGoal}
          onChange={(e) => setDailyGoal(Math.max(1, Math.min(50, parseInt(e.target.value, 10) || 1)))}
        />
        <p className="mt-1 text-xs text-ink-500">{t("Problems to solve per day to keep your streak on track.")}</p>
      </div>
      <p className="text-xs text-ink-500">
        {t("Light/dark theme is in the top-right corner of the page, next to your account menu.")}
      </p>
      {error && <p className="text-sm text-verdict-wa">{error}</p>}
      <button onClick={save} disabled={saving} className="oj-btn-primary">
        {saving ? t("Saving…") : saved ? t("Saved ✓") : t("Save")}
      </button>
    </div>
  );
}
