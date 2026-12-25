import { afterEach, expect, it, vi } from "vitest";

// The owner's device has to say so, or its calls land in the public pool.
let key: string | null = null;
vi.mock("./sync/client", () => ({ ownerHeaders: () => (key ? { Authorization: `Bearer ${key}` } : {}) }));
vi.mock("./store", () => ({ addPhoto: vi.fn(), updatePlace: vi.fn(), getPlace: vi.fn() }));
vi.mock("./bias", () => ({ searchBias: () => undefined }));
const places = await import("./places");
afterEach(() => vi.unstubAllGlobals());

it.each<[string, () => Promise<unknown>]>([
  ["search", () => places.searchPlaces("cafe")],
  ["nearby", () => places.nearbyPlaces(12.9, 77.6)],
  ["details", () => places.getPlaceDetails("abc")],
  ["photo", () => places.attachGooglePhoto("p", "places/a/photos/b")],
])("%s carries the library key when there is one", async (_, call) => {
  const sent: Headers[] = [];
  vi.stubGlobal("fetch", async (_u: string, init?: RequestInit) => (sent.push(new Headers(init?.headers)), Response.json({})));
  key = null;
  await call();
  key = "a".repeat(64);
  await call();
  expect(sent.map((h) => h.get("authorization"))).toEqual([null, `Bearer ${key}`]);
});

it("leaves a place due for another look when the cover was refused by the limit", async () => {
  const store = await import("./store");
  vi.mocked(store.getPlace).mockReturnValue({ photos: [] } as never);
  let photoStatus = 429;
  vi.stubGlobal("fetch", async (u: string) =>
    u.includes("/details") ? Response.json({ result: { photoName: "places/a/photos/b" } }) : Response.json({}, { status: photoStatus })
  );
  const stamped = () => vi.mocked(store.updatePlace).mock.calls.some(([, patch]) => "enrichedAt" in patch);
  await places.enrichPlaceFromGoogle("p", "abc");
  expect(stamped()).toBe(false);
  photoStatus = 200;
  await places.enrichPlaceFromGoogle("p", "abc");
  expect(stamped()).toBe(true);
});
