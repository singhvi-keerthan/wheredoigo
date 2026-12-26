import { beforeEach, describe, expect, it, vi } from "vitest";

// The localStorage snapshot's two failure modes that a phone with a ~5MB quota
// actually hits: an older write landing over a newer one, and photo bytes that
// reach localStorage without passing through the photo store first.

const idb = vi.hoisted(() => {
  const pending: { id: string; resolve: () => void; reject: (e: Error) => void }[] = [];
  return {
    pending,
    remove: vi.fn<(id: string) => Promise<void>>().mockResolvedValue(undefined),
    getAll: vi.fn(async () => new Map<string, string>()),
    available: true,
    put: vi.fn(
      (id: string) =>
        new Promise<void>((resolve, reject) => {
          pending.push({ id, resolve, reject });
        })
    ),
  };
});

vi.mock("./photoStore", () => ({
  idbAvailable: () => idb.available,
  idbGetAllPhotos: idb.getAll,
  idbPutPhoto: idb.put,
  idbDeletePhoto: idb.remove,
}));

const KEY = "wheredoigokeerthan.places.v1";
const storage = new Map<string, string>();
const flush = () => new Promise((r) => setTimeout(r, 0));
const saved = () => JSON.parse(storage.get(KEY) ?? "[]") as { id: string; photos: { id: string; dataUrl: string }[] }[];

async function freshStore() {
  vi.resetModules();
  idb.pending.length = 0;
  idb.put.mockClear();
  return await import("./store");
}

beforeEach(() => {
  storage.clear();
  idb.available = true;
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => void storage.set(k, v),
      removeItem: (k: string) => void storage.delete(k),
    },
  });
});

const base = {
  googlePlaceId: null,
  name: "Toit",
  address: "",
  lat: 12.97,
  lng: 77.64,
  status: "watchlist" as const,
  myRating: null,
  googleRating: null,
  myBudgetPerPerson: null,
  googlePriceLevel: null,
  notes: "",
  tags: [],
  source: "search" as const,
  enrichedAt: null,
};

describe("persisting the place snapshot", () => {
  it("adds Maps imports once and keeps existing places and notes", async () => {
    const store = await freshStore();
    const existing = store.addPlace({ ...base, googlePlaceId: "existing", notes: "Keep this" });
    await flush();
    const imported = { name: "New Cafe", notes: "From Takeout", lat: 13, lng: 78, address: "Market Road", googlePlaceId: "new" };
    const results = await Promise.all([
      store.addMapsImport([{ ...base, googlePlaceId: "existing", notes: "Imported note" }, imported]),
      store.addMapsImport([imported]),
    ]);
    expect(results).toEqual([1, 0]);
    expect(saved()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: existing.id, notes: "Keep this" }),
      expect.objectContaining({ ...imported, status: "watchlist" }),
    ]));
    expect(saved()).toHaveLength(2);
  });

  it("does not let an older write, still waiting on the photo store, overwrite a newer one", async () => {
    const store = await freshStore();
    store.snapshotForSync(); // boot
    await flush();
    const place = store.addPlace(base);
    await flush();
    store.addPhoto(place.id, { dataUrl: "data:image/jpeg;base64,b2xk", source: "mine", scope: "place", visitId: null });
    const photoId = store.snapshotForSync()[0].photos[0].id;
    await flush();
    store.removePhoto(place.id, photoId); // newer snapshot: no photo
    await flush();
    expect(saved()[0].photos).toHaveLength(0);

    // The add's photo-store write finishes only now.
    idb.pending.find((p) => p.id === photoId)!.resolve();
    await flush();
    expect(saved()[0].photos).toHaveLength(0);
  });

  it("puts a pulled row's photo bytes in the photo store, not in localStorage", async () => {
    const store = await freshStore();
    store.snapshotForSync();
    await flush();
    const bytes = "data:image/jpeg;base64," + "A".repeat(1000);
    store.applyRemotePlaces([
      {
        id: "remote-1",
        updated_at: "2026-11-07T00:00:00.000Z",
        deleted_at: null,
        data: {
          ...base,
          id: "remote-1",
          favorite: false,
          neverAgain: false,
          visits: [],
          createdAt: "2026-11-07T00:00:00.000Z",
          // Not uploaded to Blob yet, so the bytes are the only copy and must be kept.
          photos: [{ id: "ph-1", dataUrl: bytes, source: "mine", scope: "place", visitId: null, createdAt: "2026-11-07T00:00:00.000Z" }],
        },
      },
    ]);
    await flush();
    expect(idb.put).toHaveBeenCalledWith("ph-1", bytes, expect.any(Function));
    idb.pending.find((p) => p.id === "ph-1")!.resolve();
    await flush();
    expect(saved()[0].photos[0]).toMatchObject({ id: "ph-1", dataUrl: "" });
    // Still on screen: only the localStorage copy leaves the bytes out.
    expect(store.snapshotForSync()[0].photos[0].dataUrl).toBe(bytes);
  });

  it("tells the sync queue each time the snapshot is written, so a queue write that failed for space retries", async () => {
    const store = await freshStore();
    const seen = vi.fn();
    store.onPersisted(seen);
    store.snapshotForSync();
    await flush();
    store.addPlace(base);
    await flush();
    expect(seen).toHaveBeenCalled();
  });

  it("leaves an unreadable library untouched when there is no room to copy it aside", async () => {
    storage.set(KEY, "{not json");
    const realSet = (globalThis as unknown as { window: { localStorage: { setItem: (k: string, v: string) => void } } }).window
      .localStorage.setItem;
    (globalThis as unknown as { window: { localStorage: { setItem: (k: string, v: string) => void } } }).window.localStorage.setItem = (
      k: string,
      v: string
    ) => {
      if (k.includes(".corrupt.")) throw new DOMException("full", "QuotaExceededError");
      realSet(k, v);
    };
    const store = await freshStore();
    store.snapshotForSync();
    await flush();
    store.addPlace(base);
    await flush();
    expect(storage.get(KEY)).toBe("{not json");
  });
});

describe("a pull's records are on disk before its cursor moves", () => {
  const row = (id: string) => ({
    id,
    updated_at: "2026-11-07T00:00:00.000Z",
    deleted_at: null,
    data: {
      ...base,
      id,
      favorite: false,
      neverAgain: false,
      visits: [],
      createdAt: "2026-11-07T00:00:00.000Z",
      photos: [],
    },
  });
  const ls = () =>
    (globalThis as unknown as { window: { localStorage: { setItem: (k: string, v: string) => void } } }).window.localStorage;
  const settled = (p: Promise<void>) =>
    Promise.race([
      p.then(() => "resolved", () => "rejected"),
      new Promise((r) => setTimeout(() => r("pending"), 50)),
    ]);

  it("writes again on a retry of rows that are already in memory but failed to save", async () => {
    const store = await freshStore();
    store.snapshotForSync();
    await flush();
    const realSet = ls().setItem;
    let fail = true;
    ls().setItem = (k, v) => {
      if (fail && k === KEY) throw new Error("disk said no");
      realSet(k, v);
    };
    expect(await settled(store.applyRemotePlaces([row("r1")]))).toBe("rejected");
    expect(saved()).toHaveLength(0);

    fail = false;
    // Same rows again: unchanged in memory, still not on disk.
    expect(await settled(store.applyRemotePlaces([row("r1")]))).toBe("resolved");
    expect(saved().map((p) => p.id)).toEqual(["r1"]);
  });

  it("settles when the write fails at once (no photo store), so sync is not left hanging", async () => {
    idb.available = false;
    const store = await freshStore();
    store.snapshotForSync();
    await flush();
    ls().setItem = () => {
      throw new DOMException("full", "QuotaExceededError");
    };
    expect(await settled(store.applyRemotePlaces([row("r2")]))).toBe("rejected");
  });
});

it("forgets deleted places without touching live ones", async () => {
  const store = await freshStore();
  const [keep, gone] = [store.addPlace(base), store.addPlace(base)];
  store.removePlace(gone.id);
  expect(store.snapshotForSync()).toHaveLength(2);
  store.prepareAccountCopy(true, false);
  expect(store.snapshotForSync().map((p) => p.id)).toEqual([keep.id]);
});

it("marks a place as been without inventing a visit", async () => {
  const store = await freshStore();
  const p = store.addPlace(base);
  store.markBeen(p.id);
  expect(store.getPlace(p.id)).toMatchObject({ status: "visited", visits: [] });
});

it("does not call a nearby place a duplicate because its name isn’t in English", async () => {
  const store = await freshStore();
  store.addPlace(base);
  const at = { lat: base.lat, lng: base.lng };
  expect(store.findDuplicate({ ...at, name: "ಕಬ್ಬನ್ ಉದ್ಯಾನ" })).toBeNull();
  expect(store.findDuplicate({ ...at, name: base.name })).not.toBeNull();
});

describe("committing a visit draft", () => {
  const visit = { visitedOn: "2026-12-14", whoWith: "Anu", notes: "Great", rating: 4 };
  const draft = { visit, photos: [], ratings: {}, addedTags: [], removedTags: [], spend: 0, verdict: null };
  it("leaves a failed visit entirely out of the map and sync queue, then saves it once on retry", async () => {
    const store = await freshStore();
    idb.available = false;
    const place = store.addPlace(base);
    const changed = vi.fn();
    store.onLocalChange(changed);
    const snapshot = storage.get(KEY);
    const original = window.localStorage.setItem;
    const glitch = vi.spyOn(window.localStorage, "setItem").mockImplementation((k, v) => {
      if (k === KEY) throw new Error("full");
      original(k, v);
    });
    const withTag = { ...draft, addedTags: [{ namespace: "vibe" as const, value: "quiet corner" }] };
    await expect(store.saveVisit(place.id, withTag, new AbortController().signal)).rejects.toThrow("full");
    expect(changed).not.toHaveBeenCalled();
    expect(store.getPlace(place.id)?.visits).toHaveLength(0);
    expect(storage.get(KEY)).toBe(snapshot);
    expect(store.exportData().tags.vibe).not.toContain("quiet corner");
    glitch.mockRestore();
    await store.saveVisit(place.id, withTag, new AbortController().signal);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(saved()[0]).toMatchObject({ status: "visited", visits: [visit], myBudgetPerPerson: 0 });
  });
  it("reclaims a pending photo when a visit is cancelled during its write", async () => {
    const store = await freshStore();
    store.snapshotForSync();
    await flush();
    const place = store.addPlace(base);
    const controller = new AbortController();
    const writing = store.saveVisit(place.id, { ...draft, photos: [{ id: "cancelled", dataUrl: "bytes" }] }, controller.signal);
    controller.abort();
    idb.pending.find((p) => p.id === "cancelled")!.resolve();
    await expect(writing).rejects.toThrow();
    expect(idb.remove).toHaveBeenCalledWith("cancelled", expect.any(Function));
    expect(store.getPlace(place.id)?.visits).toEqual([]);
  });
  it("merges the visit with edits made during a photo write and keeps the photo on the same visit", async () => {
    const store = await freshStore();
    store.snapshotForSync();
    await flush();
    const place = store.addPlace(base);
    const saving = store.saveVisit(place.id, { ...draft, photos: [{ id: "chosen", dataUrl: "bytes" }] }, new AbortController().signal);
    store.updatePlace(place.id, { tags: [{ namespace: "cuisine", value: "italian" }], ratings: { food: 5 } });
    expect(store.getPlace(place.id)?.visits).toHaveLength(0);
    idb.pending.find((p) => p.id === "chosen")!.resolve();
    await saving;
    const savedPlace = store.getPlace(place.id)!;
    expect(savedPlace.tags).toEqual([{ namespace: "cuisine", value: "italian" }]);
    expect(savedPlace.ratings?.food).toBe(5);
    expect(savedPlace.photos[0].visitId).toBe(savedPlace.visits[0].id);
    expect(saved()[0].photos).toHaveLength(1);
  });
});

it("makes room for a visit tag after a cancelled save", async () => {
  const store = await freshStore();
  idb.available = false;
  const bytes = "data:image/jpeg;base64," + "A".repeat(2000);
  const place = store.addPlace(base);
  store.addPhoto(place.id, { dataUrl: bytes, source: "mine", scope: "place", visitId: null });
  await flush();

  idb.available = true;
  const controller = new AbortController();
  const draft = {
    visit: { visitedOn: "2026-12-14", whoWith: "", notes: "", rating: null },
    photos: [], ratings: {}, removedTags: [], verdict: null,
    addedTags: [{ namespace: "vibe" as const, value: "quiet-corner" }],
  };
  const cancelled = store.saveVisit(place.id, draft, controller.signal);
  controller.abort();
  idb.pending[0].resolve();
  await expect(cancelled).rejects.toThrow();

  const original = window.localStorage.setItem;
  const quota = vi.spyOn(window.localStorage, "setItem").mockImplementation((key, value) => {
    if (key.endsWith(".tags.v1") && saved()[0].photos[0].dataUrl) {
      throw new DOMException("full", "QuotaExceededError");
    }
    original(key, value);
  });
  try {
    await store.saveVisit(place.id, draft, new AbortController().signal);
    expect(saved()[0].photos[0].dataUrl).toBe("");
    expect(store.getPlace(place.id)?.photos[0].dataUrl).toBe(bytes);
    expect(store.exportData().tags.vibe).toContain("quiet-corner");
  } finally {
    quota.mockRestore();
  }
});

it("retains the local image after an upload until its link is confirmed", async () => {
  const store = await freshStore();
  idb.available = false;
  const bytes = "data:image/jpeg;base64,YQ==";
  const p = store.addPlace(base);
  store.addPhoto(p.id, { source: "mine", scope: "place", visitId: null, dataUrl: bytes });
  const local = store.getPlace(p.id)!;
  const image = local.photos[0];
  const link = "https://blob.test/photo";
  await store.setPhotoBlobUrl(p.id, image.id, link);
  const staged = store.getPlace(p.id)!;
  expect(staged.photos[0]).toMatchObject({ dataUrl: bytes, blobUrl: link, blobPending: true });

  await store.applyRemotePlaces([{
    id: p.id, data: { ...local, photos: [{ ...image, dataUrl: "" }] },
    deleted_at: null, updated_at: "2027-01-01T00:00:00.000Z",
  }]);
  expect(store.getPlace(p.id)?.photos[0]).toMatchObject({ dataUrl: bytes, blobPending: true });

  await store.applyRemotePlaces([{
    id: p.id, data: { ...local, photos: [{ ...image, dataUrl: "", blobUrl: link }] },
    deleted_at: null, updated_at: "2027-01-02T00:00:00.000Z",
  }]);
  expect(store.getPlace(p.id)?.photos[0]).toMatchObject({ dataUrl: bytes, blobUrl: link });
  expect(store.getPlace(p.id)?.photos[0].blobPending).toBeUndefined();
  expect(saved()[0].photos[0].dataUrl).toBe(bytes);
});

it("keeps previously saved photo bytes when a later save runs out of space", async () => {
  const store = await freshStore();
  idb.available = false;
  const p = store.addPlace(base);
  const bytes = "data:image/jpeg;base64,YQ==";
  store.addPhoto(p.id, { source: "mine", scope: "place", visitId: null, dataUrl: bytes });
  const original = window.localStorage.setItem;
  const quota = vi.spyOn(window.localStorage, "setItem").mockImplementation((key, value) => {
    if (key === KEY && value.includes(bytes)) throw new DOMException("full", "QuotaExceededError");
    original(key, value);
  });
  try {
    store.updatePlace(p.id, { notes: "more text" });
    expect(saved()[0].photos[0].dataUrl).toBe(bytes);
  } finally {
    quota.mockRestore();
  }
});

it("keeps old reference fields out of reads and backups and drops them on a place edit", async () => {
  idb.available = false;
  const legacy = (id: string) => ({
    ...base, id, createdAt: "2026-01-01T00:00:00.000Z",
    myRating: 4.1, myBudgetPerPerson: 600, notes: "My note", visits: [],
    googleRating: 4.9, googleReviewCount: 100, googlePriceLevel: 4,
    hoursText: ["Monday"], openingPeriods: [], summary: "Reference",
    photos: [
      { id: "own-" + id, source: "mine", scope: "place", dataUrl: "own" },
      { id: "ref-" + id, source: "google", scope: "place", dataUrl: "reference" },
    ],
  });
  storage.set(KEY, JSON.stringify([legacy("edit"), legacy("untouched")]));
  const store = await freshStore();
  for (const record of [store.getPlace("edit"), ...store.exportData().places, ...store.snapshotForSync()]) {
    expect.soft(record?.photos.map((photo) => photo.source)).toEqual(["mine"]);
    expect.soft(record).not.toHaveProperty("googleRating");
    expect.soft(record).not.toHaveProperty("summary");
  }
  store.updatePlace("edit", { notes: "Edited" });
  await flush();
  expect(storage.get(KEY)).toContain("reference");
  const [edited, untouched] = saved();
  expect(edited).toMatchObject({ myRating: 4.1, myBudgetPerPerson: 600, notes: "Edited" });
  expect(edited.photos.map((photo) => photo.id)).toEqual(["own-edit"]);
  expect(edited).not.toHaveProperty("googleRating");
  expect(untouched).toEqual(legacy("untouched"));
});

it("saves publication on the selected visit photo and preserves the other photos", async () => {
  idb.available = false;
  const store = await freshStore();
  const place = store.addPlace(base);
  store.addPhoto(place.id, { source: "mine", scope: "visit", visitId: "visit", dataUrl: "visit photo" });
  store.addPhoto(place.id, { source: "mine", scope: "place", visitId: null, dataUrl: "place photo" });
  const [visit, own] = store.getPlace(place.id)!.photos;
  store.setVisitPhotoPublic(place.id, own.id, true);
  store.setVisitPhotoPublic(place.id, visit.id, true);
  await flush();
  expect(saved()[0].photos).toEqual([{ ...visit, publicOnMap: true, publicOnMapAt: expect.any(String) }, own]);
  store.setVisitPhotoPublic(place.id, visit.id, false);
  await flush();
  expect(saved()[0].photos).toEqual([{ ...visit, publicOnMap: false, publicOnMapAt: expect.any(String) }, own]);
});

it("brings a deleted visit photo back from a backup with a new, private ID", async () => {
  idb.available = false;
  storage.set("wheredoigokeerthan.sync.owner", "a".repeat(64));
  const store = await freshStore();
  const place = store.addPlace(base);
  const add = (dataUrl: string) => store.addPhoto(place.id, { source: "mine", scope: "visit", visitId: "visit", dataUrl });
  add("kept"); add("deleted");
  const [kept, deleted] = store.getPlace(place.id)!.photos;
  const keptUrl = `https://blob.test/${kept.id}`;
  await store.setPhotoBlobUrl(place.id, kept.id, keptUrl);
  await store.setPhotoBlobUrl(place.id, deleted.id, `https://blob.test/${deleted.id}`);
  store.setVisitPhotoPublic(place.id, kept.id, true);
  store.setVisitPhotoPublic(place.id, deleted.id, true);
  const backup = JSON.stringify(store.exportData());
  await store.removePhoto(place.id, deleted.id);
  await flush();
  await store.importData(backup);
  await flush();
  const photos = saved()[0].photos;
  expect(photos.map((ph: { dataUrl: string }) => ph.dataUrl)).toEqual(["kept", "deleted"]);
  expect(photos[0]).toMatchObject({ id: kept.id, publicOnMap: true, blobUrl: keptUrl });
  expect(photos[1].id).not.toBe(deleted.id);
  expect(photos[1]).not.toHaveProperty("blobUrl");
  expect(photos[1]).not.toHaveProperty("publicOnMap");
  expect(photos[1]).not.toHaveProperty("publicOnMapAt");
  expect(store.getPlace(place.id)!.photos[1]).not.toHaveProperty("publicOnMapAt");
});

it("records where a photo is stored without outranking an edit made elsewhere", async () => {
  idb.available = false;
  const store = await freshStore();
  const p = store.addPlace(base);
  store.addPhoto(p.id, { source: "mine", scope: "place", visitId: null, dataUrl: "data:image/jpeg;base64,YQ==" });
  const before = store.getPlace(p.id)!;
  const elsewhere = new Date(Date.parse(before.updatedAt!) + 5).toISOString();
  await new Promise((r) => setTimeout(r, 20));
  await store.setPhotoBlobUrl(p.id, before.photos[0].id, "https://blob.test/photo");
  expect(store.getPlace(p.id)!.updatedAt! > before.updatedAt!).toBe(true);
  await store.applyRemotePlaces([{
    id: p.id, data: { ...before, notes: "from the other phone", photos: [{ ...before.photos[0], dataUrl: "" }] },
    deleted_at: null, updated_at: elsewhere,
  }]);
  expect(store.getPlace(p.id)).toMatchObject({ notes: "from the other phone", photos: [{ blobUrl: "https://blob.test/photo" }] });
});

it("doesn't report a restored backup it couldn't save", async () => {
  const store = await freshStore();
  idb.available = false;
  const p = store.addPlace(base);
  const backup = JSON.stringify({ ...store.exportData(), places: [{ ...p, id: "back", name: "From the backup" }] });
  const quota = vi.spyOn(window.localStorage, "setItem").mockImplementation(() => {
    throw new DOMException("full", "QuotaExceededError");
  });
  try {
    await expect(store.importData(backup)).rejects.toThrow("couldn’t save the backup");
  } finally {
    quota.mockRestore();
  }
  expect(saved()[0].id).toBe(p.id);
});

it("brings a photo back without undoing edits made after the backup", async () => {
  idb.available = false;
  storage.set("wheredoigokeerthan.sync.owner", "a".repeat(64));
  const store = await freshStore();
  const p = store.addPlace(base);
  store.addPhoto(p.id, { source: "mine", scope: "place", visitId: null, dataUrl: "data:image/jpeg;base64,YQ==" });
  const backup = JSON.stringify(store.exportData());
  await new Promise((r) => setTimeout(r, 5));
  await store.removePhoto(p.id, store.getPlace(p.id)!.photos[0].id);
  store.updatePlace(p.id, { notes: "written later" });
  await flush();
  await store.importData(backup);
  expect(store.getPlace(p.id)).toMatchObject({ notes: "written later", photos: [{ dataUrl: "data:image/jpeg;base64,YQ==" }] });
});
