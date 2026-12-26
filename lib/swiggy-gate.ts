// Who may use the /api/swiggy/* routes.
//
// Every Swiggy call runs on one sign-in, kept in the database and renewed by
// the site owner. Browsing (search and details) is open to anyone with an
// account here. Renewing that sign-in is the owner's alone. Nothing here can
// book: people do that in Swiggy, from the "Open in Swiggy" link.
//
// Visitors have an hourly limit each and share one pool, apart from the
// owner's, so a busy evening from everyone else can't use up the owner's.

import { crossOrigin, forbidden, ownerFrom, ownerOnly, ownerTag, logEvent } from "@/lib/api-guard";
import { siteOwnerRequest } from "@/lib/keyGuess";
import { rateLimit, tooMany } from "@/lib/ratelimit";
import { openLibrary } from "@/lib/sync/db";
import { SwiggyAuthError, SwiggyRateLimitError, SwiggyCounterUnavailable } from "@/lib/swiggyMcp";

// One answer for a Swiggy failure, shared by the routes, because two of
// its states are ones the client must ACT on and must not mistake for an
// outage: a 401 (tokens last 5 days — reconnect), and a 429 (Swiggy, or our
// own meter, said stop — wait, for the seconds it named, sent as Retry-After).
// Everything else is the outage it always was.
export function swiggyFailure(err: unknown, route: string, body: Record<string, unknown>): Response {
  if (err instanceof SwiggyAuthError) {
    return Response.json({ error: "swiggy_reauth", ...body }, { status: 401 });
  }
  if (err instanceof SwiggyCounterUnavailable) {
    return Response.json({ ...body, error: "counter_unavailable" }, { status: 503 });
  }
  if (err instanceof SwiggyRateLimitError) {
    logEvent(route, "swiggy_rate_limited", { retryAfter: err.retryAfterSec });
    return Response.json(
      { error: "swiggy_busy", retryAfter: err.retryAfterSec, ...body },
      { status: 429, headers: { "Retry-After": String(err.retryAfterSec) } }
    );
  }
  console.error(`[swiggy] ${route} failed`, err);
  return Response.json({ error: "swiggy_unavailable", ...body }, { status: 502 });
}

// One deck is a few dozen calls: a search, then details for each card seen.
const LIMITS = { person: 120, everyone: 400, owner: 300, renew: 20, windowSec: 3600 };

// Returns a Response to send back, or null to proceed.
export async function swiggyGate(request: Request, route: string, who: "owner" | "account" = "owner"): Promise<Response | null> {
  if (crossOrigin(request)) return forbidden();

  const owner = await siteOwnerRequest(request);
  if (owner instanceof Response) return owner;
  // Renewing has its own count, so a long evening on the deck can't block it.
  let budget: [string, number][] = [who === "owner" ? ["swiggy:renew", LIMITS.renew] : ["swiggy:all", LIMITS.owner]];
  if (!owner) {
    const bearer = who === "account" ? ownerFrom(request) : null;
    let account: string | null = null;
    try {
      const library = bearer ? await openLibrary(bearer) : null;
      if (library?.exists) account = library.id;
    } catch (err) {
      return swiggyFailure(err, route, { results: [] });
    }
    if (!account) {
      logEvent(route, "owner_only_rejected");
      return ownerOnly();
    }
    // Their own limit first, so one person can't drain what everyone shares.
    budget = [[`swiggy:account:${ownerTag(account)}`, LIMITS.person], ["swiggy:everyone", LIMITS.everyone]];
  }
  for (const [key, limit] of budget) {
    const limited = await rateLimit(key, limit, LIMITS.windowSec);
    if (!limited.ok) {
      logEvent(route, "rate_limited", { count: limited.count, limit: limited.limit });
      return tooMany(limited);
    }
  }
  return null;
}
