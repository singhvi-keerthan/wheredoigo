import { afterEach, expect, it, vi } from "vitest";

let key: string | null = null;
vi.mock("./sync/client", () => ({ ownerHeaders: () => (key ? { Authorization: `Bearer ${key}` } : {}) }));
vi.mock("./bias", () => ({ searchBias: () => undefined }));
const places = await import("./places");

afterEach(() => {
  key = null;
  vi.unstubAllGlobals();
});

it.each<[string, () => Promise<unknown>]>([
  ["search", () => places.searchPlaces("cafe")],
  ["nearby", () => places.nearbyPlaces(12.9, 77.6)],
  ["details", () => places.loadGoogleDetails("abc")],
])("%s carries the library key when there is one", async (_, call) => {
  const sent: Headers[] = [];
  vi.stubGlobal("fetch", async (_u: string, init?: RequestInit) => (sent.push(new Headers(init?.headers)), Response.json({})));
  await call();
  key = "a".repeat(64);
  await call();
  expect(sent.map((h) => h.get("authorization"))).toEqual([null, `Bearer ${key}`]);
});

it("coalesces opens, retries a limited photo, and keeps the result in memory", async () => {
  const dataUrl = "data:image/png;base64,YQ==";
  key = "a".repeat(64);
  let limited = true;
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    expect(init?.cache).toBe("no-store");
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${key}`);
    if (url.includes("/details")) {
      return Response.json({ result: { googleRating: 4, photoName: "places/reopen/photos/first" } });
    }
    return limited ? Response.json({}, { status: 429 }) : Response.json({ dataUrl });
  });
  vi.stubGlobal("fetch", fetcher);
  const loaded = places.loadGooglePlace("reopen");
  expect(places.loadGooglePlace("reopen")).toBe(loaded);
  expect(await loaded).toMatchObject({ details: { googleRating: 4 }, photo: null, limited: true });
  limited = false;
  expect(await places.loadGooglePlace("reopen")).toMatchObject({ photo: dataUrl, limited: false });
  expect(await places.loadGooglePlace("reopen")).toMatchObject({ photo: dataUrl });
  expect(fetcher.mock.calls.map(([url]) => url.split("?")[0])).toEqual([
    "/api/places/details", "/api/places/photo", "/api/places/photo",
  ]);
});

it("keeps the place usable when details are limited", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({}, { status: 429 })));
  expect(await places.loadGooglePlace("limited")).toEqual({ details: null, photo: null, limited: true });
});
