import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@/lib/store", () => ({
  prepareAccountCopy: () => {},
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
  vi.stubGlobal("window", { addEventListener: vi.fn() });
  vi.stubGlobal("document", { addEventListener: vi.fn() });
  let refuse = true;
  const aliases: unknown[] = [];
  vi.stubGlobal("fetch", async (_: string, init?: RequestInit) => {
    if (init?.method !== "POST") return Response.json({ places: [], tags: [] });
    if (refuse) return Response.json({ error: "rate_limited" }, { status: 429 });
    aliases.push(JSON.parse(String(init.body)).alias);
    return Response.json({ ok: true, connected: true, recoveryConfirmed: true });
  });
  const { startSync, sync } = await import("./client");
  storage.set("wheredoigokeerthan.sync.owner", "a".repeat(64));
  storage.set("wheredoigokeerthan.sync.pendingAlias", "a".repeat(64));
  vi.stubGlobal("navigator", { onLine: false });
  startSync();
  vi.stubGlobal("navigator", { onLine: true });
  await sync();
  expect(aliases).toEqual([]);

  refuse = false;
  await sync();
  expect(aliases).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/)]);
  await sync();
  expect(aliases).toHaveLength(1);
});

it("waits for confirmed registration and can repeat after a lost reply", async () => {
  vi.resetModules();
  const key = "b".repeat(64);
  const confirmed: string[] = [];
  let reply = "lost";
  vi.stubGlobal("fetch", async (_: string, init?: RequestInit) => {
    if (init?.method !== "POST") return Response.json({ places: [] });
    const { alias } = JSON.parse(String(init.body));
    if (!alias) return Response.json({ ok: true });
    confirmed.push(alias);
    if (reply === "lost") throw new Error("network closed");
    return Response.json({ ok: true, connected: true, recoveryConfirmed: reply === "confirmed" });
  });
  const { connectAs, ownerToken, savedPhrase } = await import("./client");
  const signUp = { phone: "9999999999", recovery: "one two three", create: true };
  await expect(connectAs(key, signUp)).rejects.toThrow();
  expect(ownerToken()).toBeNull();
  expect(savedPhrase()).toBeNull();
  reply = "unconfirmed";
  await expect(connectAs(key, signUp)).rejects.toThrow();
  expect(ownerToken()).toBeNull();
  reply = "confirmed";
  await connectAs(key, signUp);
  expect(confirmed).toEqual(Array(3).fill(confirmed[0]));
  expect(savedPhrase()).toBe("one two three");
  expect(ownerToken()).toBe(key);
});

it("keeps sign-in pending when the server refuses to connect", async () => {
  vi.resetModules();
  vi.stubGlobal("fetch", async () => Response.json({}, { status: 503 }));
  const { connectAs, savedPhone, ownerToken } = await import("./client");
  await expect(connectAs("c".repeat(64), { phone: "9999999999" })).rejects.toThrow();
  expect(ownerToken()).toBeNull();
  expect(savedPhone()).toBeNull();
});
