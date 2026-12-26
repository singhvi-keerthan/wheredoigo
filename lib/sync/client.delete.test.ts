import { afterEach, beforeEach, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({
  photo: { id: "ph", source: "mine", dataUrl: "", blobUrl: "https://blob.test/ph" },
  forget: vi.fn(),
}));
vi.mock("@/lib/store", () => ({
  applyRemotePlaces: () => {},
  applyRemotePhoto: () => {},
  prepareAccountCopy: store.forget,
  onLocalChange: () => () => {},
  onPersisted: () => () => {},
  setPhotoBlobUrl: () => {},
  snapshotForSync: () => [{ id: "p", photos: [store.photo], updatedAt: "2026-01-01T00:00:00Z" }],
}));
vi.mock("@/lib/photoStore", () => ({ idbGetAllPhotos: async () => new Map(), idbPutPhoto: async () => {} }));

const OWNER = "wheredoigokeerthan.sync.owner";
const storage = new Map<string, string>();
const calls: { method: string; url: string; body?: { create?: boolean } }[] = [];
let status: (method: string, url: string) => number;
beforeEach(() => {
  vi.resetModules();
  storage.clear();
  calls.length = 0;
  store.forget.mockClear();
  status = (_, url) => (url.startsWith("/api/photo") ? 404 : 200);
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, v),
    removeItem: (k: string) => storage.delete(k),
  });
  vi.stubGlobal("window", { confirm: () => true, location: { reload: vi.fn() } });
  vi.stubGlobal("navigator", { onLine: true });
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    calls.push({ method, url, body: init.body ? JSON.parse(String(init.body)) : undefined });
    return Response.json({ places: [], tags: [], ok: true, connected: true }, { status: status(method, url) });
  });
});
afterEach(() => vi.unstubAllGlobals());
const key = "a".repeat(64);
const deletions = () => calls.filter((c) => c.method === "DELETE").length;

it("deletes nothing while a photo exists only on the server, unless told to", async () => {
  const { connectAs, deleteAccount } = await import("./client");
  await connectAs(key, { phone: "9999999999" });
  expect(await deleteAccount()).toEqual({ deleted: false, missing: 1 });
  expect(deletions()).toBe(0);
  expect(storage.get(OWNER)).toBe(key);
  expect(await deleteAccount(true)).toEqual({ deleted: true, missing: 0 });
  expect(deletions()).toBe(1);
  expect(storage.has(OWNER)).toBe(false);
  // Signing up again: photos sent to the deleted account have to go up afresh.
  expect(store.forget).toHaveBeenLastCalledWith(false, false);
  await connectAs(key, { phone: "9999999999", create: true });
  expect(store.forget).toHaveBeenLastCalledWith(false, true);
});

it("sends photos up again when places move to another account, and only then", async () => {
  const { connectAs, disconnect } = await import("./client");
  await connectAs(key, { phone: "9999999999" });
  disconnect();
  await connectAs(key, { phone: "9999999999" });
  expect(store.forget).toHaveBeenLastCalledWith(false, false);
  disconnect();
  await connectAs("b".repeat(64), { phone: "8888888888" });
  expect(store.forget).toHaveBeenLastCalledWith(true, true);
});

it("stays signed in when the server could not delete", async () => {
  const { connectAs, deleteAccount } = await import("./client");
  await connectAs(key, { phone: "9999999999" });
  status = (method) => (method === "DELETE" ? 500 : 200);
  await expect(deleteAccount(true)).rejects.toThrow();
  expect(storage.get(OWNER)).toBe(key);
});

it("stops syncing when the account was deleted on another device", async () => {
  const { connectAs, sync } = await import("./client");
  await connectAs(key, { phone: "9999999999" });
  status = () => 410;
  await sync();
  expect(storage.has(OWNER)).toBe(false);
  const before = calls.length;
  await sync();
  expect(calls.length).toBe(before);
});

it("asks to open a deleted login again only when someone signs up, and until it is taken", async () => {
  const { connectAs, sync } = await import("./client");
  const creates = () => calls.filter((c) => c.body?.create).length;
  await connectAs(key, { phone: "9999999999" });
  expect(creates()).toBe(0);
  status = (method) => (method === "POST" ? 500 : 200);
  await expect(connectAs(key, { phone: "9999999999", create: true })).rejects.toThrow();
  status = () => 200;
  const refused = creates();
  await connectAs(key, { phone: "9999999999", create: true });
  expect(creates()).toBe(refused + 1);
  calls.length = 0;
  await sync();
  expect(creates()).toBe(0);
});
