import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
  const place: {
    id: string;
    createdAt: string;
    updatedAt: string;
    photos: {
      id: string;
      dataUrl: string;
      blobUrl?: string;
      blobPending?: boolean;
      source: "mine";
      scope: "place";
      visitId: null;
      createdAt: string;
    }[];
  } = {
    id: "place-1",
    createdAt: "2026-09-13T00:00:00.000Z",
    updatedAt: "2026-09-14T00:00:00.000Z",
    photos: [{
      id: "photo-1",
      dataUrl: "",
      source: "mine",
      scope: "place",
      visitId: null,
      createdAt: "2026-09-13T00:00:00.000Z",
    }],
  };
  return {
    place,
    records: [] as (typeof place & { deletedAt?: string })[],
    applyRemotePhoto: vi.fn(),
    idbPutPhoto: vi.fn(),
  };
});

vi.mock("@/lib/store", () => ({
  prepareAccountCopy: () => {},
  applyRemotePlaces: (rows: { data: { photos?: { id: string; blobUrl?: string }[] } }[]) => {
    const remote = rows[0]?.data.photos?.find((photo) => photo.id === "photo-1");
    if (remote?.blobUrl) state.place.photos[0] = { ...state.place.photos[0], blobUrl: remote.blobUrl };
  },
  applyRemotePhoto: state.applyRemotePhoto,
  onLocalChange: () => () => {},
  onPersisted: () => () => {},
  setPhotoBlobUrl: vi.fn(),
  snapshotForSync: () => state.records,
}));

vi.mock("@/lib/photoStore", () => ({
  idbGetAllPhotos: () => Promise.resolve(new Map()),
  idbPutPhoto: state.idbPutPhoto,
}));

vi.mock("@/lib/phrase", () => ({ normalizePhrase: (value: string) => value }));
vi.mock("@/lib/account", () => ({
  accountSecret: (phone: string, password: string) => `${phone}:${password}`,
  normalizePhone: (value: string) => value,
}));

const storage = new Map<string, string>();
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.resetModules();
  storage.clear();
  state.records = [state.place];
  delete state.place.photos[0].blobUrl;
  state.applyRemotePhoto.mockClear();
  state.idbPutPhoto.mockClear();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  vi.stubGlobal("navigator", { onLine: true });
  vi.stubGlobal("FileReader", class {
    result: string | null = null;
    error: Error | null = null;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    readAsDataURL() {
      this.result = "data:image/jpeg;base64,cGhvdG8=";
      queueMicrotask(() => this.onload?.());
    }
  });

  fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
    if (input === "/api/sync" && init?.method === "POST") {
      return Response.json({ ok: true, connected: true });
    }
    if (input === "/api/sync") {
      return Response.json({
        places: [{
          id: "place-1",
          data: {
            ...state.place,
            photos: [{ ...state.place.photos[0], blobUrl: "https://blob.test/photo-1" }],
          },
          updated_at: "2026-09-14T01:00:00.000Z",
          deleted_at: null,
        }],
      });
    }
    if (input.startsWith("/api/sync?since=")) return Response.json({ connected: true, places: [] });
    if (input.startsWith("/api/photo?id=")) {
      return new Response(new Blob(["photo"], { type: "image/jpeg" }), { status: 200 });
    }
    throw new Error(`Unexpected request: ${input}`);
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => vi.unstubAllGlobals());

describe("sync photo-handle repair", () => {
  it("full-pulls discarded Blob handles before pushing and downloads the Saved photo", async () => {
    const { connectAs } = await import("./client");
    await connectAs("owner-key", {});

    const requests = fetchMock.mock.calls.map(([input, init]) => ({
      input: String(input),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
    }));
    const fullPull = requests.findIndex((request) => request.input === "/api/sync" && !request.body);
    const placePush = requests.findIndex((request) => request.body?.places?.length === 1);
    const photoGet = requests.findIndex((request) => request.input.startsWith("/api/photo?id="));

    expect(fullPull).toBeGreaterThan(-1);
    expect(placePush).toBeGreaterThan(fullPull);
    expect(photoGet).toBeGreaterThan(placePush);
    expect(fetchMock.mock.calls[photoGet][1].headers["X-Photo-Url"]).toBe("https://blob.test/photo-1");
    expect(requests.some((request) => request.input.includes("blob.test"))).toBe(false);
    expect(requests[placePush].body.places[0].data.photos[0].blobUrl).toBe("https://blob.test/photo-1");
    expect(storage.get("wheredoigokeerthan.sync.photoHandles.v2")).toBe("1");
    expect(state.idbPutPhoto).toHaveBeenCalledWith("photo-1", "data:image/jpeg;base64,cGhvdG8=", expect.any(Function));
    expect(state.applyRemotePhoto).toHaveBeenCalledWith("photo-1", "data:image/jpeg;base64,cGhvdG8=");
  });
});

describe("sync acknowledgments and chunk ordering", () => {
  it.each([true, false])("delivers a second edit made during a push (first push accepted: %s)", async (accepted) => {
    const { connectAs, sync } = await import("./client");
    const oldTime = state.place.updatedAt;
    const nextTime = "2026-09-15T00:00:00.000Z";
    const sent: string[] = [];
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
      const rows = init?.body && JSON.parse(String(init.body)).places;
      if (rows?.length) {
        sent.push(rows[0].updated_at);
        if (sent.length === 1) {
          state.records = [{ ...state.place, updatedAt: nextTime }];
          if (!accepted) return Response.json({}, { status: 503 });
        }
      }
      return Response.json({ connected: true, places: [], cursor: "5" });
    });
    await connectAs("fixture", {});
    expect(JSON.parse(storage.get("wheredoigokeerthan.sync.dirty")!)).toEqual([state.place.id]);
    await sync();
    expect(sent).toEqual([oldTime, nextTime]);
    expect(JSON.parse(storage.get("wheredoigokeerthan.sync.dirty")!)).toEqual([]);
    expect(fetchMock.mock.calls.some(([url]) => url === "/api/sync?revision=5")).toBe(true);
  });

  it("sends removals before additions when a replacement library spans multiple requests", async () => {
    const { connectAs } = await import("./client");
    const group = (prefix: string) => Array.from({ length: 800 }, (_, i) => ({
      ...state.place, id: prefix + i, photos: [], deletedAt: prefix === "old" ? state.place.updatedAt : undefined,
    }));
    const old = group("old");
    state.records = [...group("new"), ...old];
    const remote = new Set(old.map((p) => p.id));
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
      const rows = init?.body && JSON.parse(String(init.body)).places;
      for (const row of rows || []) {
        if (row.deleted_at) remote.delete(row.id);
        else remote.add(row.id);
      }
      if (remote.size > 1000) return Response.json({}, { status: 507 });
      return Response.json({ connected: true, places: [] });
    });
    await connectAs("fixture", {});
    expect([...remote].sort()).toEqual(group("new").map((p) => p.id).sort());
    expect(JSON.parse(storage.get("wheredoigokeerthan.sync.dirty")!)).toEqual([]);
  });
});

it("backs up a visit's records and private photos in the same sync", async () => {
  vi.resetModules();
  const photos = Array.from({ length: 5 }, (_, i) => ({
    ...state.place.photos[0], id: `visit-${i}`,
    dataUrl: "data:image/jpeg;base64," + "A".repeat(880_000),
  }));
  state.records = [{ ...state.place, photos }];
  const sent: string[] = [];
  let remote: unknown[] = [];
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === "/api/photo" && init?.method === "POST") {
      const { id } = JSON.parse(String(init.body));
      sent.push(id);
      return Response.json({ url: `https://blob.test/${id}` });
    }
    if (init?.method === "POST") {
      const body = String(init.body);
      if (Buffer.byteLength(body) > 4 * 1024 * 1024) return Response.json({}, { status: 413 });
      const rows = JSON.parse(body).places;
      if (rows.length) remote = rows[0].data.photos;
    }
    return Response.json({ ok: true, connected: true, places: [] });
  });
  const { setPhotoBlobUrl } = await import("@/lib/store");
  vi.mocked(setPhotoBlobUrl).mockImplementation(async (_place, id, url) => {
    const record = state.records[0];
    state.records = [{ ...record, photos: record.photos.map((p) => p.id === id ? { ...p, blobUrl: url, blobPending: true } : p) }];
  });
  try {
    const { connectAs } = await import("./client");
    await connectAs("fixture", {});
    expect(sent).toEqual(photos.map((p) => p.id));
    expect(remote).toEqual(photos.map((p) => ({ ...p, dataUrl: "", blobUrl: `https://blob.test/${p.id}` })));
    expect(state.records[0].photos.map((p) => p.dataUrl)).toEqual(photos.map((p) => p.dataUrl));
  } finally {
    vi.mocked(setPhotoBlobUrl).mockReset();
  }
});

it("batches records by encoded size and keeps uploading the ones that fit", async () => {
  vi.resetModules();
  const sized = (id: string, length: number) => ({ ...state.place, id, photos: [], notes: "あ".repeat(length) });
  state.records = [sized("large", 1_400_000), sized("first", 740_000), sized("second", 740_000)];
  const sent: string[][] = [];
  fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      const body = String(init.body);
      if (Buffer.byteLength(body) > 4 * 1024 * 1024) return Response.json({}, { status: 413 });
      const rows: { id: string }[] = JSON.parse(body).places;
      if (rows.length) sent.push(rows.map((row) => row.id));
    }
    return Response.json({ ok: true, connected: true, places: [] });
  });
  const { connectAs } = await import("./client");
  await connectAs("fixture", {});
  expect(sent).toEqual([["first"], ["second"]]);
  expect(JSON.parse(storage.get("wheredoigokeerthan.sync.dirty")!)).toEqual(["large"]);
});
