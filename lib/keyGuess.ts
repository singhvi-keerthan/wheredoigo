// The guessing budget: how many keys that open NO library one address may
// present in an hour.
//
// Reserved BEFORE anything is looked up, so once it is spent a right key is
// refused exactly like a wrong one, and a burst of parallel guesses cannot all
// slip in ahead of the count. A key that turns out to be real gets its
// reservation back, so ordinary syncing never uses the budget up.
//
// One bucket for every route whose answer differs for a real key: sync, photo
// upload, /api/me, account deletion, and the owner checks on the paid and
// Swiggy routes.
//
// A device that has signed in before skips it (see isKnownDevice), so someone
// guessing on the same connection does not stop that device syncing.

import { isSiteOwner, logEvent, ownerFrom } from "./api-guard";
import { isKnownDevice } from "./loginKeys";
import { clientIp, rateLimit, refund, tooMany } from "./ratelimit";
import { ensureSchema, openLibrary } from "./sync/db";

const MISS = { limit: 20, windowSec: 3600 };

export interface Guess {
  ok: boolean;
  refusal?: Response;
  real: () => Promise<void>; // the key opened something: give the reservation back
}

const FREE: Guess = { ok: true, real: async () => {} };

export async function reserveGuess(request: Request, bearer: string, { trustDevice = true } = {}): Promise<Guess> {
  if (trustDevice && isKnownDevice(request, bearer)) return FREE;
  const bucket = `sync:miss:${clientIp(request)}`;
  const r = await rateLimit(bucket, MISS.limit, MISS.windowSec);
  if (!r.ok) {
    // Hand the refused one back, so it cannot fill the place of a real key that
    // is being checked right now and is about to be handed back itself.
    await refund(bucket, r);
    logEvent("guess", "rate_limited", { limit: r.limit });
  }
  return { ok: r.ok, refusal: r.ok ? undefined : tooMany(r), real: () => refund(bucket, r) };
}

// Is this the site owner's device? A refused check returns its response.
export async function siteOwnerRequest(request: Request): Promise<boolean | Response> {
  const bearer = ownerFrom(request);
  if (!bearer) return false;
  const guess = await reserveGuess(request, bearer);
  if (guess.refusal) return guess.refusal;
  if (isSiteOwner(request)) {
    await guess.real();
    return true;
  }
  try {
    await ensureSchema();
    if ((await openLibrary(bearer)).exists) await guess.real();
  } catch {
    /* the reservation stands: an unchecked key counts as a guess */
  }
  return false;
}
