import { beforeEach, describe, expect, it, vi } from "vitest";
import { fake, resetFake } from "./fakeNeon.testutil";

// Who may store things, and how many new libraries one address may open.
vi.mock("@neondatabase/serverless", () => import("./fakeNeon.testutil"));
const put = vi.fn(async () => ({ url: "https://x.blob.vercel-storage.com/y" }));
vi.mock("@vercel/blob", () => ({ put: () => put(), del: async () => {} }));
const known = new Set<string>();
const registerOwner = vi.fn(async (o: string) => void known.add(o));
vi.mock("@/lib/sync/db", () => ({
  syncConfigured: true,
  ensureSchema: async () => {},
  openLibrary: async (o: string) => {
    if (fake.down) throw new Error("database unavailable");
    return { id: o, bearer: o, exists: known.has(o), deleted: false };
  },
  registerOwner: (o: { id: string }) => registerOwner(o.id),
  registerAlias: async () => {},
  resolveAlias: async () => null,
  pullPlaces: async () => [],
  pullTags: async () => [],
  photoRetired: async () => false,
  accountForUploadedPhoto: async () => true,
  pushPlaces: async () => {},
  pushTags: async () => {},
  existingIds: async () => new Set(),
  countLive: async () => 0,
  latestUpdate: async () => null,
}));
vi.stubEnv("SYNC_DATABASE_URL", "postgres://test");
vi.stubEnv("BLOB_READ_WRITE_TOKEN", "t");
const photo = await import("@/app/api/photo/route");
const sync = await import("@/app/api/sync/route");
const { rateLimit } = await import("./ratelimit");
const { reserveGuess } = await import("./keyGuess");

const key = (n: number) => n.toString(16).padStart(64, "0");
const req = (owner: string, body?: unknown) =>
  new Request("https://app.test/x", {
    method: body ? "POST" : "GET",
    headers: { "x-forwarded-for": "1.1.1.1", authorization: `Bearer ${owner}` },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
const image = { id: "p1", dataUrl: "data:image/png;base64,AAAA" };

beforeEach(() => {
  resetFake();
  known.clear();
  put.mockClear();
  registerOwner.mockClear();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("photo upload", () => {
  it("stores for a library that exists", async () => {
    known.add(key(1));
    expect((await photo.POST(req(key(1), image))).status).toBe(200);
    expect(put).toHaveBeenCalledOnce();
  });

  it("stores nothing for a key that opens no library, and counts it as a guess", async () => {
    expect((await photo.POST(req(key(2), image))).status).toBe(403);
    expect(put).not.toHaveBeenCalled();
    expect(fake.counts.get("sync:miss:1.1.1.1")).toBe(1);
  });

  it("stores nothing when it cannot check", async () => {
    known.add(key(1));
    fake.down = true;
    expect((await photo.POST(req(key(1), image))).status).toBe(503);
    expect(put).not.toHaveBeenCalled();
  });
});

describe("new libraries", () => {
  it("caps how many one address opens in a day, and never blocks an existing one", async () => {
    for (let i = 1; i <= 10; i++) expect((await sync.POST(req(key(i), {}))).status).toBe(200);
    expect((await sync.POST(req(key(11), {}))).status).toBe(429);
    expect(registerOwner).toHaveBeenCalledTimes(10);
    expect((await sync.POST(req(key(1), {}))).status).toBe(200);
  });
});

describe("the limiter with no database", () => {
  it("refuses requests when the counter is unavailable", async () => {
    fake.down = true;
    expect((await reserveGuess(req(key(9)), key(9))).ok).toBe(false);
    expect((await rateLimit("b", 5, 60)).ok).toBe(false);
  });
});
