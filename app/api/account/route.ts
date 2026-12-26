import { del, list } from "@vercel/blob";
import { crossOrigin, forbidden, logEvent, ownerFrom, ownerTag, unauthorized } from "@/lib/api-guard";
import { reserveGuess } from "@/lib/keyGuess";
import { forgetDevice, libraryId, upgradeOn } from "@/lib/loginKeys";
import { clientIp, rateLimit, tooMany } from "@/lib/ratelimit";
import { ensureSchema, eraseLibrary, openLibrary, syncConfigured } from "@/lib/sync/db";

// DELETE /api/account → removes everything the server holds for one library:
// stored photos, places, tags, recovery entries, usage counts and the account
// row. What stays is the library's id in deleted_accounts, so another device
// that is still signed in cannot put it all back by syncing.
//
// Photos go first. If they cannot be removed the account is left as it was and
// the person can try again; the other way round they would be stranded, with no
// library left to ask for them.

const TOKEN = process.env.BLOB_READ_WRITE_TOKEN;

async function deletePhotos(bearer: string): Promise<void> {
  for (const prefix of [`${libraryId(bearer)}/`, `${bearer}/`]) {
    let cursor: string | undefined;
    do {
      const page = await list({ prefix, cursor, token: TOKEN });
      if (page.blobs.length) await del(page.blobs.map((b) => b.url), { token: TOKEN });
      cursor = page.hasMore ? page.cursor : undefined;
    } while (cursor);
  }
}

export async function DELETE(request: Request) {
  if (crossOrigin(request)) return forbidden();
  // Not before the upgrade: a version from before it would still be answering,
  // and does not know that a deleted account must stay deleted.
  if (!syncConfigured || !TOKEN || !upgradeOn()) return Response.json({ error: "delete_unavailable" }, { status: 503 });

  const own = ownerFrom(request);
  if (!own) return unauthorized();
  const limited = await rateLimit(`account:del:${clientIp(request)}`, 10, 3600);
  if (!limited.ok) return tooMany(limited);
  const guess = await reserveGuess(request, own);
  if (guess.refusal) return guess.refusal;

  try {
    await ensureSchema();
    const library = await openLibrary(own);
    // Already deleted counts as done, so a retry after a lost answer succeeds.
    if (!library.exists && !library.deleted) return Response.json({ error: "not_found" }, { status: 404 });
    await guess.real();
    await deletePhotos(own);
    await eraseLibrary(own);
    // Once more for a photo that landed in between. The account is gone by now,
    // so a failure here is logged and not reported as "nothing was deleted".
    await deletePhotos(own).catch((err) => logEvent("account", "photo_recheck_failed", { err: String(err).slice(0, 120) }));
    logEvent("account", "deleted", { owner: ownerTag(own) });
    return Response.json({ ok: true }, { headers: forgetDevice() });
  } catch (err) {
    logEvent("account", "delete_failed", { owner: ownerTag(own), err: String(err).slice(0, 120) });
    return Response.json({ error: "delete_failed" }, { status: 500 });
  }
}
