// The gate on every route that spends metered quota (Google Places, the Ask
// model). Visitors share one daily pool per kind and are also held to an hourly
// limit per address. The site owner draws on a separate pool, so a busy day
// from everyone else never takes the app away from the person paying for it.
//
// Fails CLOSED: with no working counter there is no ceiling on the bill.

import { isSiteOwner, logEvent } from "@/lib/api-guard";
import { clientIp, rateLimit, tooMany } from "@/lib/ratelimit";

const HOUR = 3600;
const DAY = 86400;

// Public + owner for one Places kind is 218 a day. Google's month turns over at
// midnight Pacific and these days turn over at midnight UTC, so a 31-day month
// can touch 32 of them: 6,976, under the 7,000 free calls for each kind.
const PLACES = { perIpHour: 60, publicDay: 145, ownerDay: 73 };

export const PAID_LIMITS = {
  search: PLACES,
  nearby: PLACES,
  details: PLACES,
  photo: PLACES,
  ask: { perIpHour: 20, publicDay: 150, ownerDay: 100 },
} as const;

export type PaidKind = keyof typeof PAID_LIMITS;

// A Response to send back, or null to proceed. Call it after validating input,
// so a malformed request never spends from a pool.
export async function paidGate(request: Request, kind: PaidKind): Promise<Response | null> {
  const limits = PAID_LIMITS[kind];
  const owner = isSiteOwner(request);
  if (!owner) {
    // Per address first: a caller over their own limit must not keep draining
    // the pool everyone shares.
    const ip = await rateLimit(`paid:${kind}:ip:${clientIp(request)}`, limits.perIpHour, HOUR, { strict: true });
    if (!ip.ok) return refused(kind, "ip");
  }
  const pool = owner ? "owner" : "public";
  const day = await rateLimit(`paid:${kind}:${pool}`, owner ? limits.ownerDay : limits.publicDay, DAY, { strict: true });
  return day.ok ? null : refused(kind, pool);
}

function refused(kind: PaidKind, budget: string): Response {
  logEvent(`paid/${kind}`, "rate_limited", { budget });
  return tooMany();
}

// ---- input checks for the Places routes -------------------------------------

export function validLatLng(lat: unknown, lng: unknown): boolean {
  return (
    typeof lat === "number" && typeof lng === "number" && Math.abs(lat) <= 90 && Math.abs(lng) <= 180
  );
}

export const MAX_QUERY = 200;
export const MAX_PROMPT = 500;
export const PLACE_ID_RE = /^[A-Za-z0-9_-]{1,512}$/;
export const PHOTO_NAME_RE = /^places\/[A-Za-z0-9_-]{1,512}\/photos\/[A-Za-z0-9_-]{1,1024}$/;
