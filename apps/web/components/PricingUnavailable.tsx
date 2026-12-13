"use client";

import { useT } from "@/lib/i18n/LocaleContext";

export default function PricingUnavailable({ error, retry }: { error: boolean; retry: () => void }) {
  const t = useT();
  return <div role="status" className="rounded-lg border border-ink-700 p-3 text-sm text-ink-300">
    <p>{error ? t("Prices could not be loaded. Please retry before checking out.") : t("Checking current prices…")}</p>
    {error && <button type="button" onClick={retry} className="oj-btn-secondary mt-2 px-3 py-1.5">{t("Retry")}</button>}
  </div>;
}
