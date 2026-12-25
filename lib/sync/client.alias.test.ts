import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@/lib/store", () => ({
  applyRemotePlaces: () => {},
  applyRemotePhoto: () => {},
  onLocalChange: () => () => {},
  onPersisted: () => () => {},
  setPhotoBlobUrl: () => {},
  snapshotForSync: () => [],
}));
vi.mock("@/lib/photoStore", () => ({ idbGetAllPhotos: async () => new Map(), idbPutPhoto: async () => {} }));

const storage = new Map<string, string>();
beforeEach(() => {
  storage.clear();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, v),
    removeItem: (k: string) => storage.delete(k),
  });
  vi.stubGlobal("navigator", { onLine: true });
});
afterEach(() => vi.unstubAllGlobals());

// The phrase shown at sign-up is the only way back in. If the server refuses
// that first call, a later sync has to deliver it, then stop repeating it.
it("keeps offering a recovery phrase until the server has accepted it", async () => {
  let refuse = true;
  const aliases: unknown[] = [];
  vi.stubGlobal("fetch", async (_: string, init?: RequestInit) => {
    if (init?.method !== "POST") return Response.json({ places: [], tags: [] });
    if (refuse) return Response.json({ error: "rate_limited" }, { status: 429 });
    aliases.push(JSON.parse(String(init.body)).alias);
    return Response.json({ ok: true });
  });
  const { connectAs, sync } = await import("./client");
  await connectAs("a".repeat(64), { phone: "9999999999", recovery: "one two three" });
  expect(aliases).toEqual([]);

  refuse = false;
  await sync();
  expect(aliases).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/)]);
  await sync();
  expect(aliases).toHaveLength(1);
});
