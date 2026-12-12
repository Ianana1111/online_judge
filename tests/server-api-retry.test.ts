import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchWithRetry } from "@/lib/serverApi";

// What undici throws when the TLS handshake to api.judge.tw is dropped (seen in production logs).
const networkError = () => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) });

afterEach(() => vi.unstubAllGlobals());

describe("fetchWithRetry", () => {
  it("retries a dropped connection and returns the response that got through", async () => {
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(networkError())
      .mockRejectedValueOnce(networkError())
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const res = await fetchWithRetry("https://api.example.test/problems", { cache: "no-store" }, [0, 0]);
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    // Each attempt keeps the caller's options and shares one timeout signal.
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ cache: "no-store" });
    expect(fetchMock.mock.calls[0][1].signal).toBe(fetchMock.mock.calls[2][1].signal);
  });

  it("gives up after the last retry and surfaces the network error", async () => {
    const fetchMock = vi.fn().mockRejectedValue(networkError());
    vi.stubGlobal("fetch", fetchMock);
    await expect(fetchWithRetry("https://api.example.test/x", {}, [0, 0])).rejects.toThrow("fetch failed");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("never retries an HTTP response, even an error status", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("down", { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    const res = await fetchWithRetry("https://api.example.test/x", {}, [0, 0]);
    expect(res.status).toBe(503);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not retry once the shared time budget is spent", async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_, reject) => {
        init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
      }));
      vi.stubGlobal("fetch", fetchMock);
      const pending = fetchWithRetry("https://api.example.test/slow", {}, [0, 0]);
      const assertion = expect(pending).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(8000);
      await assertion;
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
