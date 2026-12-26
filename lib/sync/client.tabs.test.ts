import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Place } from "../types";

const data = new Map<string, string>();
const storage = {
  getItem: (k: string) => data.get(k) ?? null,
  setItem: (k: string, v: string) => { data.set(k, v); },
  removeItem: (k: string) => { data.delete(k); },
};
const prefix = "wheredoigokeerthan.";
const a = "a".repeat(64);
const b = "b".repeat(64);
const fixture = (id: string): Place => ({
  id, name: id, googlePlaceId: null, address: "", lat: 12, lng: 77, status: "watchlist",
  favorite: false, neverAgain: false, myRating: null, googleRating: null, myBudgetPerPerson: null,
  googlePriceLevel: null, notes: "", tags: [], visits: [], photos: [], source: "search",
  enrichedAt: null, createdAt: "2026-01-01T00:00:00.000Z",
});

const network = { onLine: false };
beforeEach(() => {
  vi.useFakeTimers();
  data.clear();
  data.set(prefix + "sync.owner", a);
  data.set(prefix + "places.v1", JSON.stringify([fixture("first"), fixture("second")]));
  data.set(prefix + "sync.photoHandles.v2", "1");
  vi.stubGlobal("navigator", network);
  network.onLine = false;
  vi.stubGlobal("localStorage", storage);
  vi.stubGlobal("window", { localStorage: storage, addEventListener: vi.fn(), confirm: () => false });
  vi.stubGlobal("document", { addEventListener: vi.fn() });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function openTab() {
  vi.resetModules();
  const store = await import("../store");
  const sync = await import("./client");
  store.snapshotForSync();
  sync.startSync();
  return { store, ...sync };
}

it("keeps the current account's device state isolated after a switch", async () => {
  const first = await openTab();
  data.set(prefix + "sync.owner", b);
  data.set(prefix + "sync.dirty", '["current"]');
  const before = new Map(data);
  first.store.updatePlace("first", { notes: "old tab" });
  first.store.removePlace("second");
  first.store.addCustomTag("vibe", "old");
  await vi.runAllTimersAsync();
  expect(data).toEqual(before);
  expect(first.ownerToken()).toBeNull();
  expect(first.okToMerge(b)).toBe(false);
});

it.each([false, true])("persists both tabs' edits, queued places and custom tags (Web Locks: %s)", async (useLocks) => {
  let writes: Promise<unknown> = Promise.resolve();
  if (useLocks) {
    Object.defineProperty(window, "navigator", {
      value: { locks: {
        request: (_name: string, _options: object, apply: () => unknown) => {
          const result = writes.then(apply);
          writes = result;
          return result;
        },
      } },
    });
  }
  const first = await openTab();
  const second = await openTab();
  first.store.updatePlace("first", { notes: "from first" });
  second.store.updatePlace("second", { notes: "from second" });
  first.store.addCustomTag("vibe", "relaxed");
  second.store.addCustomTag("vibe", "bright");
  first.store.addCustomTag("vibe", "quiet");
  await writes;
  const reloaded = await openTab();
  expect.soft(reloaded.store.getPlace("first")?.notes).toBe("from first");
  expect.soft(reloaded.store.getPlace("second")?.notes).toBe("from second");
  expect.soft(JSON.parse(data.get(prefix + "sync.dirty")!).sort()).toEqual(["first", "second"]);
  expect(reloaded.store.exportData().tags.vibe.sort()).toEqual(["bright", "quiet", "relaxed"]);
});

it("keeps the latest rows and pull position on reload", async () => {
  const fast = await openTab();
  const slow = await openTab();
  const rows = (p: Place, year: string) => [{ id: p.id, data: p, updated_at: `${year}-01-01T00:00:00.000Z`, deleted_at: null }];
  vi.stubGlobal("fetch", async () => Response.json({
    places: [...rows({ ...fixture("first"), notes: "newer" }, "2027"), ...rows(fixture("third"), "2027")],
    cursor: "12",
  }));
  network.onLine = true;
  await fast.sync();
  vi.stubGlobal("fetch", async () => Response.json({ places: rows(fixture("first"), "2026"), cursor: "7" }));
  await slow.sync();
  slow.store.updatePlace("second", { notes: "edited" });
  network.onLine = false;
  const reloaded = await openTab();
  expect.soft(reloaded.store.getPlace("first")?.notes).toBe("newer");
  expect.soft(reloaded.store.getPlace("third")?.id).toBe("third");
  expect(data.get(prefix + "sync.revision")).toBe(a + ":12");
});

it("asks before copying places saved while sign-in was being confirmed", async () => {
  data.set(prefix + "places.v1", "[]");
  const opening = await openTab();
  const saving = await openTab();
  let confirm!: (value: Response) => void;
  vi.stubGlobal("fetch", () => new Promise<Response>((resolve) => { confirm = resolve; }));
  const connecting = opening.connectAs(b, { phone: "9999999999" });
  saving.store.addPlace(fixture("saved"));
  confirm(Response.json({ connected: true }));
  await expect(connecting).rejects.toThrow();
  expect(data.get(prefix + "sync.owner")).toBe(a);
});

it("keeps the current library attached if the device cannot save sign-out", async () => {
  const first = await openTab();
  const write = vi.spyOn(storage, "setItem").mockImplementation((key, value) => {
    if (key === prefix + "sync.lastOwner") throw new DOMException("full", "QuotaExceededError");
    data.set(key, value);
  });
  try {
    await first.disconnect();
    expect(data.get(prefix + "sync.owner")).toBe(a);
    expect(first.okToMerge(b)).toBe(false);
  } finally {
    write.mockRestore();
  }
});

it("sends an explicit removal after an offline reload and retries a failed request", async () => {
  const place = fixture("first");
  place.photos.push({
    id: "visit-photo", source: "mine", scope: "visit", visitId: "visit", createdAt: place.createdAt,
    dataUrl: "", blobUrl: "https://test.private.blob.vercel-storage.com/" + a + "/visit-photo",
  });
  data.set(prefix + "places.v1", JSON.stringify([place]));
  const first = await openTab();
  await first.store.removePhoto("first", "visit-photo");
  const reloaded = await openTab();
  expect(reloaded.store.getPlace("first")?.photos).toEqual([]);

  const removals = vi.fn();
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url === "/api/photo" && init?.method === "DELETE") {
      const body = JSON.parse(String(init.body));
      removals(body, new Headers(init.headers).get("Authorization"));
      return Response.json({ accepted: body.removals }, { status: removals.mock.calls.length === 1 ? 503 : 200 });
    }
    return Response.json({ places: [], cursor: "1" });
  });
  network.onLine = true;
  await reloaded.sync();
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(60_000);
  await reloaded.sync();
  await vi.advanceTimersByTimeAsync(0);
  expect(removals.mock.calls).toEqual(Array(2).fill([
    { removals: [{ placeId: "first", photoId: "visit-photo" }] }, "Bearer " + a,
  ]));
});

it("keeps offline removals with the library where they were made", async () => {
  const place = fixture("first");
  place.photos.push({
    id: "own-photo", source: "mine", scope: "place", visitId: null, createdAt: place.createdAt, dataUrl: "",
  });
  data.set(prefix + "places.v1", JSON.stringify([place]));
  const first = await openTab();
  await first.store.removePhoto("first", "own-photo");

  data.set(prefix + "sync.owner", b);
  data.set(prefix + "places.v1", JSON.stringify([place]));
  const other = await openTab();
  const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(
    async () => Response.json({ places: [], cursor: "1" }),
  );
  vi.stubGlobal("fetch", fetchMock);
  network.onLine = true;
  await other.sync();

  expect(fetchMock.mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(false);
  expect(other.store.getPlace("first")?.photos.map((p) => p.id)).toEqual(["own-photo"]);
});

it("applies server removals even when the device has a newer place edit", async () => {
  const place = fixture("first");
  place.updatedAt = "2027-01-01T00:00:00.000Z";
  place.notes = "Newer edit";
  place.photos.push({
    id: "removed", source: "mine", scope: "place", visitId: null, createdAt: place.createdAt, dataUrl: "",
  });
  data.set(prefix + "places.v1", JSON.stringify([place]));
  const tab = await openTab();
  vi.stubGlobal("fetch", async () => Response.json({
    places: [],
    cursor: "3",
    photos: { removed: [{ placeId: "first", photoId: "removed" }], retired: ["removed"], cleanup: false },
  }));
  network.onLine = true;
  await tab.sync();
  expect(tab.store.getPlace("first")).toMatchObject({ photos: [], notes: "Newer edit" });
  network.onLine = false;
  const reloaded = await openTab();
  expect(reloaded.store.getPlace("first")?.photos).toEqual([]);
});

it("adds back what the account has beyond a restored backup, even past an answer already on its way", async () => {
  const tab = await openTab();
  const backup = JSON.stringify(tab.store.exportData());
  const account = [{ id: "later", data: fixture("later"), updated_at: "2026-06-01T00:00:00.000Z", deleted_at: null }];
  let hold = false, release = () => {};
  vi.stubGlobal("fetch", async (url: string) => {
    const caughtUp = url.includes("revision=");
    if (hold && caughtUp) {
      hold = false;
      await new Promise<void>((r) => { release = r; });
    }
    return Response.json({ places: caughtUp ? [] : account, cursor: "12" });
  });
  network.onLine = true;
  await tab.sync();
  expect(tab.store.getPlace("later")?.id).toBe("later");

  hold = true;
  const underway = tab.sync();
  await vi.advanceTimersByTimeAsync(0);
  await tab.restoreBackup(backup);
  expect(tab.store.getPlace("later")).toBeFalsy();
  release();
  await underway;
  await vi.runAllTimersAsync();
  expect(tab.store.getPlace("later")?.id).toBe("later");
  expect(data.get(prefix + "sync.revision")).toBe(a + ":12");
});
