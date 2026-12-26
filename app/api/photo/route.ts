import { del, put } from "@vercel/blob";
import { crossOrigin, forbidden, unauthorized, ownerFrom, ownerTag, logEvent } from "@/lib/api-guard";
import { reserveGuess } from "@/lib/keyGuess";
import { libraryId, loginKeysConfigured, ownsPhotoPath } from "@/lib/loginKeys";
import { rateLimit, clientIp, tooMany } from "@/lib/ratelimit";
import { LIMITS, photoQuota } from "@/lib/quota";
import { photoBlobPutOptions } from "@/lib/photoBlob";
import { PHOTO_REMOVALS_PER_REQUEST, validPhotoId, validPhotoRemoval } from "@/lib/photoRemovals";
import {
  acceptPhotoRemovals, accountForUploadedPhoto, ensureSchema, finishPhotoDeletes, openLibrary,
  pendingPhotoDeletes, photoRetired, type Library,
} from "@/lib/sync/db";

// Photo bytes for cross-device sync. The Blob store is PRIVATE, so bytes are
// never publicly reachable — uploads and reads both go through here, gated by
// the same bearer as /api/sync. Blobs are pathed `<library id>/<photoId>`
// (`<bearer>/<photoId>` for older ones) so a caller can only touch its own
// library's photos.
//
// Uploads are the expensive direction — they are the only route in the app that
// writes bytes Keerthan is billed to store, and they used to have no size cap,
// no per-owner ceiling and no throttle. All three are here now; see lib/quota.

const TOKEN = process.env.BLOB_READ_WRITE_TOKEN;

// Photo writes are usually a handful at a time.
const UPLOAD = { limit: 120, windowSec: 3600 };
const READ = { limit: 600, windowSec: 3600 };

// POST { id, dataUrl:"data:<type>;base64,<...>" } → { url }
export async function POST(request: Request) {
  if (crossOrigin(request)) return forbidden();
  if (!TOKEN) return Response.json({ error: "blob_disabled" }, { status: 503 });

  const own = ownerFrom(request);
  if (!own) return unauthorized();

  const limited = await rateLimit(`photo:up:${clientIp(request)}`, UPLOAD.limit, UPLOAD.windowSec);
  if (!limited.ok) {
    logEvent("photo", "rate_limited", { owner: ownerTag(own), count: limited.count, limit: limited.limit });
    return tooMany(limited);
  }

  // Storage is for libraries that exist. Any 64-hex string has the shape of a
  // key, and records always sync before photos do, so a real device is already
  // registered by the time it gets here.
  const guess = await reserveGuess(request, own);
  if (guess.refusal) return guess.refusal;
  let library: Library;
  try {
    await ensureSchema();
    library = await openLibrary(own);
    if (library.exists) await guess.real();
    else {
      logEvent("photo", "unknown_library", { owner: ownerTag(own) });
      return forbidden();
    }
  } catch {
    logEvent("photo", "owner_check_failed", { owner: ownerTag(own) });
    return Response.json({ error: "upload_failed" }, { status: 500 });
  }

  // base64 inflates by 4/3, so the encoded body is bigger than the stored image.
  // Checking the declared length first keeps an oversized upload from being
  // buffered and decoded before it is rejected.
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (declared > Math.ceil(LIMITS.photoBytes * 1.4)) {
    logEvent("photo", "body_too_large", { owner: ownerTag(own), bytes: declared });
    return Response.json({ error: "photo_too_large", limit: LIMITS.photoBytes }, { status: 413 });
  }

  let body: { id?: string; dataUrl?: string };
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "bad_request" }, { status: 400 });
  }
  const id = body.id ?? "";
  const m = /^data:([^;,]+);base64,(.+)$/.exec(body.dataUrl ?? "");
  if (!validPhotoId(id) || !m) return Response.json({ error: "bad_request" }, { status: 400 });

  // Only real image types get stored. Without this the route would happily hold
  // arbitrary bytes under an image content-type of the caller's choosing.
  if (!/^image\/(jpeg|png|webp|gif|heic|heif|avif)$/i.test(m[1])) {
    logEvent("photo", "bad_type", { owner: ownerTag(own), type: m[1].slice(0, 40) });
    return Response.json({ error: "bad_type" }, { status: 415 });
  }

  const bytes = Buffer.from(m[2], "base64");
  if (bytes.byteLength > LIMITS.photoBytes) {
    logEvent("photo", "too_large", { owner: ownerTag(own), bytes: bytes.byteLength });
    return Response.json({ error: "photo_too_large", limit: LIMITS.photoBytes }, { status: 413 });
  }

  try {
    if (await photoRetired(library, id)) return Response.json({ error: "photo_removed" }, { status: 409 });
    const quota = await photoQuota(library.id, id, bytes.byteLength);
    if (!quota.ok) {
      logEvent("photo", "quota_bytes", { owner: ownerTag(own), used: quota.used, limit: quota.limit });
      return Response.json({ error: "quota_exceeded", used: quota.used, limit: quota.limit }, { status: 507 });
    }

    const res = await put(`${library.id}/${id}`, bytes, photoBlobPutOptions(TOKEN, m[1]));

    // Deleted while this was uploading: the bytes must not outlive the library.
    // If that cannot be checked, the upload still counts as done.
    const after = await openLibrary(own).catch(() => null);
    if (after?.deleted) {
      await del(res.url, { token: TOKEN });
      return forbidden();
    }

    // Account only for completed uploads, under the same fence as removals.
    try {
      if (!await accountForUploadedPhoto(after ?? library, id, bytes.byteLength)) {
        return Response.json({ error: "photo_removed" }, { status: 409 });
      }
    } catch (err) {
      logEvent("photo", "usage_write_failed", { owner: ownerTag(own), bytes: bytes.byteLength, err: String(err).slice(0, 120) });
    }

    logEvent("photo", "stored", { owner: ownerTag(own), bytes: bytes.byteLength });
    return Response.json({ url: res.url });
  } catch {
    logEvent("photo", "upload_failed", { owner: ownerTag(own) });
    return Response.json({ error: "upload_failed" }, { status: 500 });
  }
}

export async function DELETE(request: Request) {
  if (crossOrigin(request)) return forbidden();
  if (!TOKEN) return Response.json({ error: "blob_disabled" }, { status: 503 });
  const own = ownerFrom(request);
  if (!own) return unauthorized();
  const limited = await rateLimit(`photo:remove:${clientIp(request)}`, UPLOAD.limit, UPLOAD.windowSec);
  if (!limited.ok) return tooMany(limited);

  const body = await request.json().catch(() => null);
  if (!Array.isArray(body?.removals) || body.removals.length > PHOTO_REMOVALS_PER_REQUEST ||
      !body.removals.every(validPhotoRemoval)) {
    return Response.json({ error: "bad_request" }, { status: 400 });
  }
  const guess = await reserveGuess(request, own);
  if (guess.refusal) return guess.refusal;
  try {
    await ensureSchema();
    const library = await openLibrary(own);
    if (!library.exists) return forbidden();
    await guess.real();

    const accepted = await acceptPhotoRemovals(library, body.removals);
    const files = await pendingPhotoDeletes(library);
    if (files.length) {
      const prefixes = loginKeysConfigured() ? [own, libraryId(own)] : [own];
      const paths = files.flatMap(({ photo_id }) =>
        validPhotoId(photo_id) ? prefixes.map((prefix) => `${prefix}/${photo_id}`) : []);
      if (paths.length) await del(paths, { token: TOKEN, abortSignal: AbortSignal.timeout(8000) });
      await finishPhotoDeletes(library, files);
    }
    return Response.json({ accepted });
  } catch {
    logEvent("photo", "removal_failed", { owner: ownerTag(own) });
    return Response.json({ error: "removal_failed" }, { status: 503 });
  }
}

// GET ?id=<photoId>, X-Photo-Url: <blobUrl> → the photo bytes (proxied; caller must own the path)
export async function GET(request: Request) {
  if (crossOrigin(request)) return forbidden();
  if (!TOKEN) return Response.json({ error: "blob_disabled" }, { status: 503 });

  const own = ownerFrom(request);
  if (!own) return unauthorized();

  const limited = await rateLimit(`photo:get:${clientIp(request)}`, READ.limit, READ.windowSec);
  if (!limited.ok) return tooMany(limited);

  // The address form is for tabs open since before the link moved to a header.
  const url = request.headers.get("x-photo-url") ?? new URL(request.url).searchParams.get("url") ?? "";
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return Response.json({ error: "bad_request" }, { status: 400 });
  }

  // The HOST has to be checked before the path, and this is not a nicety.
  //
  // The line below sends BLOB_READ_WRITE_TOKEN as a bearer to whatever `url`
  // names. Without a host check, `?url=https://attacker.example/<your-own-key>/x`
  // satisfies the path test — the attacker writes the path — and the route
  // hands a token with read AND write access to the whole blob store straight
  // to their server. Any signed-in caller could do it, including a stranger
  // with a library of their own.
  if (target.protocol !== "https:" || !/(^|\.)blob\.vercel-storage\.com$/.test(target.hostname)) {
    logEvent("photo", "foreign_host", { owner: ownerTag(own), host: target.hostname.slice(0, 60) });
    return forbidden();
  }
  const guess = await reserveGuess(request, own);
  if (guess.refusal) return guess.refusal;
  if (!ownsPhotoPath(target.pathname, own)) return forbidden(); // only your own library's blobs
  await guess.real();

  try {
    const r = await fetch(target, { headers: { Authorization: `Bearer ${TOKEN}` } });
    if (!r.ok) return Response.json({ error: "not_found" }, { status: r.status });
    return new Response(r.body, {
      headers: {
        "Content-Type": r.headers.get("content-type") ?? "application/octet-stream",
        "Cache-Control": "private, max-age=31536000, immutable",
      },
    });
  } catch {
    return Response.json({ error: "fetch_failed" }, { status: 500 });
  }
}
