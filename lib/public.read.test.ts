import { expect, it, vi } from "vitest";
import { pg } from "./pgNeon.testutil";

vi.mock("@neondatabase/serverless", () => import("./pgNeon.testutil"));
const owner = "a".repeat(64);
vi.stubEnv("SYNC_DATABASE_URL", "postgres://test");
vi.stubEnv("PUBLIC_OWNER_HASH", owner);
vi.stubEnv("ACCOUNT_KEY_SECRET", "");
vi.stubEnv("ACCOUNT_KEY_UPGRADE", "");

it("reads only the requested place for a shared photo and just card fields for the map", async () => {
  const { ensureSchema } = await import("./sync/db");
  const { getPublicLibrary, toPublic } = await import("./public");
  const { GET } = await import("@/app/api/go/photo/[place]/[photo]/route");
  await ensureSchema();
  const { rows: [{ data }] } = await pg.query<{ data: Parameters<typeof toPublic>[0] }>(
    `insert into places (owner, id, data, updated_at) values
      ($1, 'p1', $2, '2026-01-02'), ($1, 'p2', $3, '2026-01-01')
      returning data`,
    [owner, JSON.stringify({
      id: "p1", name: "Cafe", notes: "private", favorite: true, lat: 1, lng: 2,
      googleRating: 4.9, googleReviewCount: 47, hoursText: ["legacy hours"], summary: "legacy summary",
      googlePriceLevel: 4, myRating: 4.2,
      tags: [{ namespace: "vibe", value: "quiet" }], visits: [{ notes: "private visit" }],
      photos: [
        { id: "photo", dataUrl: "data:image/png;base64,YQ==", source: "mine", scope: "place" },
        { id: "visit", dataUrl: "data:image/png;base64,Yg==", source: "mine", scope: "visit" },
        { id: "published", dataUrl: "data:image/png;base64,Yw==", source: "mine", scope: "visit", publicOnMap: true },
        { id: "pending", dataUrl: "", source: "mine" },
        { id: "ref", dataUrl: "data:image/png;base64,ZA==", source: "google", scope: "place" },
      ],
    }), JSON.stringify({ id: "p2", name: "Other", photos: [] })]
  );
  const queries = vi.spyOn(pg, "query");
  try {
    const photo = await GET(new Request("https://app.test"), { params: Promise.resolve({ place: "p1", photo: "photo" }) });
    expect(photo.status).toBe(200);
    expect(await photo.text()).toBe("a");
    const photoReads = await Promise.all(queries.mock.results.map((r) => r.value));
    expect.soft(photoReads.flatMap((result) => result.rows.filter((row: object) => "data" in row))).toHaveLength(1);
    queries.mockClear();

    const library = await getPublicLibrary();
    expect.soft(library.places[0].photos.map((ph) => ph.id)).toEqual(["photo", "published"]);
    expect.soft(photo.headers.get("Cache-Control")).toBe("no-store");
    expect(library.places[0]).toEqual(toPublic(data));
    expect(library.places.map((p) => p.id)).toEqual(["p1", "p2"]);
    expect(library.updatedAt).toBe("2026-01-02T00:00:00.000Z");
    const projectedReads = await Promise.all(queries.mock.results.map((r) => r.value));
    const projected = JSON.stringify(projectedReads);
    expect(projected).not.toContain("private visit");
    expect(projected).not.toContain("YQ==");
    expect(projected).not.toContain("legacy hours");
    expect(library.places[0].myRating).toBe(4.2);
    expect(library.places[0]).not.toHaveProperty("googleRating");

    const published = { params: Promise.resolve({ place: "p1", photo: "published" }) };
    expect((await GET(new Request("https://app.test"), published)).status).toBe(200);
    await pg.query(
      "update places set data = jsonb_set(data, '{photos,2,publicOnMap}', 'false') where id = 'p1'"
    );
    expect((await getPublicLibrary()).places[0].photos.map((ph) => ph.id)).toEqual(["photo"]);
    const hidden = await GET(new Request("https://app.test"), published);
    expect(hidden.status).toBe(404);
    expect(hidden.headers.get("Cache-Control")).toBe("no-store");
  } finally {
    queries.mockRestore();
  }
});

it("takes a newer hide from a device whose copy of the place is out of date", async () => {
  const { ensureSchema, pushPlaces, pullPlaces } = await import("./sync/db");
  const { getPublicLibrary } = await import("./public");
  await ensureSchema();
  const library = { id: owner, bearer: owner, exists: true, deleted: false };
  const row = (notes: string, updated_at: string, publicOnMap: boolean, publicOnMapAt: string) => ({
    id: "hide", updated_at, deleted_at: null,
    data: { id: "hide", name: "Bar", lat: 1, lng: 2, notes, source: "swiggy", googleRating: 4.3, enrichedAt: null,
      photos: [{ id: "v", dataUrl: "data:image/png;base64,YQ==", source: "mine", scope: "visit", publicOnMap, publicOnMapAt }] },
  });
  const shown = async () => (await getPublicLibrary()).places.find((p) => p.id === "hide")!;
  await pushPlaces(library, [row("first", "2026-02-01T10:00:00.000Z", true, "2026-02-01T10:00:00.000Z")]);
  expect((await shown()).photos).toHaveLength(1);
  expect((await shown()).swiggyRating).toBe(4.3);
  // The other device's edit lands first, still showing the photo.
  await pushPlaces(library, [row("newest", "2026-02-01T12:00:00.000Z", true, "2026-02-01T10:00:00.000Z")]);
  await pushPlaces(library, [row("older", "2026-02-01T11:00:00.000Z", false, "2026-02-01T11:00:00.000Z")]);
  expect((await shown()).photos).toHaveLength(0);
  const saved = (await pullPlaces(library, null)).find((r) => r.id === "hide")!;
  expect(saved.data).toMatchObject({ notes: "newest" });
  expect(Date.parse(saved.updated_at)).toBeGreaterThan(Date.parse("2026-02-01T12:00:00.000Z"));
});

it("strips legacy Google content on an ordinary sync save", async () => {
  const { ensureSchema, pushPlaces } = await import("./sync/db");
  await ensureSchema();
  const library = { id: owner, bearer: owner, exists: true, deleted: false };
  const data = {
    name: "Cafe", myRating: 4, myBudgetPerPerson: 700, notes: "Own note", googlePlaceId: "abc",
    googleRating: 4.7, googleReviewCount: 30, googlePriceLevel: 2, summary: "Reference",
    openingPeriods: [], hoursText: ["Reference hours"],
    photos: [
      { id: "mine", dataUrl: "own", scope: "place", source: "mine" },
      { id: "ref", dataUrl: "reference", scope: "place", source: "google" },
    ],
  };
  await pushPlaces(library, [{ id: "sync-edit", data, updated_at: "2026-02-01T00:00:00Z", deleted_at: null }]);
  const { rows: [saved] } = await pg.query<{ data: object }>("select data from places where id = 'sync-edit'");
  expect(saved.data).toEqual({
    name: "Cafe", myRating: 4, myBudgetPerPerson: 700, notes: "Own note", googlePlaceId: "abc",
    photos: [{ id: "mine", dataUrl: "own", scope: "place", source: "mine" }],
  });
});
