import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { pg } from "./pgNeon.testutil";

// The account routes against a real Postgres and a pretend photo store: what
// the database ends up holding, who can still get in, what guessing costs, and
// what deleting an account leaves behind.
vi.mock("@neondatabase/serverless", () => import("./pgNeon.testutil"));

const blobs = vi.hoisted(() => ({ paths: new Set<string>(), failing: false, onDelete: async () => {} }));
const HOST = "https://store.private.blob.vercel-storage.com/";
vi.mock("@vercel/blob", () => ({
  put: async (path: string) => {
    blobs.paths.add(path);
    return { url: HOST + path };
  },
  list: async ({ prefix }: { prefix: string }) => {
    // One at a time, so paging is exercised too.
    const found = [...blobs.paths].filter((p) => p.startsWith(prefix));
    return { blobs: found.slice(0, 1).map((p) => ({ url: HOST + p })), hasMore: found.length > 1, cursor: "next" };
  },
  del: async (urls: string | string[]) => {
    if (blobs.failing) throw new Error("store unavailable");
    for (const u of [urls].flat()) blobs.paths.delete(u.replace(HOST, ""));
    await blobs.onDelete();
  },
}));

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const PHONE = "9876501234";
const ACCOUNT = sha(`acct:v1:${PHONE}:correct horse`);
const PHRASE = sha("amber pine tiger lake stone river");
const LEGACY = sha("Old Phrase"); // a library from before the owners table
const SITE = sha("the site owner's phrase");
const SECRET = "test-secret-".repeat(4);

vi.stubEnv("SYNC_DATABASE_URL", "postgres://test");
vi.stubEnv("BLOB_READ_WRITE_TOKEN", "t");
vi.stubEnv("PUBLIC_OWNER_HASH", SITE);

// A server started with this configuration, on the same database.
async function serve(env: { secret?: string; upgrade?: boolean } = {}) {
  vi.resetModules();
  vi.stubEnv("ACCOUNT_KEY_SECRET", env.secret ?? "");
  vi.stubEnv("ACCOUNT_KEY_UPGRADE", env.upgrade ? "1" : "");
  return {
    sync: await import("@/app/api/sync/route"),
    photo: await import("@/app/api/photo/route"),
    me: await import("@/app/api/me/route"),
    account: await import("@/app/api/account/route"),
    goPhoto: await import("@/app/api/go/photo/[place]/[photo]/route"),
    pub: await import("./public"),
    paid: await import("./paidGate"),
    swiggy: await import("./swiggy-gate"),
  };
}
type Server = Awaited<ReturnType<typeof serve>>;
const upgraded = () => serve({ secret: SECRET, upgrade: true });

const req = (bearer: string, o: { qs?: string; body?: unknown; cookie?: string; ip?: string; method?: string; alt?: string } = {}) =>
  new Request(`https://app.test/x?${o.qs ?? ""}`, {
    method: o.method ?? (o.body ? "POST" : "GET"),
    headers: {
      "x-forwarded-for": o.ip ?? "1.1.1.1",
      authorization: `Bearer ${bearer}`,
      ...(o.cookie ? { cookie: o.cookie } : {}),
      ...(o.alt ? { "x-alt-key": o.alt } : {}),
    },
    ...(o.body ? { body: JSON.stringify(o.body) } : {}),
  });
const place = (id: string, extra: object = {}, updated_at = "2026-01-01T00:00:00.000Z") => ({
  id,
  data: { id, name: id, photos: [], ...extra },
  updated_at,
  deleted_at: null,
});
const pull = async (s: Server, bearer: string, qs = "") => {
  const res = await s.sync.GET(req(bearer, { qs, ip: "9.9.9.9" }));
  return (await res.json()) as { places: { id: string; data: { name: string; photos: { blobUrl?: string }[] } }[]; cursor: string };
};
const ids = (r: { places: { id: string }[] }) => r.places.map((p) => p.id).sort();

const TABLES = "places, tag_vocab, owners, owner_alias, photo_usage, photo_removals, photo_deletions, place_change_counters, deleted_accounts, login_key_check, rate_limit";
async function dump(): Promise<string> {
  const out: string[] = [];
  for (const t of TABLES.split(", ")) {
    const { rows } = await pg.query<{ row: string }>(`select row_to_json(t)::text as row from ${t} t`);
    out.push(...rows.map((r) => `${t} ${r.row}`));
  }
  return out.join("\n");
}

// What an earlier version writes, straight into the tables.
const oldWrite = (owner: string, id: string, data: object, at = "2026-01-01T00:00:00Z") =>
  pg.query(
    `insert into places (owner, id, data, updated_at) values ($1,$2,$3,$4)
     on conflict (owner, id) do update set data = excluded.data, updated_at = excluded.updated_at
     where excluded.updated_at > places.updated_at`,
    [owner, id, JSON.stringify(data), at]
  );

async function seedOldVersion() {
  await pg.query(`insert into owners (owner, phone) values ($1, $2), ($3, null)`, [ACCOUNT, PHONE, SITE]);
  await pg.query(`insert into owner_alias (alias, owner) values ($1, $2)`, [PHRASE, ACCOUNT]);
  await pg.query(`insert into tag_vocab values ($1, 'vibe', '["quiet"]', now())`, [ACCOUNT]);
  await pg.query(`insert into photo_usage values ($1, 'ph1', 100, now())`, [ACCOUNT]);
  const withPhoto = (owner: string) => ({ name: "a", photos: [{ id: "ph1", source: "mine", dataUrl: "", blobUrl: `${HOST}${owner}/ph1` }] });
  await oldWrite(ACCOUNT, "a", withPhoto(ACCOUNT));
  // Copied in from another library, so it carries that one's address.
  await oldWrite(ACCOUNT, "b", withPhoto(LEGACY));
  await oldWrite(ACCOUNT, "b", withPhoto(LEGACY), "2026-01-02T00:00:00Z");
  await oldWrite(LEGACY, "old", { name: "old", photos: [] });
  await oldWrite(SITE, "s", withPhoto(SITE));
  for (const o of [ACCOUNT, SITE]) blobs.paths.add(`${o}/ph1`);
}

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal("fetch", async (url: string | URL) => {
    const path = String(url).replace(HOST, "");
    return blobs.paths.has(path) ? new Response("bytes") : new Response("", { status: 404 });
  });
  blobs.paths.clear();
  blobs.failing = false;
  blobs.onDelete = async () => {};
  const plain = await serve();
  await plain.sync.GET(req(sha("warm up"))); // creates the tables
  await pg.exec(`truncate ${TABLES}`);
});

describe("storing logins", () => {
  it("with only the secret set, keeps filing everything where the earlier version looks", async () => {
    await seedOldVersion();
    const s = await serve({ secret: SECRET });
    expect(ids(await pull(s, ACCOUNT))).toEqual(["a", "b"]);
    expect((await s.sync.POST(req(ACCOUNT, { body: { places: [place("c")] } }))).status).toBe(200);
    const { rows } = await pg.query<{ owner: string }>("select distinct owner from places order by 1");
    expect(rows.map((r) => r.owner).sort()).toEqual([ACCOUNT, LEGACY, SITE].sort());
  });

  it("moves every library without anyone signing in again, and leaves no login or phone behind", async () => {
    await seedOldVersion();
    const before = await pull(await serve(), ACCOUNT);
    const s = await upgraded();

    expect(ids(await pull(s, ACCOUNT))).toEqual(["a", "b"]);
    expect(ids(await pull(s, LEGACY))).toEqual(["old"]);
    for (const secret of [ACCOUNT, PHRASE, LEGACY, SITE, PHONE]) expect(await dump()).not.toContain(secret);
    // A device's saved position still finds what changes next.
    await s.sync.POST(req(ACCOUNT, { body: { places: [place("new")], phone: PHONE } }));
    expect(ids(await pull(s, ACCOUNT, `revision=${before.cursor}`))).toContain("new");

    // The recovery phrase opens the same library, and hands back a key that works.
    const probe = await (await s.sync.GET(req(PHRASE, { qs: "probe=1" }))).json();
    expect(probe).toMatchObject({ exists: true, owner: ACCOUNT, places: 3 });

    // Photos stored at the old address still open, in the app and on the public map.
    const url = (await pull(s, ACCOUNT)).places.find((p) => p.id === "a")!.data.photos[0].blobUrl!;
    expect((await s.photo.GET(req(ACCOUNT, { qs: `url=${encodeURIComponent(url)}` }))).status).toBe(200);
    const shared = await s.pub.getPublicLibrary();
    expect(shared.places).toHaveLength(1);
    expect(JSON.stringify(shared)).not.toContain(SITE);
    const ctx = { params: Promise.resolve({ place: "s", photo: "ph1" }) };
    expect((await s.goPhoto.GET(req(SITE), ctx)).status).toBe(200);
    expect(await (await s.me.GET(req(SITE))).json()).toEqual({ owner: true });

    // Sent again by a device that remembers the old address.
    await s.sync.POST(req(ACCOUNT, { body: { places: [place("d", { photos: [{ id: "ph1", blobUrl: `${HOST}${ACCOUNT}/ph1` }] })] } }));

    const held = await dump();
    expect(held).toContain("a1_");
    for (const secret of [ACCOUNT, PHRASE, LEGACY, SITE, PHONE]) expect(held).not.toContain(secret);
    expect(held).not.toMatch(/"owner":"[0-9a-f]{64}"/);
  });

  it("stores new sign-ups, recovery phrases and photos safely, and they work", async () => {
    const s = await upgraded();
    await s.sync.POST(req(ACCOUNT, { body: { create: true, phone: PHONE, alias: PHRASE, places: [place("a")] } }));
    const image = { id: "p1", dataUrl: "data:image/png;base64,AAAA" };
    const { url } = await (await s.photo.POST(req(ACCOUNT, { body: image }))).json();
    expect(url).not.toContain(ACCOUNT);
    expect((await s.photo.GET(req(ACCOUNT, { qs: `url=${encodeURIComponent(url)}` }))).status).toBe(200);
    expect((await s.photo.GET(req(LEGACY, { qs: `url=${encodeURIComponent(url)}` }))).status).toBe(403);
    expect((await (await s.sync.GET(req(PHRASE, { qs: "probe=1" }))).json()).owner).toBe(ACCOUNT);
    const held = await dump();
    for (const secret of [ACCOUNT, PHRASE, PHONE]) expect(held).not.toContain(secret);
  });

  it("folds in what an earlier version writes while both are running, newest edit first", async () => {
    await seedOldVersion();
    const s = await upgraded();
    await s.sync.POST(req(ACCOUNT, { body: { places: [place("a", { name: "newer" }, "2026-03-01T00:00:00.000Z")] } }));
    await pg.query(`insert into owners (owner, phone) values ($1, $2)`, [ACCOUNT, PHONE]);
    await oldWrite(ACCOUNT, "a", { name: "stale", photos: [] }, "2026-02-01T00:00:00Z");
    await oldWrite(ACCOUNT, "late", { name: "late", photos: [] });
    const after = await pull(s, ACCOUNT);
    expect(ids(after)).toEqual(["a", "b", "late"]);
    expect(after.places.find((p) => p.id === "a")!.data.name).toBe("newer");
    expect(await dump()).not.toContain(ACCOUNT);
  });

  it("turns away a write that looked the library up just before it moved", async () => {
    await seedOldVersion();
    await serve({ secret: SECRET });
    const step1 = await import("./sync/db");
    const looked = await step1.openLibrary(ACCOUNT);
    expect(looked.id).toBe(ACCOUNT);
    await pull(await upgraded(), ACCOUNT);
    await expect(step1.pushPlaces(looked, [place("late")])).rejects.toThrow();
    expect(await dump()).not.toContain(ACCOUNT);
  });

  it("changes only photo addresses in what it moves", async () => {
    const link = `https://example.com/${"c".repeat(64)}/page`;
    await oldWrite(ACCOUNT, "a", { name: "a", notes: link, photos: [] });
    const after = await pull(await upgraded(), ACCOUNT);
    expect(after.places[0].data).toMatchObject({ notes: link });
  });

  it.each([["missing", undefined], ["different", "another-secret-".repeat(4)]])(
    "stops, rather than showing an empty map, when the secret is %s",
    async (_, secret) => {
      await seedOldVersion();
      await pull(await upgraded(), ACCOUNT);
      const before = await dump();
      const s = await serve({ secret, upgrade: false });
      expect((await s.sync.GET(req(ACCOUNT))).status).toBe(500);
      expect((await s.sync.POST(req(ACCOUNT, { body: { places: [place("z")] } }))).status).toBe(500);
      await expect(s.pub.getPublicLibrary()).rejects.toThrow();
      const data = (d: string) => d.split("\n").filter((l) => !l.startsWith("rate_limit"));
      expect(data(await dump())).toEqual(data(before));
    }
  );
});

describe("guessing", () => {
  const wrong = (n: number) => sha(`guess ${n}`);
  const spend = async (s: Server) => {
    for (let i = 0; i < 20; i++) expect((await s.sync.GET(req(wrong(i), { qs: "probe=1" }))).status).toBe(200);
  };

  it("refuses the right key too once the budget is spent, on every route that would confirm it", async () => {
    await seedOldVersion();
    const s = await upgraded();
    await spend(s);
    const image = { id: "p1", dataUrl: "data:image/png;base64,AAAA" };
    const answers = {
      probe: await s.sync.GET(req(ACCOUNT, { qs: "probe=1" })),
      alt: await s.sync.GET(req(wrong(1), { qs: `probe=1&alt=${ACCOUNT}` })),
      altHeader: await s.sync.GET(req(wrong(1), { qs: "probe=1", alt: ACCOUNT })),
      pull: await s.sync.GET(req(ACCOUNT)),
      push: await s.sync.POST(req(ACCOUNT, { body: {} })),
      photo: await s.photo.POST(req(ACCOUNT, { body: image })),
      photoRead: await s.photo.GET(req(ACCOUNT, { qs: `url=${encodeURIComponent(`${HOST}${(await import("./loginKeys")).libraryId(ACCOUNT)}/none`)}` })),
      me: await s.me.GET(req(SITE)),
      swiggy: await s.swiggy.swiggyGate(req(SITE), "t"),
      remove: await s.account.DELETE(req(ACCOUNT, { method: "DELETE" })),
    };
    for (const [route, res] of Object.entries(answers)) expect([route, res?.status]).toEqual([route, 429]);
    expect(await dump()).toContain('"name": "a"');
    // The owner's separate paid pool must not answer for the key either.
    await pg.query(`update rate_limit set count = 1000 where bucket like 'paid:%'`);
    await s.paid.paidGate(req(SITE), "ask");
    expect(await dump()).not.toContain("paid:ask:owner");
    // Someone else is unaffected.
    expect((await s.sync.GET(req(ACCOUNT, { ip: "2.2.2.2" }))).status).toBe(200);
  });

  it("lets accounts browse Swiggy within a limit, but not renew its sign-in", async () => {
    await seedOldVersion();
    const s = await upgraded();
    const gate = s.swiggy.swiggyGate;
    expect(await gate(req(ACCOUNT), "swiggy/search", "account")).toBeNull();
    expect((await gate(req(ACCOUNT), "swiggy/renew"))?.status).toBe(403);
    expect((await gate(req(wrong(1)), "swiggy/search", "account"))?.status).toBe(403);
    expect((await gate(new Request("https://app.test/api"), "swiggy/search", "account"))?.status).toBe(403);
    expect(await gate(req(SITE), "swiggy/renew")).toBeNull();
    await pg.query(`update rate_limit set count = 1000 where bucket like 'swiggy:account:%'`);
    expect((await gate(req(ACCOUNT), "swiggy/search", "account"))?.status).toBe(429);
    expect(await gate(req(SITE), "swiggy/search", "account")).toBeNull();
  });

  it("counts a burst of guesses before looking any of them up", async () => {
    await seedOldVersion();
    const s = await upgraded();
    const answers = await Promise.all(Array.from({ length: 60 }, (_, i) => s.sync.GET(req(wrong(i), { qs: "probe=1" }))));
    expect(answers.filter((r) => r.status === 200)).toHaveLength(20);
  });

  it("does not let refused requests use up the place of a real key being checked", async () => {
    await seedOldVersion();
    await upgraded();
    const { reserveGuess } = await import("./keyGuess");
    for (let i = 0; i < 19; i++) await reserveGuess(req(wrong(i)), wrong(i));
    const real = await reserveGuess(req(ACCOUNT), ACCOUNT);
    expect((await reserveGuess(req(wrong(50)), wrong(50))).ok).toBe(false);
    await real.real();
    expect((await reserveGuess(req(ACCOUNT), ACCOUNT)).ok).toBe(true);
  });

  it("spends nothing on ordinary syncing", async () => {
    await seedOldVersion();
    const s = await upgraded();
    for (let i = 0; i < 30; i++) {
      expect((await s.sync.GET(req(ACCOUNT, { qs: "revision=0" }))).status).toBe(200);
      expect((await s.sync.POST(req(ACCOUNT, { body: {} }))).status).toBe(200);
      expect((await s.me.GET(req(ACCOUNT))).status).toBe(200);
    }
    await spend(s); // all twenty are still there
  });

  it("lets a device that has synced before carry on, for its own key only", async () => {
    await seedOldVersion();
    const s = await upgraded();
    const cookie = (await s.sync.GET(req(ACCOUNT))).headers.get("set-cookie")!;
    expect(cookie).toMatch(/HttpOnly; Secure; SameSite=Strict/);
    expect(cookie).not.toContain(ACCOUNT);
    const sent = cookie.split(";")[0];
    await spend(s);
    expect((await s.sync.GET(req(ACCOUNT, { cookie: sent }))).status).toBe(200);
    expect((await s.sync.POST(req(ACCOUNT, { cookie: sent, body: {} }))).status).toBe(200);
    expect((await s.sync.GET(req(LEGACY, { cookie: sent }))).status).toBe(429);
    expect((await s.sync.GET(req(ACCOUNT, { cookie: sent, qs: `probe=1&alt=${LEGACY}` }))).status).toBe(429);
  });

  it("charges for a guess sent alongside a key that is real", async () => {
    await seedOldVersion();
    const s = await upgraded();
    for (let i = 0; i < 20; i++) await s.sync.GET(req(ACCOUNT, { qs: `probe=1&alt=${wrong(i)}` }));
    expect((await s.sync.GET(req(ACCOUNT, { qs: `probe=1&alt=${LEGACY}` }))).status).toBe(429);
  });

  it("charges for a push refused by the new-library cap, which would tell a real key from a wrong one", async () => {
    await seedOldVersion();
    const s = await upgraded();
    for (let i = 0; i < 20; i++) await s.sync.POST(req(wrong(i), { body: {} }));
    expect((await s.sync.POST(req(ACCOUNT, { body: {} }))).status).toBe(429);
  });
});

describe("deleting an account", () => {
  const remove = (s: Server, bearer = ACCOUNT) => s.account.DELETE(req(bearer, { method: "DELETE" }));

  it("is not offered until the upgrade is on", async () => {
    await seedOldVersion();
    expect((await remove(await serve({ secret: SECRET }))).status).toBe(503);
  });

  it("removes everything, and nobody else's", async () => {
    await seedOldVersion();
    blobs.paths.add(`${ACCOUNT}/ph2`);
    const s = await upgraded();
    await s.photo.POST(req(ACCOUNT, { body: { id: "p9", dataUrl: "data:image/png;base64,AAAA" } }));
    expect((await remove(s)).status).toBe(200);

    expect([...blobs.paths]).toEqual([`${SITE}/ph1`]);
    const left = await dump();
    const { libraryId } = await import("./loginKeys");
    const lines = left.split("\n").filter((l) => l.includes(ACCOUNT) || l.includes(libraryId(ACCOUNT)));
    expect(lines).toEqual([expect.stringMatching(/^deleted_accounts \{"id":"k1_/)]);
    expect(left).not.toMatch(/^owner_alias/m);
    expect(ids(await pull(s, LEGACY))).toEqual(["old"]);
    expect(ids(await pull(s, SITE))).toEqual(["s"]);
    expect((await (await s.sync.GET(req(PHRASE, { qs: "probe=1" }))).json()).exists).toBe(false);
    expect((await remove(s)).status).toBe(200); // asked twice
  });

  it("is not undone by another device still signed in, but allows signing up again", async () => {
    await seedOldVersion();
    const s = await upgraded();
    await remove(s);
    expect((await s.sync.GET(req(ACCOUNT))).status).toBe(410);
    expect((await s.sync.POST(req(ACCOUNT, { body: { places: [place("back")] } }))).status).toBe(410);
    expect((await s.photo.POST(req(ACCOUNT, { body: { id: "p", dataUrl: "data:image/png;base64,AAAA" } }))).status).toBe(403);
    // Nor by a row an earlier version wrote meanwhile.
    await oldWrite(ACCOUNT, "stray", { name: "stray", photos: [] });
    await pull(await upgraded(), LEGACY);
    expect(await dump()).not.toContain("stray");

    expect((await s.sync.POST(req(ACCOUNT, { body: { create: true, places: [place("fresh")] } }))).status).toBe(200);
    expect(ids(await pull(s, ACCOUNT))).toEqual(["fresh"]);
  });

  it("shows a device that was away everything in an account made again with the same login", async () => {
    await seedOldVersion();
    const s = await upgraded();
    const before = await pull(s, ACCOUNT);
    await remove(s);
    await s.sync.POST(req(ACCOUNT, { body: { create: true, places: [place("fresh")] } }));
    expect(ids(await pull(s, ACCOUNT, `revision=${before.cursor}`))).toEqual(["fresh"]);
  });

  it("asks for another try when the last photo sweep fails, and the retry finishes it", async () => {
    await seedOldVersion();
    const s = await upgraded();
    const { libraryId } = await import("./loginKeys");
    let once = true;
    blobs.onDelete = async () => {
      if (!once) return;
      once = false;
      blobs.paths.add(`${libraryId(ACCOUNT)}/late`);
      blobs.failing = true;
    };
    expect((await remove(s)).status).toBe(500);
    blobs.failing = false;
    expect((await remove(s)).status).toBe(200);
    expect([...blobs.paths]).toEqual([`${SITE}/ph1`]);
  });

  it("refuses a push that was already past the door when the account went", async () => {
    await seedOldVersion();
    await upgraded();
    const db = await import("./sync/db");
    const library = await db.openLibrary(ACCOUNT);
    await db.eraseLibrary(ACCOUNT);
    await expect(db.pushPlaces(library, [place("late")])).rejects.toThrow();
    await expect(db.registerOwner(library, PHONE)).rejects.toThrow();
    await expect(db.registerAlias(PHRASE, library)).rejects.toThrow();
    await expect(db.accountForUploadedPhoto(library, "p", 1)).rejects.toThrow();
    await expect(db.pushTags(library.id, [{ ns: "vibe", vals: ["x"], updated_at: "2026-01-01T00:00:00Z" }])).rejects.toThrow();
  });

  it("leaves the account whole when the photos cannot be removed", async () => {
    await seedOldVersion();
    const s = await upgraded();
    blobs.failing = true;
    expect((await remove(s)).status).toBe(500);
    expect(ids(await pull(s, ACCOUNT))).toEqual(["a", "b"]);
  });

  it("removes a photo that lands while the account is going", async () => {
    await seedOldVersion();
    const s = await upgraded();
    const { libraryId } = await import("./loginKeys");
    let once = true;
    blobs.onDelete = async () => {
      if (once) blobs.paths.add(`${libraryId(ACCOUNT)}/late`);
      once = false;
    };
    expect((await remove(s)).status).toBe(200);
    expect([...blobs.paths]).toEqual([`${SITE}/ph1`]);
  });

  it("does nothing for a key that opens nothing", async () => {
    await seedOldVersion();
    const s = await upgraded();
    expect((await remove(s, sha("nobody"))).status).toBe(404);
    expect(blobs.paths.size).toBe(2);
  });
});

it("confirms a recovery phrase only for the library it opens", async () => {
  const s = await upgraded();
  const register = (bearer: string, alias: string) => s.sync.POST(req(bearer, {
    body: { connect: true, create: true, phone: PHONE, alias, places: [] },
  }));
  const first = await register(ACCOUNT, PHRASE);
  expect.soft(await first.json()).toMatchObject({ ok: true, recoveryConfirmed: true });
  const retry = await register(ACCOUNT, PHRASE);
  expect.soft(await retry.json()).toMatchObject({ ok: true, recoveryConfirmed: true });
  const other = await register(sha("other-map"), PHRASE);
  expect(other.status).toBe(409);
});

it("confirms sign-in against an existing library", async () => {
  const s = await upgraded();
  const response = await s.sync.POST(req(ACCOUNT, { body: { connect: true, create: false, places: [] } }));
  expect(response.status).toBe(404);
});

it("keeps photo bytes when record updates arrive together", async () => {
  const s = await upgraded();
  const db = await import("./sync/db");
  const library = await db.openLibrary(ACCOUNT);
  const photo = { id: "ph", source: "mine" };
  const first = place("visit", { photos: [{ ...photo, dataUrl: "data:image/jpeg;base64,YQ==" }] });
  const later = place("visit", { photos: [{ ...photo, dataUrl: "" }] }, "2026-01-02T00:00:00.000Z");
  await Promise.all([db.pushPlaces(library, [first]), db.pushPlaces(library, [later])]);
  const [saved] = await db.pullPlaces(library, null);
  expect(saved.data).toMatchObject({ photos: [{ dataUrl: "data:image/jpeg;base64,YQ==" }] });
  expect((await pull(s, ACCOUNT)).places).toHaveLength(1);
});
