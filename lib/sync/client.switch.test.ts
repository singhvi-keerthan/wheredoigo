import { afterEach, beforeEach, expect, it, vi } from "vitest";

const prepareAccountCopy = vi.hoisted(() => vi.fn());
vi.mock("@/lib/store", () => ({
  prepareAccountCopy,
  applyRemotePlaces: () => {},
  applyRemotePhoto: () => {},
  onLocalChange: () => () => {},
  onPersisted: () => () => {},
  setPhotoBlobUrl: () => {},
  snapshotForSync: () => [{ id: "p", photos: [], updatedAt: "2026-01-01T00:00:00Z" }],
}));
vi.mock("@/lib/photoStore", () => ({ idbGetAllPhotos: async () => new Map(), idbPutPhoto: async () => {} }));

const storage = new Map<string, string>();
const ask = vi.fn();
beforeEach(() => {
  storage.clear();
  ask.mockReset();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, v),
    removeItem: (k: string) => storage.delete(k),
  });
  vi.stubGlobal("window", { confirm: ask });
  vi.stubGlobal("navigator", { onLine: true });
  vi.stubGlobal("fetch", async () => Response.json({ places: [], tags: [], ok: true, connected: true }));
});
afterEach(() => vi.unstubAllGlobals());

it("asks before one account's places go into another, and only then", async () => {
  const { connectAs, disconnect, okToMerge } = await import("./client");
  const [a, b] = ["a".repeat(64), "b".repeat(64)];
  expect(okToMerge(a)).toBe(true); // places saved before any account
  await connectAs(a, { phone: "9999999999" });
  storage.set("wheredoigokeerthan.sync.cursor", "old");
  disconnect();
  expect(storage.has("wheredoigokeerthan.sync.cursor")).toBe(false);
  expect(okToMerge(a)).toBe(true); // the same person back again
  expect(ask).not.toHaveBeenCalled();
  ask.mockReturnValueOnce(false);
  expect(okToMerge(b)).toBe(false);
  expect(ask).toHaveBeenCalledTimes(1);
});

// Two tabs share storage. The one still on the old account must not leave its
// position behind for the new account to continue from.
it("never continues one account's pull from another's position", async () => {
  vi.resetModules();
  const urls: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (init?.method !== "POST") urls.push(url);
    return Response.json({ places: [], tags: [], ok: true, connected: true, cursor: "7" });
  });
  const { connectAs, sync } = await import("./client");
  const b = "b".repeat(64);
  await connectAs(b, { phone: "9999999999" });
  await sync();
  expect(urls.at(-1)).toBe("/api/sync?revision=7");
  storage.set("wheredoigokeerthan.sync.revision", `${"a".repeat(64)}:800`);
  await sync();
  expect(urls.at(-1)).toBe("/api/sync?revision=7");
});

it("a second tab keeps its own position when the first moves on", async () => {
  vi.resetModules();
  const urls: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (init?.method !== "POST") urls.push(url);
    return Response.json({ places: [], tags: [], ok: true, connected: true, cursor: "7" });
  });
  const { connectAs, sync } = await import("./client");
  const b = "b".repeat(64);
  await connectAs(b, { phone: "9999999999" });
  await sync();
  storage.set("wheredoigokeerthan.sync.revision", `${b}:12`); // the other tab read further
  await sync();
  expect(urls.at(-1)).toBe("/api/sync?revision=7");
});

it("does not carry one account's deletions into another", async () => {
  vi.resetModules();
  prepareAccountCopy.mockReset();
  const { connectAs, disconnect } = await import("./client");
  await connectAs("a".repeat(64), { phone: "9999999999" });
  disconnect();
  await connectAs("a".repeat(64), { phone: "9999999999" });
  expect(prepareAccountCopy).toHaveBeenLastCalledWith(false, false);
  disconnect();
  ask.mockReturnValueOnce(true);
  await connectAs("b".repeat(64), { phone: "8888888888" });
  expect(prepareAccountCopy).toHaveBeenLastCalledWith(true, true);
});
