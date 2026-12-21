import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { doGet, flushUrlFetchCount_, flushUrlFetchCountAtExit_, meteredFetch_, meteredFetchAll_, recordUrlFetch_ } from "../src/Code.js";

// Dummy values only.
let store;
let setProperty;

beforeEach(() => {
  vi.useFakeTimers();
  // 2026-12-22 05:00 JST = 2026-12-21 12:00 PST (Pacific date differs).
  vi.setSystemTime(new Date("2026-12-22T05:00:00+09:00"));
  store = {};
  setProperty = vi.fn((k, v) => { store[k] = v; });
  globalThis.PropertiesService = {
    getScriptProperties: () => ({
      getProperty: (k) => (k in store ? store[k] : null),
      setProperty,
      getProperties: () => ({ ...store }),
      deleteProperty: (k) => { delete store[k]; },
    }),
  };
  delete globalThis.Utilities; // exercise the Intl fallback
  globalThis.UrlFetchApp = {
    fetch: vi.fn(() => ({ getResponseCode: () => 200, getContentText: () => "{}" })),
    fetchAll: vi.fn((reqs) => reqs.map(() => ({}))),
  };
  globalThis.ContentService = {
    MimeType: { JSON: "application/json" },
    createTextOutput: vi.fn((content) => ({
      content,
      setMimeType() { return this; },
    })),
  };
  delete globalThis.LockService;
  // Clear any pending counts left by a previous test, then start clean.
  flushUrlFetchCount_();
  store = { URLFETCH_STATS_TOKEN: "stats-token" };
  setProperty.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("UrlFetch meter buffering", () => {
  it("buffers counts in memory and writes once on flush", () => {
    meteredFetch_("https://example.com/");
    meteredFetch_("https://example.com/");
    expect(store["urlfetch_count_2026-12-21"]).toBeUndefined();
    expect(setProperty).not.toHaveBeenCalled();
    flushUrlFetchCount_();
    expect(store["urlfetch_count_2026-12-21"]).toBe("2");
    expect(setProperty).toHaveBeenCalledTimes(1);
    expect(globalThis.UrlFetchApp.fetch).toHaveBeenCalledTimes(2);
  });

  it("flushes automatically at 50 pending", () => {
    meteredFetchAll_(Array.from({ length: 49 }, () => ({ url: "https://a.example/" })));
    expect(store["urlfetch_count_2026-12-21"]).toBeUndefined();
    meteredFetch_("https://example.com/");
    expect(store["urlfetch_count_2026-12-21"]).toBe("50");
  });

  it("flushes after 10+ seconds only once 20 are pending", () => {
    meteredFetch_("https://example.com/");
    vi.setSystemTime(new Date("2026-12-22T05:00:10+09:00"));
    meteredFetch_("https://example.com/");
    // 10 seconds elapsed but only 2 pending: no Properties write.
    expect(store["urlfetch_count_2026-12-21"]).toBeUndefined();
    expect(setProperty).not.toHaveBeenCalled();
    recordUrlFetch_(17); // 19 pending, still below the threshold
    expect(store["urlfetch_count_2026-12-21"]).toBeUndefined();
    meteredFetch_("https://example.com/"); // 20 pending and 10+ seconds
    expect(store["urlfetch_count_2026-12-21"]).toBe("20");
  });

  it("discards fewer than 20 pending at exit, flushes 20 or more", () => {
    meteredFetch_("https://example.com/");
    flushUrlFetchCountAtExit_();
    expect(store["urlfetch_count_2026-12-21"]).toBeUndefined();
    expect(setProperty).not.toHaveBeenCalled();
    recordUrlFetch_(20);
    flushUrlFetchCountAtExit_();
    expect(store["urlfetch_count_2026-12-21"]).toBe("20");
  });

  it("flushes under the script lock and releases it", () => {
    const tryLock = vi.fn(() => true);
    const releaseLock = vi.fn();
    globalThis.LockService = { getScriptLock: () => ({ tryLock, releaseLock }) };
    recordUrlFetch_(2);
    flushUrlFetchCount_();
    expect(tryLock).toHaveBeenCalledWith(1000);
    expect(store["urlfetch_count_2026-12-21"]).toBe("2");
    expect(releaseLock).toHaveBeenCalledTimes(1);
  });

  it("discards pending without writing when the lock is contended", () => {
    globalThis.LockService = {
      getScriptLock: () => ({ tryLock: () => false, releaseLock: vi.fn() }),
    };
    recordUrlFetch_(3);
    flushUrlFetchCount_();
    expect(store["urlfetch_count_2026-12-21"]).toBeUndefined();
    expect(setProperty).not.toHaveBeenCalled();
    // Discarded, not deferred: a later unlocked flush writes nothing.
    delete globalThis.LockService;
    flushUrlFetchCount_();
    expect(store["urlfetch_count_2026-12-21"]).toBeUndefined();
  });

  it("flushes unlocked when LockService is unavailable or throws", () => {
    delete globalThis.LockService;
    recordUrlFetch_(1);
    flushUrlFetchCount_();
    expect(store["urlfetch_count_2026-12-21"]).toBe("1");
    globalThis.LockService = {
      getScriptLock: () => { throw new Error("no lock service"); },
    };
    recordUrlFetch_(1);
    expect(() => flushUrlFetchCount_()).not.toThrow();
    expect(store["urlfetch_count_2026-12-21"]).toBe("2");
  });

  it("prunes keys older than the last 14 days on flush", () => {
    store["urlfetch_count_2026-12-07"] = "5";
    store["urlfetch_count_2026-12-08"] = "6";
    recordUrlFetch_(1);
    flushUrlFetchCount_();
    expect(store["urlfetch_count_2026-12-07"]).toBeUndefined();
    expect(store["urlfetch_count_2026-12-08"]).toBe("6");
  });

  it("never blocks the real request when metering fails, and retries later", () => {
    globalThis.PropertiesService = {
      getScriptProperties: () => { throw new Error("props down"); },
    };
    expect(() => meteredFetch_("https://example.com/")).not.toThrow();
    expect(globalThis.UrlFetchApp.fetch).toHaveBeenCalledTimes(1);
    expect(() => flushUrlFetchCount_()).not.toThrow();
    globalThis.PropertiesService = {
      getScriptProperties: () => ({
        getProperty: (k) => (k in store ? store[k] : null),
        setProperty,
        getProperties: () => ({ ...store }),
        deleteProperty: (k) => { delete store[k]; },
      }),
    };
    flushUrlFetchCount_();
    expect(store["urlfetch_count_2026-12-21"]).toBe("1");
  });

  it("serves urlfetch_stats only behind URLFETCH_STATS_TOKEN, flushing first", () => {
    store["urlfetch_count_2026-12-20"] = "4";
    const ng = doGet({ parameter: { action: "urlfetch_stats" } });
    expect(JSON.parse(ng.content)).toEqual({ ok: false, error: "Unauthorized." });
    const wrong = doGet({ parameter: { action: "urlfetch_stats", token: "wrong" } });
    expect(JSON.parse(wrong.content).ok).toBe(false);
    // One pending fetch in this execution: the stats readout flushes
    // it regardless of the count (unlike the <20 exit discard).
    meteredFetch_("https://example.com/");
    const ok = doGet({ parameter: { action: "urlfetch_stats", token: "stats-token" } });
    expect(JSON.parse(ok.content)).toEqual({
      ok: true,
      counts: { "2026-12-20": 4, "2026-12-21": 1 },
    });
    expect(store["urlfetch_count_2026-12-21"]).toBe("1");
  });

  it("fails closed while URLFETCH_STATS_TOKEN is unset", () => {
    delete store.URLFETCH_STATS_TOKEN;
    const res = doGet({ parameter: { action: "urlfetch_stats", token: "anything" } });
    expect(JSON.parse(res.content).ok).toBe(false);
  });

  it("discards a single fetch at the doGet exit, flushes 20 pending", () => {
    meteredFetch_("https://example.com/");
    const res = doGet({ parameter: {} });
    expect(JSON.parse(res.content).ok).toBe(false); // endpoint stays disabled
    // Fewer than 20 pending at exit: discarded, no Properties write.
    expect(store["urlfetch_count_2026-12-21"]).toBeUndefined();
    expect(setProperty).not.toHaveBeenCalled();
    recordUrlFetch_(20);
    doGet({ parameter: {} });
    expect(store["urlfetch_count_2026-12-21"]).toBe("20");
  });
});
