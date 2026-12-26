import { crossOrigin, forbidden, unauthorized, ownerFrom, ownerTag, logEvent } from "@/lib/api-guard";
import { reserveGuess } from "@/lib/keyGuess";
import { forgetDevice, rememberDevice } from "@/lib/loginKeys";
import { rateLimit, clientIp, tooMany } from "@/lib/ratelimit";
import { LIMITS, placeCount } from "@/lib/quota";
import {
  ensureSchema,
  pullPlaces,
  pullTags,
  photoRemovalState,
  pushPlaces,
  pushTags,
  syncConfigured,
  countLive,
  latestUpdate,
  existingIds,
  openLibrary,
  allowAgain,
  registerOwner,
  registerAlias,
  resolveAlias,
  type PlaceRow,
  type TagRow,
} from "@/lib/sync/db";

// Cross-device sync (records only; photo bytes go through /api/photo).
//
// Auth is a capability: the client computes sha256 of a secret — a recovery
// phrase, or a phone-and-password account — and sends it as
// `Authorization: Bearer <64-hex>`. That hash opens the library; what the
// database files it under is worked out from it (lib/loginKeys.ts). The secret
// itself never leaves the device.
//
//   GET  /api/sync?since=<iso>        → { places, tags } changed since `since`
//   GET  /api/sync?probe=1            → { exists, places, updatedAt } — NO records
//        [X-Alt-Key: hex]
//   POST /api/sync                    → upsert { places, tags }, last-write-wins
//
// ---- the two budgets -------------------------------------------------------
// A correct hash yields the whole library, so guessing is the attack and the
// number of guesses per hour is the whole defence. Rather than throttle everyone
// to guessing speed, requests are counted twice:
//
//   BUSY   — every call, per address. Stops one client hammering the database.
//   MISS   — only calls whose owner key names NO library, per address. This is
//            the guessing budget, and it is small. It is held before the lookup
//            and handed back when the key is real (lib/keyGuess.ts), so once it
//            is spent a right guess is refused like a wrong one.
//
// The asymmetry is the point: a real user's key exists, so they never use up a
// MISS; a dictionary run uses nothing else. A device that has synced before is
// let past the MISS budget altogether.
//
// "Names no library" is `openLibrary`'s answer, NOT "returned no rows". Those
// came apart in three ways that all punished honest users: a brand-new library has no
// places, a library whose places were all deleted has none either, and a
// cursored pull with nothing new returns an empty array every time. All three
// used to be charged as guesses; the first two were also told their own key
// opened nothing.
const BUSY = { limit: 600, windowSec: 3600 };
// (MISS itself lives in lib/keyGuess.ts: other routes spend from it too.)
//
// New libraries one address may create in a day. Existing ones never count.
const NEW_LIBRARY = { limit: 10, windowSec: 86400 };

async function busyResponse(request: Request): Promise<Response | null> {
  const r = await rateLimit(`sync:busy:${clientIp(request)}`, BUSY.limit, BUSY.windowSec);
  if (!r.ok) logEvent("sync", "rate_limited", { budget: "busy", count: r.count, limit: r.limit });
  return r.ok ? null : tooMany(r);
}

// The library was deleted, from this device or another. The device keeps its
// own copy of the places and stops syncing.
function deletedAccount(): Response {
  return Response.json({ error: "account_deleted" }, { status: 410, headers: forgetDevice() });
}

const HEX64 = /^[0-9a-f]{64}$/;

export async function GET(request: Request) {
  if (crossOrigin(request)) return forbidden();
  if (!syncConfigured) return Response.json({ error: "sync_disabled" }, { status: 503 });
  const busy = await busyResponse(request);
  if (busy) return busy;

  const own = ownerFrom(request);
  if (!own) return unauthorized();

  const params = new URL(request.url).searchParams;

  // ---- probe ---------------------------------------------------------------
  // What the connect screen asks before it commits a device to a key: does this
  // open something, and how big is it. Counts only — no names, no records — so
  // it answers the question without being a way to read a library you could not
  // already read.
  //
  // `alt` carries a SECOND candidate key, which exists because a typed phrase
  // has two possible hashes (canonical and pre-normalisation legacy). Testing
  // both in one request means one guessing charge per attempt instead of two —
  // otherwise the users the legacy fallback was written for would burn the
  // budget twice per try and get locked out by their own recovery path.
  if (params.get("probe")) {
    const alt = request.headers.get("x-alt-key") ?? params.get("alt"); // the address: tabs open since before
    const candidates = [own, ...(alt && HEX64.test(alt) && alt !== own ? [alt] : [])];
    // The device cookie vouches for one key, so it cannot cover a second.
    const guess = await reserveGuess(request, own, { trustDevice: candidates.length === 1 });
    if (guess.refusal) return guess.refusal;
    try {
      await ensureSchema();
      // A candidate is either an owner key itself, or a recovery phrase's hash
      // that points at one. Resolving the alias here is what lets someone who
      // has forgotten their password get back into the map their phone and
      // password used to open.
      const found = await Promise.all(
        candidates.map(async (c) => {
          const aliased = await resolveAlias(c);
          const real = aliased ?? c;
          return openLibrary(real);
        })
      );
      const hits = found.filter((f) => f.exists);

      // Every key asked about has to be real. A caller's own library sent
      // alongside a guess must not make the guess free.
      if (hits.length === candidates.length) await guess.real();
      if (!hits.length) {
        logEvent("sync", "probe", { owner: ownerTag(own), exists: false });
        return Response.json({ exists: false, owner: own, places: 0, updatedAt: null, ambiguous: false });
      }

      // Both candidates real means two different libraries answer to one typed
      // phrase. Prefer the LAST one — `alt` is the legacy hash, and a legacy
      // library can only have been made before this change, which is exactly
      // who is typing an old-format phrase. `ambiguous` travels so the UI can
      // say so rather than quietly picking for them.
      const { id, bearer: chosen } = hits[hits.length - 1]!;
      const [places, updatedAt] = await Promise.all([countLive(id), latestUpdate(id)]);
      logEvent("sync", "probe", { owner: ownerTag(chosen), exists: true, places, ambiguous: hits.length > 1 });
      return Response.json({ exists: true, owner: chosen, places, updatedAt, ambiguous: hits.length > 1 });
    } catch {
      return Response.json({ error: "probe_failed" }, { status: 500 });
    }
  }

  const since = params.get("since");
  const revision = params.get("revision");
  if (revision !== null && !/^\d{1,18}$/.test(revision)) {
    return Response.json({ error: "invalid_revision" }, { status: 400 });
  }
  const guess = await reserveGuess(request, own);
  if (guess.refusal) return guess.refusal;
  try {
    await ensureSchema();
    const library = await openLibrary(own);
    // A guess costs only when the KEY names nothing — checked, not inferred
    // from an empty result, and checked on the cursored path too. Inferring it
    // let a guesser skip the budget entirely by passing `?since=1970-…`.
    if (library.exists || library.deleted) await guess.real();
    if (library.deleted) return deletedAccount();
    const [places, tags, photos] = await Promise.all([
      pullPlaces(library, since, revision), pullTags(library.id, since), photoRemovalState(library),
    ]);
    const cursor = places.reduce((max, row) => row.revision && BigInt(row.revision) > BigInt(max) ? row.revision : max, revision ?? "0");
    return Response.json({ places, tags, cursor, photos }, { headers: library.exists ? rememberDevice(request, own) : {} });
  } catch {
    logEvent("sync", "pull_failed", { owner: ownerTag(own) });
    return Response.json({ error: "pull_failed" }, { status: 500 });
  }
}

export async function POST(request: Request) {
  if (crossOrigin(request)) return forbidden();
  if (!syncConfigured) return Response.json({ error: "sync_disabled" }, { status: 503 });
  const busy = await busyResponse(request);
  if (busy) return busy;

  const own = ownerFrom(request);
  if (!own) return unauthorized();

  // Cheap rejection before the body is buffered. Vercel's own request ceiling is
  // ~4.5 MB, so anything above that never arrives here anyway — this number sits
  // under it so the app's error is the one the client sees, not the platform's.
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (declared > LIMITS.syncBodyBytes) {
    logEvent("sync", "body_too_large", { owner: ownerTag(own), bytes: declared });
    return Response.json({ error: "payload_too_large", limit: LIMITS.syncBodyBytes }, { status: 413 });
  }

  let body: { places?: PlaceRow[]; tags?: TagRow[]; phone?: string; alias?: string; create?: boolean; connect?: boolean };
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "bad_request" }, { status: 400 });
  }
  const places = Array.isArray(body.places) ? body.places : [];
  const tags = Array.isArray(body.tags) ? body.tags : [];
  // Ten digits or nothing. Anything else is not written rather than stored
  // half-parsed, so the column only ever holds something dialable.
  const phone = typeof body.phone === "string" && /^\d{10}$/.test(body.phone) ? body.phone : null;
  const alias = typeof body.alias === "string" && HEX64.test(body.alias) ? body.alias : null;

  if (places.length > LIMITS.rowsPerPush || tags.length > LIMITS.rowsPerPush) {
    logEvent("sync", "batch_too_large", { owner: ownerTag(own), places: places.length, tags: tags.length });
    return Response.json({ error: "batch_too_large", limit: LIMITS.rowsPerPush }, { status: 413 });
  }

  const guess = await reserveGuess(request, own);
  if (guess.refusal) return guess.refusal;
  try {
    await ensureSchema();

    let library = await openLibrary(own);
    // Only a person signing up again may reuse a deleted login. Any other push
    // is a device that has not heard about the deletion yet.
    if (library.deleted && body.create !== true) {
      await guess.real();
      return deletedAccount();
    }
    if (!library.exists) {
      if (body.connect === true && body.create !== true) {
        return Response.json({ error: "library_not_found" }, { status: 404 });
      }
      const fresh = await rateLimit(`sync:new:${clientIp(request)}`, NEW_LIBRARY.limit, NEW_LIBRARY.windowSec);
      if (!fresh.ok) {
        logEvent("sync", "rate_limited", { budget: "new_library", count: fresh.count, limit: fresh.limit });
        return tooMany(fresh);
      }
      if (library.deleted) {
        await allowAgain(own);
        library = await openLibrary(own);
      }
    } else {
      // Only for a key that was real when it arrived. Making a library stays
      // counted, or the cap on new ones would tell a real key from a wrong one.
      await guess.real();
    }

    // A push is what makes an owner real — including an empty one, which is how
    // a device registers a brand-new library before it holds anything.
    await registerOwner(library, phone);
    // The recovery phrase minted at sign-up, pointed at this owner. Registered
    // on the push rather than a route of its own so it lands in the same call
    // that creates the library, and never before it exists.
    if (alias && alias !== own) await registerAlias(alias, library);
    const recoveryConfirmed = body.connect === true && alias
      ? alias !== own && await resolveAlias(alias) === own
      : false;
    if (body.connect === true && alias && !recoveryConfirmed) {
      return Response.json({ error: "recovery_conflict" }, { status: 409 });
    }

    // Count only genuinely NEW places against the ceiling, and net off the
    // deletes in the same batch. Editing or deleting at the limit has to stay
    // possible: refusing a batch that removes one place and adds another would
    // block the very action that gets someone back under it.
    const incoming = places.filter((p) => !p.deleted_at).map((p) => p.id);
    if (incoming.length) {
      const known = await existingIds(library.id, incoming);
      const fresh = incoming.filter((id) => !known.has(id)).length;
      if (fresh > 0) {
        const removals = places.filter((p) => p.deleted_at).length;
        const live = await placeCount(library.id);
        if (live + fresh - removals > LIMITS.placesPerOwner) {
          logEvent("sync", "quota_places", { owner: ownerTag(own), live, fresh, removals, limit: LIMITS.placesPerOwner });
          return Response.json({ error: "quota_exceeded", limit: LIMITS.placesPerOwner, used: live }, { status: 507 });
        }
      }
    }

    await Promise.all([pushPlaces(library, places), pushTags(library.id, tags)]);
    logEvent("sync", "push", { owner: ownerTag(own), places: places.length, tags: tags.length });
    return Response.json({
      ok: true,
      ...(body.connect === true ? { connected: true, recoveryConfirmed } : {}),
    }, { headers: rememberDevice(request, own) });
  } catch {
    logEvent("sync", "push_failed", { owner: ownerTag(own) });
    return Response.json({ error: "push_failed" }, { status: 500 });
  }
}
