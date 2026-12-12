"use client";

import { useEffect, useId, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { createPortal } from "react-dom";
import Link from "next/link";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import TestPanel from "@/components/TestPanel";
import VerticalSplitPane from "@/components/VerticalSplitPane";
import { apiFetch, ApiError, openSubmissionStream } from "@/lib/api";
import { useAuthStore } from "@/store/auth";
import type { BillingStatus, Sample, SubmissionDetail, SubmissionResultTab } from "@/lib/types";
import { LANGUAGE_LABEL } from "@/lib/types";
import { useT } from "@/lib/i18n/LocaleContext";
import { rememberPractice } from "@/lib/recentPractice";

// Monaco is a large editor bundle unrelated to the rest of the problem page (statement, tabs,
// discussion) — deferring it out of the initial page JS keeps that content interactive sooner.
// ssr:false because Monaco reaches for `window`/`navigator` at import time.
const CodeEditor = dynamic(() => import("@/components/CodeEditor"), {
  ssr: false,
  loading: () => <div className="oj-card h-[480px] animate-pulse bg-ink-900" />,
});

const LANGUAGES = ["cpp17", "c11", "python3", "java17"];
const COOLDOWN_MS = 10_000;

const STUB: Record<string, string> = {
  // Standard <iostream>, not GCC's non-standard <bits/stdc++.h>: UVa's compiler rejects the latter
  // with a Compile Error, so the default template must work on the judge we actually submit to.
  cpp17: '#include <iostream>\nusing namespace std;\n\nint main() {\n    \n    return 0;\n}\n',
  c11: '#include <stdio.h>\n\nint main(void) {\n    \n    return 0;\n}\n',
  python3: "import sys\n\ndef main():\n    pass\n\nif __name__ == '__main__':\n    main()\n",
  java17: 'import java.util.*;\n\npublic class Main {\n    public static void main(String[] args) {\n        \n    }\n}\n',
};

export default function SubmissionPanel({
  problemId,
  slug,
  contestId,
  contestParticipantId,
  locked = false,
  judgeable = true,
  samples = [],
  checkerType = "IGNORE_TRAILING_WS",
  fullHeight = false,
  actionsContainer,
  attemptNumber,
  onResult,
}: {
  problemId: string;
  slug: string;
  contestId?: string;
  contestParticipantId?: string;
  /** See ProblemView's own comment — namespaces the draft key below per contest attempt. */
  attemptNumber?: number;
  locked?: boolean;
  /** False for reference-only problems with no matching UVa id (some archived GPE problems) —
   * submitting would just burn the user's quota/cooldown for a guaranteed system-error verdict,
   * so block it client-side with an explanation instead of letting them find out the hard way. */
  judgeable?: boolean;
  /** This problem's sample input/output pairs — seeds the Run panel's default test cases. */
  samples?: Sample[];
  checkerType?: "EXACT" | "IGNORE_TRAILING_WS" | "FLOAT" | "SPECIAL";
  /** Standalone problem page only (see ProblemView/SplitPane) — splits the editor and TestPanel
   * into their own independently-resizable, independently-scrolling halves instead of the normal
   * one-after-another stack a contest-embedded ProblemView still uses. */
  fullHeight?: boolean;
  /** Desktop workspace toolbar; undefined keeps the actions beside the mobile editor. */
  actionsContainer?: HTMLElement | null;
  /** Called once a submission reaches a terminal verdict — ProblemView shows this as a dynamic
   * last tab (see its own TAB_ORDER) instead of this panel rendering the result inline. Not called
   * for PENDING/JUDGING; the submit button's own "Pending…" state covers that in-between window. */
  onResult?: (result: SubmissionResultTab) => void;
}) {
  const t = useT();
  const { user, status: authStatus } = useAuthStore();
  const runFormId = useId();
  const [runState, setRunState] = useState({ running: false, disabled: true, cooldownSeconds: 0 });
  // Scoped per-account (not just per-problem): an unscoped key meant any browser session — logged
  // out, or logged into a different account — would read back whatever the last signed-in user on
  // this device had typed, which is both a privacy leak on shared/public machines and confusing on
  // your own. null while logged out so no draft is ever read or written for an anonymous session.
  //
  // Inside a contest, additionally namespaced by contestId+attemptNumber so a fresh attempt (or a
  // different contest reusing the same problem) never inherits code from elsewhere — including
  // standalone practice on this same problem outside any contest — which would otherwise let
  // someone just resubmit an already-known-correct answer instead of actually re-solving it.
  const storageKey = user
    ? contestId && attemptNumber != null
      ? `oj:draft:${user.id}:${slug}:contest:${contestId}:${attemptNumber}`
      : `oj:draft:${user.id}:${slug}`
    : null;
  const [languageKey, setLanguageKey] = useState("cpp17");
  const [sourceCode, setSourceCode] = useState(STUB.cpp17);
  const [loadedDraftKey, setLoadedDraftKey] = useState<string | null>(null);
  const languageDrafts = useRef<Record<string, string>>({});
  const requestRef = useRef<{ payload: string; id: string } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  // True from the moment a submission is accepted until its verdict comes back over SSE — drives
  // the submit button's "Pending…" state. Distinct from `submitting`, which only covers the POST
  // request itself (typically well under a second); this covers the actual judging wait.
  const [judging, setJudging] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cooldownUntil, setCooldownUntil] = useState(0);
  const [now, setNow] = useState(Date.now());
  const esRef = useRef<{ close: () => void } | null>(null);
  const qc = useQueryClient();

  // FREE-plan submit quota, shown proactively so a user finds out they're capped before they hit
  // the wall instead of only from a rejected submission. PRO/admin/student accounts have no cap
  // (see billing.service.isProActive), so this stays hidden for them (limit === null).
  const { data: billing } = useQuery({
    queryKey: ["billing", "me"],
    queryFn: () => apiFetch<BillingStatus>("/billing/me"),
    enabled: !!user,
    staleTime: 30_000,
  });

  useEffect(() => {
    setLoadedDraftKey(null);
    if (!storageKey) return;
    const preferred = user?.settings.defaultLanguage;
    let language = preferred && LANGUAGES.includes(preferred) ? preferred : "cpp17";
    let source = STUB[language];
    const saved: Record<string, string> = {};
    try {
      const parsed = JSON.parse(localStorage.getItem(storageKey) ?? "null");
      for (const key of LANGUAGES) if (typeof parsed?.sources?.[key] === "string") saved[key] = parsed.sources[key];
      if (parsed && LANGUAGES.includes(parsed.languageKey) && typeof parsed.sourceCode === "string") {
        language = parsed.languageKey; source = parsed.sourceCode; saved[language] = source;
      }
    } catch { /* Storage may be unavailable in private mode. Keep editing usable. */ }
    languageDrafts.current = saved;
    setLanguageKey(language); setSourceCode(source); setLoadedDraftKey(storageKey);
  // A preference change applies to the next new draft, never resets an open editor.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storageKey]);

  useEffect(() => {
    if (!storageKey || loadedDraftKey !== storageKey) return;
    languageDrafts.current[languageKey] = sourceCode;
    try { localStorage.setItem(storageKey, JSON.stringify({ languageKey, sourceCode, sources: languageDrafts.current })); }
    catch { setError(t("Your browser could not save this draft. Copy your code before leaving.")); }
    if (user && !contestId && sourceCode.trim() && sourceCode !== STUB[languageKey]) {
      try { rememberPractice(user.id, slug); } catch { /* The code draft has its own visible storage error above. */ }
    }
  }, [storageKey, loadedDraftKey, languageKey, sourceCode, t, user, contestId, slug]);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, []);

  useEffect(() => () => esRef.current?.close(), []);

  const cooldownRemaining = Math.max(0, cooldownUntil - now);
  const canSubmit =
    judgeable && !locked && !submitting && !judging && cooldownRemaining <= 0 && sourceCode.trim().length > 0;

  async function handleSubmit() {
    setError(null);
    setSubmitting(true);
    // Snapshotted here, not read again from state later — the editor stays live while judging is
    // in flight, so by the time the SSE verdict arrives `sourceCode`/`languageKey` may already
    // reflect edits made *after* this particular submission, not what it actually judged.
    const submittedSourceCode = sourceCode;
    const submittedLanguageKey = languageKey;
    try {
      const payload = JSON.stringify({ problemId, contestId, contestParticipantId, languageKey, sourceCode });
      if (requestRef.current?.payload !== payload) requestRef.current = { payload, id: crypto.randomUUID() };
      const { id } = await apiFetch<{ id: string }>("/submissions", {
        method: "POST",
        body: { problemId, contestId, contestParticipantId, languageKey, sourceCode, clientRequestId: requestRef.current.id },
      });
      requestRef.current = null;
      setCooldownUntil(Date.now() + COOLDOWN_MS);
      setJudging(true);
      // A successful submission just consumed one unit of a FREE user's quota server-side —
      // refetch so the indicator below reflects it immediately instead of going stale until the
      // next unrelated billing fetch.
      qc.invalidateQueries({ queryKey: ["billing", "me"] });
      esRef.current?.close();
      const es = openSubmissionStream(id);
      esRef.current = es;
      es.addEventListener("status", (evt) => {
        const payload = JSON.parse((evt as MessageEvent).data) as SubmissionDetail;
        if (payload.verdict === "PENDING" || payload.verdict === "JUDGING") return;
        setJudging(false);
        if (payload.verdict === "AC") {
          void qc.invalidateQueries({ queryKey: ["problem-stats"] });
          void qc.invalidateQueries({ queryKey: ["problem-stats-run"] });
        }
        onResult?.({
          verdict: payload.verdict,
          timeMs: payload.timeMs,
          memoryKb: payload.memoryKb,
          compileError: payload.compileError,
          sourceCode: submittedSourceCode,
          languageKey: submittedLanguageKey,
          createdAt: payload.createdAt,
        });
        es.close();
      });
      es.onerror = () => {
        setJudging(false);
        es.close();
      };
    } catch (e) {
      if (e instanceof ApiError) {
        // 403 covers two distinct causes here — a closed/not-yet-started contest window, and a
        // FREE-plan submit quota exceeded — and the backend already returns the right specific
        // message for whichever one actually happened, so just surface it rather than guessing
        // with a single hardcoded string (that used to always say "contest window closed," even
        // when the real reason was the submit cap).
        if (e.status === 429) setError(t("You're submitting too fast — wait a few seconds and try again."));
        else setError(e.message);
      } else {
        setError(t("Something went wrong submitting your code."));
      }
    } finally {
      setSubmitting(false);
    }
  }

  // Nothing to key a draft or a submission to without an account — and showing the editor here
  // used to mean whatever the last signed-in user on this device typed leaked into an anonymous
  // session (see the storageKey comment above). Loading state first so this doesn't flash before
  // hydrate() resolves.
  if (authStatus !== "ready") {
    return <div className={`oj-card rounded-xl animate-pulse bg-ink-900 ${fullHeight ? "h-full" : "h-[480px]"}`} />;
  }
  if (!user) {
    return (
      <div className={`oj-card rounded-xl flex flex-col items-center justify-center gap-3 p-6 text-center ${fullHeight ? "h-full" : "h-[480px]"}`}>
        <p className="text-sm text-ink-300">{t("Log in to write and submit code for this problem.")}</p>
        <Link href="/login" className="oj-btn-primary px-4 py-2 text-sm">
          {t("Log in")}
        </Link>
      </div>
    );
  }

  const actions = (
    <div className="flex shrink-0 items-center justify-center gap-2">
      <button type="submit" form={runFormId} disabled={runState.disabled || locked}
          className="inline-flex min-h-10 min-w-20 lg:min-h-8 items-center justify-center gap-1.5 rounded-lg border border-white/20 bg-[#111111] px-3 py-1 text-sm font-semibold text-white transition-colors hover:bg-[#262626] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand disabled:cursor-not-allowed disabled:opacity-50">
          {runState.running ? t("Running…") : runState.cooldownSeconds > 0 ? t("Wait {n}s", { n: runState.cooldownSeconds }) : t("▶ Run")}
      </button>
      <button type="button" onClick={handleSubmit} disabled={!canSubmit} className="oj-btn-primary min-h-10 min-w-20 lg:min-h-8 rounded-lg px-3 py-1">
          {!judgeable
            ? t("Not gradeable")
            : locked
              ? t("Locked")
              : submitting
                ? t("Submitting…")
                : judging
                  ? t("Pending…")
                  : cooldownRemaining > 0
                    ? t("Wait {n}s", { n: Math.ceil(cooldownRemaining / 1000) })
                    : t("Submit")}
      </button>
    </div>
  );

  const controls = (
    <div className="space-y-2">
      {!judgeable && (
        <p className="rounded border border-ink-700 bg-ink-800/60 px-3 py-2 text-xs text-ink-400">
          {t("This problem has no matching UVa judge, so it isn't gradeable here — reference-only. Use it for reading/practice; submitting is disabled.")}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="flex items-center gap-2 text-sm font-semibold text-ink-200"><span aria-hidden="true" className="font-mono text-brand">&lt;/&gt;</span>{t("Code")}</span>
        <div className="ml-auto flex min-w-0 items-center gap-3">
          {billing && billing.submits.limit != null && (
            <p className="min-w-0 text-right text-[11px] leading-4 text-ink-400">
              {billing.submits.used >= billing.submits.limit ? (
                <span className="text-verdict-wa">
                  {t("You've used all {limit} free submissions —", { limit: billing.submits.limit })}{" "}
                  <Link href="/upgrade" className="underline hover:text-brand">
                    {t("upgrade to Pro")}
                  </Link>{" "}
                  {t("for unlimited.")}{" "}
                  <Link href="/invite" className="underline hover:text-brand">
                    {t("Or invite a friend for free Pro")}
                  </Link>
                </span>
              ) : (
                <>
                  {t("{used}/{limit} free submissions used", { used: billing.submits.used, limit: billing.submits.limit })}
                  {billing.submits.limit - billing.submits.used <= 3 && (
                    <>
                      {" · "}
                      <Link href="/upgrade" className="underline hover:text-brand">
                        {t("upgrade to Pro")}
                      </Link>
                    </>
                  )}
                </>
              )}
            </p>
          )}
          {/* appearance-none: Linux WebKit otherwise draws a taller native GTK menulist that ignores our sizing. */}
          <span className="relative inline-flex shrink-0">
            <select
              aria-label={t("Language")}
              value={languageKey}
              onChange={(e) => {
                const next = e.target.value;
                languageDrafts.current[languageKey] = sourceCode;
                setLanguageKey(next);
                setSourceCode(languageDrafts.current[next] ?? STUB[next] ?? "");
              }}
              className="h-6 max-w-40 appearance-none rounded-md border border-transparent bg-transparent py-0 pl-2 pr-6 text-sm leading-6 text-ink-200 hover:bg-ink-800 focus:border-brand focus:outline-none"
            >
              {LANGUAGES.map((l) => (
                <option key={l} value={l}>
                  {t(LANGUAGE_LABEL[l])}
                </option>
              ))}
            </select>
            <svg aria-hidden="true" viewBox="0 0 12 12" className="pointer-events-none absolute right-2 top-1/2 h-3 w-3 -translate-y-1/2 text-ink-400">
              <path d="M3 4.5 6 7.5 9 4.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </span>
        </div>
      </div>

      {actionsContainer === undefined && <div className="flex justify-center py-1">{actions}</div>}

      {error && (
        <p className="rounded border border-verdict-wa/40 bg-verdict-wa/10 px-3 py-2 text-sm text-verdict-wa">
          {error}
        </p>
      )}
    </div>
  );

  const bottomContent = (
    <TestPanel
      problemId={problemId}
      slug={slug}
      userId={user.id}
      languageKey={languageKey}
      sourceCode={sourceCode}
      samples={samples}
      checkerType={checkerType}
      formId={runFormId}
      onRunStateChange={setRunState}
      locked={locked}
    />
  );

  const editorPanel = (
    <div className={`code-panel flex min-w-0 flex-col overflow-hidden rounded-xl border border-ink-700 bg-ink-900 ${fullHeight ? "h-full min-h-0" : ""}`}>
      <div className="shrink-0 border-b border-ink-700 bg-ink-800/35 px-3 py-1.5">{controls}</div>
      <div className={fullHeight ? "min-h-0 flex-1" : ""}>
        <CodeEditor languageKey={languageKey} value={sourceCode} onChange={setSourceCode} fillHeight={fullHeight} embedded />
      </div>
    </div>
  );

  return (
    <>
      {actionsContainer && createPortal(actions, actionsContainer)}
      {fullHeight ? (
        <VerticalSplitPane top={editorPanel} bottom={<div className="h-full min-h-0 overflow-y-auto rounded-xl">{bottomContent}</div>} />
      ) : (
        <div className="space-y-3">{editorPanel}{bottomContent}</div>
      )}
    </>
  );
}
