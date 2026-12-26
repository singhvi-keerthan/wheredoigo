import { beforeEach, describe, expect, it, vi } from "vitest";
import { pg } from "../pgNeon.testutil";

vi.mock("@neondatabase/serverless", () => import("../pgNeon.testutil"));
const blobs = vi.hoisted(() => ({ put: vi.fn(), del: vi.fn() }));
vi.mock("@vercel/blob", () => blobs);
vi.stubEnv("SYNC_DATABASE_URL", "postgres://test");
vi.stubEnv("BLOB_READ_WRITE_TOKEN", "fixture");

const owner = "a".repeat(64);
const host = "https://test.private.blob.vercel-storage.com/";
const request = (method: string, body?: unknown, bearer = owner) => new Request("https://app.test/api", {
  method, headers: { authorization: `Bearer ${bearer}` },
  ...(body ? { body: JSON.stringify(body) } : {}),
});
const photo = (id: string, scope = "place") => ({
  id, source: "mine", scope, visitId: scope === "visit" ? "visit" : null, dataUrl: "",
  blobUrl: host + owner + "/" + id,
});
const row = (id: string, photos: object[], day = 1) => ({
  id, data: { id, name: id, photos }, updated_at: `2026-12-0${day}T00:00:00.000Z`, deleted_at: null as string | null,
});
const usage = async () => (await pg.query<{ photo_id: string }>("select photo_id from photo_usage order by photo_id"))
  .rows.map((r) => r.photo_id);

async function server(upgrade = false) {
  vi.resetModules();
  vi.stubEnv("ACCOUNT_KEY_SECRET", upgrade ? "fixture-secret-".repeat(3) : "");
  vi.stubEnv("ACCOUNT_KEY_UPGRADE", upgrade ? "1" : "");
  const sync = await import("@/app/api/sync/route");
  const photos = await import("@/app/api/photo/route");
  const send = async (...places: ReturnType<typeof row>[]) =>
    expect((await sync.POST(request("POST", { places }))).status).toBe(200);
  const pull = async () => (await sync.GET(request("GET"))).json();
  const remove = (placeId: string, photoId: string) =>
    photos.DELETE(request("DELETE", { removals: [{ placeId, photoId }] }));
  const retry = () => photos.DELETE(request("DELETE", { removals: [] }));
  return { send, pull, remove, retry, photos };
}

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  blobs.del.mockReset().mockResolvedValue(undefined);
  blobs.put.mockReset().mockImplementation(async (path: string) => ({ url: host + path }));
  await pg.exec(`drop schema public cascade; create schema public`);
});

describe("removing an uploaded photo", () => {
  it.each([false, true])("removes place and visit uploads and releases quota (upgraded: %s)", async (upgrade) => {
    const first = await server();
    await first.send();
    const upload = (id: string) => first.photos.POST(request("POST", { id, dataUrl: "data:image/png;base64,AAAA" }));
    expect((await upload("place")).status).toBe(200);
    expect((await upload("visit")).status).toBe(200);
    const original = row("saved", [photo("place"), photo("visit", "visit")]);
    await first.send(original);
    const app = upgrade ? await server(true) : first;
    blobs.del.mockImplementation(async () => {
      const { places } = await app.pull();
      expect(places[0].data.photos.map((p: { id: string }) => p.id)).not.toContain(
        blobs.del.mock.calls.length === 1 ? "place" : "visit"
      );
    });
    expect((await app.remove("saved", "place")).status).toBe(200);
    expect(await usage()).toEqual(["visit"]);
    expect((await app.remove("saved", "visit")).status).toBe(200);
    expect(await usage()).toEqual([]);
    expect(blobs.del.mock.calls.flatMap(([paths]) => paths)).toEqual(expect.arrayContaining([
      owner + "/place", owner + "/visit",
    ]));
    await app.send({ ...original, updated_at: "2026-12-28T00:00:00.000Z" });
    expect((await app.pull()).places[0].data.photos).toEqual([]);
    expect((await app.remove("saved", "place")).status).toBe(200);
    expect(blobs.del).toHaveBeenCalledTimes(2);
  });

  it("keeps files used by another live record and ignores ordinary record changes", async () => {
    const app = await server();
    await app.send(row("one", [photo("shared"), photo("other")]), row("two", [photo("shared", "visit")]));
    await app.send(row("one", [photo("shared")], 2));
    expect(blobs.del).not.toHaveBeenCalled();
    expect((await app.remove("one", "shared")).status).toBe(200);
    expect(blobs.del).not.toHaveBeenCalled();
    expect((await app.pull()).places.find((p: { id: string }) => p.id === "one").data.photos).toEqual([]);
    await app.send({ ...row("two", [photo("shared")], 3), deleted_at: "2026-12-03T00:00:00.000Z" });
    expect((await app.remove("one", "shared")).status).toBe(200);
    expect(blobs.del).not.toHaveBeenCalled();
  });

  it("retries a failed file deletion after the record has synced", async () => {
    const app = await server();
    await app.send(row("saved", [photo("upload")]));
    blobs.del.mockRejectedValueOnce(new Error("unavailable"));
    await app.remove("saved", "upload");
    expect((await app.pull()).places[0].data.photos).toEqual([]);
    await app.send(row("new", []));
    expect((await app.retry()).status).toBe(200);
    expect(blobs.del).toHaveBeenCalledTimes(2);
  });

  it("deletes a shared upload when its last place explicitly removes it", async () => {
    const app = await server();
    await app.send(row("one", [photo("upload")]), row("two", [photo("upload")]));
    await app.remove("one", "upload");
    await app.send(row("one", [photo("upload")], 2));
    expect((await app.pull()).places.find((p: { id: string }) => p.id === "one").data.photos).toEqual([]);
    expect(blobs.del).not.toHaveBeenCalled();
    expect((await app.remove("two", "upload")).status).toBe(200);
    expect(blobs.del).toHaveBeenCalledExactlyOnceWith([owner + "/upload"], expect.any(Object));
  });

  it("retries cleanup if an upload completes during removal", async () => {
    const app = await server(true);
    await app.send(row("saved", [{ ...photo("upload"), blobUrl: undefined }]));
    let finish!: () => void;
    const put = new Promise<void>((resolve) => { finish = resolve; });
    let started!: () => void;
    const uploading = new Promise<void>((resolve) => { started = resolve; });
    blobs.put.mockImplementationOnce(async (path: string) => {
      started();
      await put;
      return { url: host + path };
    });
    const upload = () => app.photos.POST(request("POST", { id: "upload", dataUrl: "data:image/png;base64,AAAA" }));
    const inFlight = upload();
    await uploading;
    expect((await app.remove("saved", "upload")).status).toBe(200);
    finish();
    expect((await inFlight).status).toBe(409);
    expect(await usage()).toEqual([]);
    expect((await app.pull()).photos.cleanup).toBe(true);
    expect((await app.retry()).status).toBe(200);
    const [[upgradedPath]] = blobs.put.mock.calls;
    expect(blobs.del).toHaveBeenLastCalledWith(expect.arrayContaining([upgradedPath]), expect.any(Object));
    expect((await upload()).status).toBe(409);
    expect(blobs.put).toHaveBeenCalledOnce();
  });
});
