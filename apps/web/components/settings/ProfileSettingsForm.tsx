"use client";

import { useEffect, useRef, useState } from "react";
import { SCHOOL_CATALOG_ACADEMIC_YEAR } from "@oj/shared";
import { apiFetch, ApiError } from "@/lib/api";
import { useAuthStore } from "@/store/auth";
import Avatar from "@/components/Avatar";
import SchoolCombobox from "@/components/SchoolCombobox";
import { resizeImageToDataUrl, AVATAR_MAX_DATA_URL_BYTES } from "@/lib/avatarUpload";
import { useT } from "@/lib/i18n/LocaleContext";
import SchoolEmailVerification from "./SchoolEmailVerification";

export default function ProfileSettingsForm() {
  const t = useT();
  const { user, patchUser } = useAuthStore();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [bio, setBio] = useState(user?.bio ?? "");
  const [avatarPreview, setAvatarPreview] = useState<string | null>(user?.avatarUrl ?? null);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [schoolSaving, setSchoolSaving] = useState(false);

  useEffect(() => {
    setBio(user?.bio ?? "");
    setAvatarPreview(user?.avatarUrl ?? null);
  }, [user?.id, user?.bio, user?.avatarUrl]);

  async function onSchoolChange(school: string | null) {
    if (!user) return;
    setError(null);
    setSchoolSaving(true);
    try {
      const updated = await apiFetch<{
        bio: string;
        avatarUrl: string | null;
        school: string | null;
        schoolEmail: string | null;
        schoolVerifiedAt: string | null;
      }>("/users/me/profile", { method: "PATCH", body: { school } });
      // A school change resets verification server-side (see users.service.updateProfile) —
      // carry that reset into the store too, not just the new school name, so the verification
      // section doesn't keep showing the previous school's "verified" state for a stale beat.
      patchUser(user.id, { school: updated.school, schoolEmail: updated.schoolEmail, schoolVerifiedAt: updated.schoolVerifiedAt });
    } catch (e) {
      setError(e instanceof ApiError ? e.message : t("Could not update school"));
    } finally {
      setSchoolSaving(false);
    }
  }

  async function onPickAvatar(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = ""; // lets picking the exact same file again re-fire onChange
    if (!file) return;
    setError(null);
    setUploading(true);
    try {
      const dataUrl = await resizeImageToDataUrl(file);
      if (dataUrl.length > AVATAR_MAX_DATA_URL_BYTES) {
        setError(t("Image is too large even after compression — try a smaller or simpler picture."));
        return;
      }
      setAvatarPreview(dataUrl);
      const { avatarUrl } = await apiFetch<{ bio: string; avatarUrl: string | null }>("/users/me/profile", {
        method: "PATCH",
        body: { avatarUrl: dataUrl },
      });
      if (user) patchUser(user.id, { avatarUrl });
    } catch (e) {
      setError(e instanceof ApiError ? e.message : t("Could not upload avatar"));
    } finally {
      setUploading(false);
    }
  }

  async function removeAvatar() {
    setError(null);
    setUploading(true);
    try {
      const { avatarUrl } = await apiFetch<{ bio: string; avatarUrl: string | null }>("/users/me/profile", {
        method: "PATCH",
        body: { avatarUrl: null },
      });
      setAvatarPreview(avatarUrl);
      if (user) patchUser(user.id, { avatarUrl });
    } catch (e) {
      setError(e instanceof ApiError ? e.message : t("Could not remove avatar"));
    } finally {
      setUploading(false);
    }
  }

  async function saveBio() {
    setError(null);
    setSaving(true);
    try {
      const { bio: savedBio } = await apiFetch<{ bio: string; avatarUrl: string | null }>("/users/me/profile", {
        method: "PATCH",
        body: { bio },
      });
      if (user) patchUser(user.id, { bio: savedBio });
      setSaved(true);
      setTimeout(() => setSaved(false), 1500);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : t("Could not save motto"));
    } finally {
      setSaving(false);
    }
  }

  if (!user) return null;

  const schoolLocked = !!user.school && !!user.schoolVerifiedAt;

  return (
    <div className="oj-card space-y-5 p-4">
      <h2 className="text-sm font-semibold text-ink-200">{t("Profile")}</h2>

      <div>
        <label htmlFor="settings-avatar" className="mb-2 block text-sm text-ink-300">{t("Avatar")}</label>
        <div className="flex items-center gap-4">
          <Avatar avatarUrl={avatarPreview} handle={user.handle} size={72} />
          <div className="flex flex-col gap-2">
            <input id="settings-avatar" ref={fileInputRef} type="file" accept="image/*" onChange={onPickAvatar} className="hidden" />
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              disabled={uploading}
              className="oj-btn-secondary px-3 py-1.5 text-xs"
            >
              {uploading ? t("Uploading…") : t("Change photo")}
            </button>
            {avatarPreview && (
              <button
                type="button"
                onClick={removeAvatar}
                disabled={uploading}
                className="text-xs text-ink-500 hover:text-verdict-wa"
              >
                {t("Remove photo")}
              </button>
            )}
          </div>
        </div>
      </div>

      <div>
        <label htmlFor="settings-bio" className="mb-1 block text-sm text-ink-300">{t("Motto")}</label>
        <input
          id="settings-bio"
          className="oj-input"
          value={bio}
          onChange={(e) => setBio(e.target.value)}
          maxLength={200}
          placeholder={t("A line about yourself, shown on your public profile")}
        />
        <p className="mt-1 text-xs text-ink-500">{bio.length}/200</p>
      </div>

      <div>
        <label htmlFor="settings-school" className="mb-1 block text-sm text-ink-300">{t("School")}</label>
        {schoolLocked ? (
          // Once verified the school is permanent (enforced in users.service.updateProfile too) —
          // showing a disabled picker would invite clicking at something that can never change, so
          // it becomes a plain read-only field instead.
          <>
            <div className="flex items-center justify-between gap-2 rounded border border-verdict-ac/40 bg-verdict-ac/5 px-3 py-2">
              <span className="min-w-0 truncate text-sm text-ink-50">{user.school}</span>
              <span className="shrink-0 text-xs font-semibold text-verdict-ac">✓ {t("Verified")}</span>
            </div>
            <p className="mt-1 text-xs text-ink-500">
              {t("Verified via {email} — your school is now permanent and can't be changed.", {
                email: user.schoolEmail ?? "",
              })}
            </p>
          </>
        ) : (
          <>
            <p className="mb-2 text-xs leading-5 text-ink-400">{t("School catalog")} · {SCHOOL_CATALOG_ACADEMIC_YEAR} 學年度</p>
            <SchoolCombobox id="settings-school" value={user.school} onChange={onSchoolChange} />
            <p className="mt-1 text-xs text-ink-500">
              {schoolSaving ? t("Saving…") : t("Shown on your public profile and the leaderboard.")}
            </p>
            {user.school && <SchoolEmailVerification key={user.school} school={user.school} />}
          </>
        )}
      </div>

      {error && <p className="text-sm text-verdict-wa">{error}</p>}
      <button onClick={saveBio} disabled={saving || bio === (user.bio ?? "")} className="oj-btn-primary">
        {saving ? t("Saving…") : saved ? t("Saved ✓") : t("Save")}
      </button>
    </div>
  );
}
