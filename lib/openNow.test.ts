import { afterEach, expect, it, vi } from "vitest";
import { checkOpenNow, OPEN_NOW_TTL_MS, openPlaceIds } from "./openNow";
import { narrowToAsk } from "./decide";
import type { Place } from "./types";

vi.mock("./sync/client", () => ({ ownerHeaders: () => ({}) }));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("checks just the ten best matches Google knows and shows only current confirmations", async () => {
  vi.useFakeTimers();
  const places: Place[] = Array.from({ length: 14 }, (_, i) => ({
    id: `p${i}`, googlePlaceId: i === 3 ? null : `g${i}`, name: `Cafe ${i}`,
    lat: 12.9, lng: 77.6, address: "", notes: "", createdAt: "2026-01-01T00:00:00Z",
    status: "visited", myRating: 5 - i * 0.1, myBudgetPerPerson: i === 0 ? 1000 : 200,
    source: "search", favorite: false, neverAgain: false, photos: [], tags: [], visits: [],
  }));
  const fetcher = vi.fn(async (input: string) => {
    const id = new URL(input, "https://app.test").searchParams.get("placeId");
    const openNow = id !== "g2";
    return Response.json({ openNow });
  });
  vi.stubGlobal("fetch", fetcher);

  const ranked = narrowToAsk(places, { maxBudget: 300 }, 1).places;
  expect(fetcher).not.toHaveBeenCalled();
  const checked = await checkOpenNow(ranked);
  const ids = fetcher.mock.calls.map(([url]) => new URL(url, "https://app.test").searchParams.get("placeId"));
  expect(ids).toEqual(ranked.flatMap((place) => place.googlePlaceId ?? []).slice(0, 10));
  const confirmed = openPlaceIds(checked, places, Date.now());
  expect([...confirmed]).toEqual(places.filter((place) =>
    place.googlePlaceId && ids.includes(place.googlePlaceId) && place.id !== "p2"
  ).map((place) => place.id));
  expect(openPlaceIds(checked, [{ id: "p1", googlePlaceId: "changed" }], Date.now()).size).toBe(0);

  await checkOpenNow(ranked);
  expect(fetcher).toHaveBeenCalledTimes(ids.length);
  await vi.advanceTimersByTimeAsync(OPEN_NOW_TTL_MS);
  expect(openPlaceIds(checked, places, Date.now()).size).toBe(0);
  await checkOpenNow(ranked);
  expect(fetcher).toHaveBeenCalledTimes(ids.length * 2);
});

it("does not treat a failed check as closed", async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ error: "places_error" })).mockResolvedValueOnce(Response.json({ openNow: true }));
  vi.stubGlobal("fetch", fetcher);
  const place = [{ id: "x", googlePlaceId: "failed-then-open" }];
  expect((await checkOpenNow(place))[0].hours).toBeNull();
  expect((await checkOpenNow(place))[0].hours?.open).toBe(true);
});

it("leaves unknown hours out of the cache and caches a confirmed closure", async () => {
  vi.useFakeTimers();
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json({ openNow: null }))
    .mockResolvedValueOnce(Response.json({ openNow: false }));
  vi.stubGlobal("fetch", fetcher);
  const place = [{ id: "x", googlePlaceId: "unknown-then-closed" }];
  expect((await checkOpenNow(place))[0].hours).toBeNull();
  expect((await checkOpenNow(place))[0].hours?.open).toBe(false);
  expect((await checkOpenNow(place))[0].hours?.open).toBe(false);
  expect(fetcher).toHaveBeenCalledTimes(2);
});
