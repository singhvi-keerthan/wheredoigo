// The share view's data source — SERVER ONLY. Never import this from a client
// component.
//
// Project only the fields the public map can display.

import { pullLive, readLivePhoto, syncConfigured } from "./sync/db";
import { isPublicPhoto, withoutGoogleContent } from "./placeContent";
import type { Photo, Place } from "@/lib/types";

export const publicOwner: string | null = (() => {
  const raw = process.env.PUBLIC_OWNER_HASH?.trim();
  return raw && /^[0-9a-f]{64}$/.test(raw) ? raw : null;
})();

export const publicConfigured = Boolean(publicOwner && syncConfigured);

export interface PublicLibrary {
  places: Place[];
  // Rendered server-side ("15h ago"). Resolving it in the browser instead would
  // mean the server and the client each stamp a different string on first
  // paint — a hydration mismatch — and the page is force-dynamic anyway, so
  // every visitor gets it computed fresh at request time.
  updatedAgo: string | null;
  // Last write this library received from a connected device — NOT the last
  // time a place was edited. A device with no passphrase never pushes, so an
  // edit made there is invisible here until that device connects.
  updatedAt: string | null;
}

// Photo bytes are served separately from the page.
type PublicPhoto = Pick<Photo, "id" | "source" | "createdAt">;

function publicPhotos(placeId: string, photos: PublicPhoto[]): Photo[] {
  return photos
    .map((ph) => ({
      id: ph.id,
      dataUrl: `/api/go/photo/${encodeURIComponent(placeId)}/${encodeURIComponent(ph.id)}`,
      source: ph.source,
      // A visit photo is published as a plain place photo: the picture is the
      // point of sharing, the visit it belongs to is not.
      scope: "place",
      visitId: null,
      createdAt: ph.createdAt,
    }));
}

export function toPublic(raw: Place): Place {
  return projectPlace(withoutGoogleContent(raw), (raw.photos ?? []).filter((ph) => isPublicPhoto(ph) && (ph.blobUrl || ph.dataUrl)));
}

function projectPlace(raw: Place, photos: PublicPhoto[]): Place {
  return {
    id: raw.id,
    googlePlaceId: raw.googlePlaceId ?? null,
    name: raw.name,
    address: raw.address ?? "", // the restaurant's address — public, and what search matches on
    area: raw.area,
    city: raw.city,
    lat: raw.lat,
    lng: raw.lng,
    approxLocation: raw.approxLocation,

    // State: the pin colour, and the whole point of scenario "don't go there".
    status: raw.status,
    favorite: Boolean(raw.favorite),
    neverAgain: Boolean(raw.neverAgain),

    // The numbers that make this worth more than a Google Maps listing.
    myRating: raw.myRating ?? null,
    swiggyRating: raw.swiggyRating,
    myBudgetPerPerson: raw.myBudgetPerPerson ?? null,

    tags: raw.tags ?? [],
    photos: publicPhotos(raw.id, photos),
    removedTags: raw.removedTags,
    googleTypes: raw.googleTypes, // pin glyph fallback
    reelUrl: raw.reelUrl,
    source: raw.source, // "Swiggy reference" vs "ggl", and the attribution
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,

    // ---- withheld ----------------------------------------------------------
    // Blanked rather than omitted so the value stays a valid Place and every
    // card helper keeps working untouched.
    notes: "",
    visits: [],
  };
}

export function relativeTime(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  if (diff < 60_000) return "just now";
  const m = Math.floor(diff / 60_000);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  return d === 1 ? "yesterday" : `${d}d ago`;
}

const PUBLIC_FIELDS = [
  "id", "googlePlaceId", "name", "address", "area", "city", "lat", "lng", "approxLocation",
  "status", "favorite", "neverAgain", "myRating", "swiggyRating", "myBudgetPerPerson",
  "tags", "removedTags", "googleTypes", "reelUrl", "source", "createdAt", "updatedAt",
] as const satisfies readonly (keyof Place)[];

// Read to tell whether an older place's rating is Swiggy's, never sent out.
const OLD_RATING_FIELDS = ["googleRating", "googleReviewCount", "enrichedAt"];

export async function getPublicLibrary(): Promise<PublicLibrary> {
  if (!publicOwner || !syncConfigured) return { places: [], updatedAt: null, updatedAgo: null };
  const rows = await pullLive(publicOwner, [...PUBLIC_FIELDS, ...OLD_RATING_FIELDS]);
  const updatedAt = rows[0]?.updated_at ?? null; // pullLive orders by updated_at desc
  return {
    places: rows.map(({ data }) => {
      const row = withoutGoogleContent(data as Place);
      return projectPlace(row, row.photos);
    }),
    updatedAt,
    updatedAgo: updatedAt ? relativeTime(updatedAt) : null,
  };
}

export async function rawPublicPhoto(placeId: string, photoId: string): Promise<Photo | null> {
  if (!publicOwner || !syncConfigured) return null;
  const row = await readLivePhoto(publicOwner, placeId, photoId) as { photos: Photo[] } | null;
  const photo = row?.photos[0];
  return photo && isPublicPhoto(photo) ? photo : null;
}
