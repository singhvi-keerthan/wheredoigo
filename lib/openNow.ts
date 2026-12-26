import type { Place } from "./types";
import { ownerHeaders } from "./sync/client";

export const OPEN_NOW_LIMIT = 10;
export const OPEN_NOW_TTL_MS = 15 * 60 * 1000;

type Candidate = Pick<Place, "id" | "googlePlaceId">;
type CheckedHours = { open: boolean; expiresAt: number };
const cached = new Map<string, { pending: Promise<CheckedHours | null>; expiresAt: number }>();

function checkHours(id: string) {
  const existing = cached.get(id);
  if (existing && existing.expiresAt > Date.now()) return existing.pending;
  const check = (async () => {
    try {
      const response = await fetch(`/api/places/details?only=current-hours&placeId=${encodeURIComponent(id)}`, {
        headers: ownerHeaders(), cache: "no-store", signal: AbortSignal.timeout(12000),
      });
      if (!response.ok) return null;
      const data = await response.json();
      if (data.error || typeof data.openNow !== "boolean") return null;
      return { open: data.openNow, expiresAt: Date.now() + OPEN_NOW_TTL_MS };
    } catch {
      return null;
    }
  })();
  const entry = { pending: check, expiresAt: Infinity };
  cached.set(id, entry);
  const forget = () => {
    if (cached.get(id) === entry) cached.delete(id);
  };
  void check.then((result) => {
    if (!result) forget();
    else {
      entry.expiresAt = result.expiresAt;
      setTimeout(forget, OPEN_NOW_TTL_MS);
    }
  });
  return check;
}

export async function checkOpenNow(ranked: readonly Candidate[]) {
  return Promise.all(ranked.filter((place) => place.googlePlaceId).slice(0, OPEN_NOW_LIMIT).map(async (place) => ({
    ...place,
    hours: place.googlePlaceId ? await checkHours(place.googlePlaceId) : null,
  })));
}

export function openPlaceIds(
  checked: Awaited<ReturnType<typeof checkOpenNow>>,
  places: readonly Candidate[],
  now: number
) {
  const confirmed = new Map(checked
    .filter(({ hours }) => hours?.open && hours.expiresAt > now)
    .map(({ id, googlePlaceId }) => [id, googlePlaceId]));
  return new Set(places.filter(({ id, googlePlaceId }) => googlePlaceId && confirmed.get(id) === googlePlaceId).map(({ id }) => id));
}
