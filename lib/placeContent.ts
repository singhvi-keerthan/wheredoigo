import type { Photo } from "./types";

const GOOGLE_FIELDS = [
  "googleRating", "googleReviewCount", "googlePriceLevel",
  "openingPeriods", "hoursText", "summary", "enrichedAt",
] as const;

export function mayContainGoogleContent(raw: string): boolean {
  return GOOGLE_FIELDS.some((field) => raw.includes(`"${field}"`)) || /"source"\s*:\s*"google"/.test(raw);
}

export function withoutGoogleContent<T>(value: T): T {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const record = value as T & { photos?: Photo[] };
  const photos = Array.isArray(record.photos) && record.photos.some((photo) => photo?.source === "google")
    ? record.photos.filter((photo) => photo?.source !== "google")
    : record.photos;
  if (photos === record.photos && !GOOGLE_FIELDS.some((key) => key in record)) return value;
  const clean = { ...record };
  // Swiggy's own rating used to be saved in the Google field. It is Swiggy's
  // only if Google's details never replaced it.
  const old = record as { source?: string; swiggyRating?: unknown; googleRating?: unknown; enrichedAt?: unknown; googleReviewCount?: unknown };
  if (old.source === "swiggy" && old.swiggyRating === undefined && typeof old.googleRating === "number" &&
    !old.enrichedAt && old.googleReviewCount == null) (clean as { swiggyRating?: number }).swiggyRating = old.googleRating;
  for (const key of GOOGLE_FIELDS) delete (clean as Record<string, unknown>)[key];
  if (photos !== record.photos) clean.photos = photos;
  return clean;
}

export function canPublishVisitPhoto(photo: Photo): boolean {
  return photo.source === "mine" && (photo.scope === "visit" || Boolean(photo.visitId));
}

export function isPublicPhoto(photo: Photo): boolean {
  return photo.source === "mine" &&
    (canPublishVisitPhoto(photo) ? photo.publicOnMap === true : (photo.scope === "place" || photo.scope == null));
}
