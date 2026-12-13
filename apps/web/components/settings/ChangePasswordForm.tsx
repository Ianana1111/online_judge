"use client";

import { useState } from "react";
import { apiFetch, ApiError, setCsrfToken } from "@/lib/api";
import { useT } from "@/lib/i18n/LocaleContext";

export default function ChangePasswordForm() {
  const t = useT();
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);
  const [saving, setSaving] = useState(false);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSuccess(false);
    if (newPassword !== confirmPassword) {
      setError(t("New password and confirmation don't match"));
      return;
    }
    setSaving(true);
    try {
      // Changing your password rotates the server-side session (see UsersController), which
      // issues a new csrf_token cookie too — without updating the in-memory copy here, every
      // CSRF-protected request after this one would fail until the next /auth/me refetch.
      const { csrfToken } = await apiFetch<{ csrfToken: string }>("/users/me/password", {
        method: "PATCH",
        body: { currentPassword, newPassword },
      });
      setCsrfToken(csrfToken);
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      setSuccess(true);
      setTimeout(() => setSuccess(false), 3000);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : t("Could not change password"));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={onSubmit} className="oj-card space-y-3 p-4">
      <h2 className="text-sm font-semibold text-ink-200">{t("Change password")}</h2>
      <div>
        <label htmlFor="settings-current-password" className="mb-1 block text-sm text-ink-300">{t("Current password")}</label>
        <input
          id="settings-current-password"
          type="password"
          className="oj-input"
          value={currentPassword}
          onChange={(e) => setCurrentPassword(e.target.value)}
          required
        />
      </div>
      <div>
        <label htmlFor="settings-new-password" className="mb-1 block text-sm text-ink-300">{t("New password")}</label>
        <input
          id="settings-new-password"
          type="password"
          className="oj-input"
          value={newPassword}
          onChange={(e) => setNewPassword(e.target.value)}
          minLength={8}
          required
        />
      </div>
      <div>
        <label htmlFor="settings-confirm-password" className="mb-1 block text-sm text-ink-300">{t("Confirm new password")}</label>
        <input
          id="settings-confirm-password"
          type="password"
          className="oj-input"
          value={confirmPassword}
          onChange={(e) => setConfirmPassword(e.target.value)}
          minLength={8}
          required
        />
      </div>
      {error && <p className="text-sm text-verdict-wa">{error}</p>}
      <button type="submit" disabled={saving} className="oj-btn-primary">
        {saving ? t("Saving…") : success ? t("Password changed ✓") : t("Change password")}
      </button>
    </form>
  );
}
