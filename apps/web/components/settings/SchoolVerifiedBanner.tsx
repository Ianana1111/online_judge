"use client";

import { useEffect } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useAuthStore } from "@/store/auth";
import { useT } from "@/lib/i18n/LocaleContext";

/** Reads ?schoolVerified=0|1 left by the API's redirect after the emailed link is clicked
 * (users.controller.confirmSchoolVerification), re-hydrates the user (the verification happened
 * server-side, outside this tab's own state) and shows the result once, then strips the param so
 * a reload doesn't re-show the banner. Split out from the page body since useSearchParams needs
 * its own Suspense boundary. */
export default function SchoolVerifiedBanner() {
  const t = useT();
  const router = useRouter();
  const searchParams = useSearchParams();
  const hydrate = useAuthStore((s) => s.hydrate);
  const result = searchParams.get("schoolVerified");

  useEffect(() => {
    if (!result) return;
    if (result === "1") hydrate();
    router.replace("/settings", { scroll: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [result]);

  if (!result) return null;
  return (
    <div
      className={`mb-4 rounded border p-3 text-sm ${
        result === "1" ? "border-verdict-ac/40 bg-verdict-ac/10 text-verdict-ac" : "border-verdict-wa/40 bg-verdict-wa/10 text-verdict-wa"
      }`}
    >
      {result === "1"
        ? t("School email verified ✓")
        : result === "duplicate"
          ? t("That email has already been used to verify a different account — each school email can only verify one account.")
          : t("That verification link is invalid or expired — try sending a new one.")}
    </div>
  );
}
