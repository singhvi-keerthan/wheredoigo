// The gate on every route that spends metered quota (Google Places, the Ask
// model). Visitors share one daily pool per kind and are also held to an hourly
// limit per address. The site owner draws on a separate pool, so a busy day
// from everyone else never takes the app away from the person paying for it.
//
// Fails CLOSED: with no working counter there is no ceiling on the bill.

import { logEvent } from "@/lib/api-guard";
import { siteOwnerRequest } from "@/lib/keyGuess";
import { clientIp, rateLimit, tooMany, type LimitResult } from "@/lib/ratelimit";

const HOUR = 3600;
const DAY = 86400;

// Public + owner for one Places kind is 218 a day. Google's month turns over at
// midnight Pacific and these days turn over at midnight UTC, so a 31-day month
// can touch 32 of them: 6,976, under the 7,000 free calls for each kind.
const PLACES = { perIpHour: 60, publicDay: 145, ownerDay: 73 };

// The cheaper kinds, sized the same way (32 days a month): typing suggestions
// and bare coordinates get 70,000 free, a place's basic record 35,000. One name
// typed is several suggestions, hence the higher hourly limit.
const LIGHT = { perIpHour: 300, publicDay: 1450, ownerDay: 730 };
const BASIC = { perIpHour: 60, publicDay: 730, ownerDay: 363 };

export const PAID_LIMITS = {
  search: BASIC,
  nearby: BASIC,
  details: PLACES,
  photo: PLACES,
  suggest: LIGHT,
  locate: LIGHT,
  basic: BASIC,
  // One map drawn. Google gives 70,000 a month free, then charges for each.
  map: { perIpHour: 60, publicDay: 1950, ownerDay: 230 },
  ask: { perIpHour: 20, publicDay: 150, ownerDay: 100 },
} as const;

export type PaidKind = keyof typeof PAID_LIMITS;

// A Response to send back, or null to proceed. Call it after validating input,
// so a malformed request never spends from a pool.
export async function paidGate(request: Request, kind: PaidKind): Promise<Response | null> {
  const limits = PAID_LIMITS[kind];
  // Over the guessing budget the owner's key is an ordinary caller's: the two
  // pools would otherwise tell a guesser which key was right.
  const checked = await siteOwnerRequest(request);
  if (checked instanceof Response && checked.status === 503) return checked;
  const owner = checked === true;
  if (!owner) {
    // Per address first: a caller over their own limit must not keep draining
    // the pool everyone shares.
    const ip = await rateLimit(`paid:${kind}:ip:${clientIp(request)}`, limits.perIpHour, HOUR);
    if (!ip.ok) return refused(kind, "ip", ip);
  }
  const pool = owner ? "owner" : "public";
  const day = await rateLimit(`paid:${kind}:${pool}`, owner ? limits.ownerDay : limits.publicDay, DAY);
  return day.ok ? null : refused(kind, pool, day);
}

function refused(kind: PaidKind, budget: string, limited: LimitResult): Response {
  logEvent(`paid/${kind}`, "rate_limited", { budget });
  return tooMany(limited);
}

// ---- input checks for the Places routes -------------------------------------

export function validLatLng(lat: unknown, lng: unknown): boolean {
  return (
    typeof lat === "number" && typeof lng === "number" && Math.abs(lat) <= 90 && Math.abs(lng) <= 180
  );
}

export const MAX_QUERY = 200;
export const MAX_PROMPT = 500;
// Google's own limit on a session token: URL-safe, at most 36 characters.
export const SESSION_RE = /^[A-Za-z0-9_-]{1,36}$/;
export const PLACE_ID_RE = /^[A-Za-z0-9_-]{1,512}$/;
export const PHOTO_NAME_RE = /^places\/[A-Za-z0-9_-]{1,512}\/photos\/[A-Za-z0-9_-]{1,1024}$/;
