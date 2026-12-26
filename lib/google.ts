// Server-only helpers for the Google Places API (New). Imported by route
// handlers in app/api/places/*. The API key never leaves the server.
import type { OpeningPeriod } from "./types";
import { PHOTO_NAME_RE, PLACE_ID_RE, validLatLng } from "./paidGate";

const PRICE_LEVEL: Record<string, number> = {
  PRICE_LEVEL_FREE: 0,
  PRICE_LEVEL_INEXPENSIVE: 1,
  PRICE_LEVEL_MODERATE: 2,
  PRICE_LEVEL_EXPENSIVE: 3,
  PRICE_LEVEL_VERY_EXPENSIVE: 4,
};

// The flat shape both routes return and the client maps onto a Place.
export interface GooglePlace {
  placeId: string;
  name: string;
  address: string;
  area: string; // neighbourhood / locality, from addressComponents ("Jayanagar")
  city: string; // the city itself, from addressComponents ("Bengaluru", "Jaipur")
  lat: number;
  lng: number;
  googleRating: number | null;
  googleReviewCount: number | null; // how many ratings sit behind googleRating
  googlePriceLevel: number | null;
  googleTypes: string[];
  openingPeriods: OpeningPeriod[];
  hoursText: string[];
  summary: string; // Google's one-line editorial summary — the "lowdown"
  photoName: string | null;
  photoAuthors?: GooglePhotoAuthor[];
}

export type GooglePhotoAuthor = { name: string; url: string };

export const FIELD_MASK_DETAIL =
  "id,displayName,formattedAddress,addressComponents,location,rating,userRatingCount,priceLevel,types,regularOpeningHours,editorialSummary,photos";
export const FIELD_MASK_BASIC = "id,displayName,formattedAddress,addressComponents,location,types";
export const FIELD_MASK_SEARCH = FIELD_MASK_BASIC.split(",").map((field) => `places.${field}`).join(",");
export const FIELD_MASK_CURRENT_HOURS = "currentOpeningHours.openNow";

// One line of the list offered while typing. Everything else about the place
// arrives when it is picked.
export type PlaceSuggestion = { placeId: string; name: string; address: string; googleTypes: string[] };

// The address-component types that best name a "neighbourhood", best-first. For
// Bengaluru, sublocality_level_1 is the Jayanagar/Koramangala granularity. No
// `locality` fallback on purpose — that would surface the whole city ("Bengaluru")
// as the neighbourhood; better to leave area blank than mislabel it.
const AREA_COMPONENT_TYPES = ["sublocality_level_1", "sublocality", "neighborhood"];

// The city, kept SEPARATE from `area` on purpose. `locality` is deliberately
// absent from the list above — as a neighbourhood label it would say
// "Bengaluru", which is useless. As a city label it is exactly right, and it is
// what lets the app stop claiming every pin is in one city.
const CITY_COMPONENT_TYPES = ["locality", "postal_town", "administrative_area_level_2"];

/* eslint-disable @typescript-eslint/no-explicit-any */
function pickComponent(components: any[], wanted: string[]): string {
  if (!Array.isArray(components)) return "";
  for (const t of wanted) {
    const c = components.find((comp) => comp?.types?.includes(t));
    const label = c?.longText ?? c?.shortText;
    if (label) return label; // skip to the next type if this component has no text
  }
  return "";
}

export function mapGooglePosition(p: any): Pick<GooglePlace, "placeId" | "lat" | "lng"> | null {
  const placeId = p?.id;
  const lat = p?.location?.latitude;
  const lng = p?.location?.longitude;
  return typeof placeId === "string" && PLACE_ID_RE.test(placeId) && validLatLng(lat, lng)
    ? { placeId, lat, lng }
    : null;
}

export function mapGooglePlace(p: any): GooglePlace | null {
  const position = mapGooglePosition(p);
  const name = p?.displayName?.text;
  if (!position || typeof name !== "string" || !name.trim()) return null;
  const photo = (Array.isArray(p.photos) ? p.photos : []).find((ph: { name?: string; authorAttributions?: unknown[] }) =>
    typeof ph?.name === "string" && PHOTO_NAME_RE.test(ph.name) &&
    Array.isArray(ph.authorAttributions) && ph.authorAttributions.length > 0 &&
    ph.authorAttributions.every((author) =>
      author && typeof author === "object" && "displayName" in author &&
      typeof author.displayName === "string" && author.displayName.trim() && "uri" in author && typeof author.uri === "string" && /^https:\/\//i.test(author.uri))
  );
  return {
    ...position,
    name,
    address: p.formattedAddress ?? "",
    area: pickComponent(p.addressComponents, AREA_COMPONENT_TYPES),
    city: pickComponent(p.addressComponents, CITY_COMPONENT_TYPES),
    googleRating: typeof p.rating === "number" ? p.rating : null,
    googleReviewCount: typeof p.userRatingCount === "number" ? p.userRatingCount : null,
    googlePriceLevel:
      p.priceLevel != null && p.priceLevel in PRICE_LEVEL
        ? PRICE_LEVEL[p.priceLevel]
        : null,
    googleTypes: Array.isArray(p.types) ? p.types : [],
    openingPeriods: Array.isArray(p.regularOpeningHours?.periods)
      ? p.regularOpeningHours.periods.map((per: any) => ({
          open: {
            day: per.open?.day ?? 0,
            hour: per.open?.hour ?? 0,
            minute: per.open?.minute ?? 0,
          },
          ...(per.close
            ? {
                close: {
                  day: per.close.day ?? 0,
                  hour: per.close.hour ?? 0,
                  minute: per.close.minute ?? 0,
                },
              }
            : {}),
        }))
      : [],
    hoursText: Array.isArray(p.regularOpeningHours?.weekdayDescriptions)
      ? p.regularOpeningHours.weekdayDescriptions
      : [],
    summary: typeof p.editorialSummary?.text === "string" ? p.editorialSummary.text : "",
    photoName: photo?.name ?? null,
    photoAuthors: photo?.authorAttributions.map(({ displayName, uri }: { displayName: string; uri: string }) =>
      ({ name: displayName, url: uri })),
  };
}
/* eslint-enable @typescript-eslint/no-explicit-any */
