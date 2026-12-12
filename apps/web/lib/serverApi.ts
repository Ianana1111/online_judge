import { cookies } from "next/headers";

// Server Components run inside the `web` container itself, so `NEXT_PUBLIC_API_URL`
// (which points at `localhost:4000` for the browser) would resolve to the web container,
// not the api container. Use the internal docker-network hostname here instead.
const API_URL = process.env.API_INTERNAL_URL ?? process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000";

/** Total time budget for one server-side API read, across retries. */
const FETCH_BUDGET_MS = 8000;
/** Pauses before the 2nd and 3rd attempts. */
const RETRY_DELAYS_MS = [150, 400];

/**
 * fetch() for the read-only GETs below, retried when the connection itself fails.
 *
 * In production a few percent of new connections from Vercel to api.judge.tw are dropped by the
 * network during the TLS handshake (ECONNRESET, "other side closed" after 0 bytes read, connect
 * ETIMEDOUT). Nothing reached the API, so trying again is safe. Only network errors are retried:
 * an HTTP response (including 4xx/5xx) is returned as-is, and the overall 8s budget is shared by
 * every attempt, so a slow API never makes a page wait longer than before.
 */
export async function fetchWithRetry(url: string, init: RequestInit = {}, delays: readonly number[] = RETRY_DELAYS_MS): Promise<Response> {
  const signal = AbortSignal.timeout(FETCH_BUDGET_MS);
  for (let attempt = 0; ; attempt++) {
    try {
      return await fetch(url, { ...init, signal });
    } catch (error) {
      if (signal.aborted || attempt >= delays.length) throw error;
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
      if (signal.aborted) throw error;
    }
  }
}

/** Server-side fetch for public (unauthenticated) data used in Server Components. Cached for 15s
 * (safe only because the response never varies by requester) — never use this for anything the
 * API computes differently for a logged-in vs anonymous caller, or Pro vs Free (see
 * serverFetchAuthed below). Pass cache: no-store for content that must disappear immediately
 * after moderation, including article metadata and structured data. */
export async function serverFetch<T>(path: string, options?: { cache: "no-store" }): Promise<T | null> {
  try {
    const res = await fetchWithRetry(`${API_URL}${path}`, { ...(options?.cache === "no-store" ? { cache: "no-store" } : { next: { revalidate: 15 } }) });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

/** Server-side fetch that forwards the caller's own session cookie, for endpoints whose response
 * depends on who's asking (solvedByMe, Pro-gated fields like cpeAppearances, etc.). Only GET
 * requests need this cookie forwarded — the API's CsrfGuard exempts non-mutating methods, so no
 * CSRF token is needed here. Never cached (`no-store`): Next's fetch cache key doesn't vary by
 * cookie, so caching a personalized response here would leak one user's view to the next visitor
 * of the same URL. */
export async function serverFetchAuthed<T>(path: string): Promise<T | null> {
  try {
    const cookieStore = await cookies();
    const res = await fetchWithRetry(`${API_URL}${path}`, {
      headers: { Cookie: cookieStore.toString() },
      cache: "no-store",
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

/** Result of a "detailed" fetch below — distinguishes a real 404 (the resource genuinely doesn't
 * exist, so `notFound()` is the right call) from every other failure (5xx, a cold-starting
 * container's 502, a timeout, a dropped connection), which should NOT render as "this page
 * doesn't exist." Plain `serverFetch`/`serverFetchAuthed` above collapse both cases to `null`,
 * which is fine for callers that already tolerate missing data (the homepage's problem list, the
 * sitemap) but was actively wrong for the two pages that call `notFound()` on `null` — a shared
 * problem or profile link hitting the API mid-cold-start rendered a hard 404 instead of a retry. */
export type DetailedFetchResult<T> = { ok: true; data: T } | { ok: false; notFound: true } | { ok: false; notFound: false };

/** Public (unauthenticated) counterpart to `serverFetch`, for the one or two call sites that need
 * to tell a real 404 apart from a transient failure — see `DetailedFetchResult`. */
export async function serverFetchDetailed<T>(path: string): Promise<DetailedFetchResult<T>> {
  try {
    const res = await fetchWithRetry(`${API_URL}${path}`, { next: { revalidate: 15 } });
    if (res.status === 404) return { ok: false, notFound: true };
    if (!res.ok) return { ok: false, notFound: false };
    return { ok: true, data: (await res.json()) as T };
  } catch {
    return { ok: false, notFound: false };
  }
}

/** Authenticated counterpart to `serverFetchAuthed` — see `DetailedFetchResult`. */
export async function serverFetchAuthedDetailed<T>(path: string): Promise<DetailedFetchResult<T>> {
  try {
    const cookieStore = await cookies();
    const res = await fetchWithRetry(`${API_URL}${path}`, {
      headers: { Cookie: cookieStore.toString() },
      cache: "no-store",
    });
    if (res.status === 404) return { ok: false, notFound: true };
    if (!res.ok) return { ok: false, notFound: false };
    return { ok: true, data: (await res.json()) as T };
  } catch {
    return { ok: false, notFound: false };
  }
}
