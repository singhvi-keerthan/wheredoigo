"use client";

import type { GooglePlace, PlaceSuggestion } from "./google";
import { isAreaResult } from "./geo";
import { searchBias } from "./bias";
import { ownerHeaders } from "./sync/client";

// Thin client wrappers around the server route handlers. Keep the response
// types aligned with GooglePlace so the UI maps once.
export type { GooglePlace, PlaceSuggestion };

async function ask<T>(path: string, body: object, signal?: AbortSignal): Promise<{ results: T[]; error?: string }> {
  // By hand, not AbortSignal.any(): iPhones before iOS 17.4 don't have it.
  const ctrl = new AbortController();
  const stop = () => ctrl.abort();
  const timer = setTimeout(stop, 12000);
  if (signal?.aborted) stop();
  signal?.addEventListener("abort", stop);
  try {
    const res = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...ownerHeaders() },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    const data = await res.json();
    return { results: data.results ?? [], error: data.error || (!res.ok ? "fetch_failed" : undefined) };
  } catch {
    return { results: [], error: "fetch_failed" };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
}

// A full lookup by name, for one-off questions: a pasted link's place, a saved
// restaurant's position. Never call it as someone types; use suggestPlaces.
export function searchPlaces(query: string, center?: { lat: number; lng: number }, signal?: AbortSignal) {
  return ask<GooglePlace>("/api/places/search", { query, ...(center ?? {}) }, signal);
}

// Google bills one typed-then-picked name as a single session, so every
// keystroke of it carries the same token and the pick closes it.
export const newSession = () => crypto.randomUUID();

export function suggestPlaces(
  query: string,
  session: string,
  { center, signal, areas }: { center?: { lat: number; lng: number }; signal?: AbortSignal; areas?: boolean } = {}
) {
  return ask<PlaceSuggestion>("/api/places/suggest", { query, session, ...(areas ? { areas } : {}), ...(center ?? {}) }, signal);
}

async function record<T>(placeId: string, session: string, extra = ""): Promise<{ result?: T; partial?: boolean }> {
  try {
    const res = await fetch(`/api/places/details?placeId=${encodeURIComponent(placeId)}&session=${session}${extra}`, {
      headers: ownerHeaders(),
      cache: "no-store",
      signal: AbortSignal.timeout(12000),
    });
    return await res.json();
  } catch {
    return {};
  }
}

// The picked suggestion's record. `partial` means today's allowance of full
// records is spent: name, address and position only, the rest on a later look.
export async function pickSuggestion(
  placeId: string,
  session: string
): Promise<{ place: GooglePlace; partial: boolean } | null> {
  const { result, partial } = await record<GooglePlace>(placeId, session);
  if (result && !partial) pickedDetails.set(placeId, Promise.resolve({ details: result, limited: false }));
  return result ? { place: result, partial: !!partial } : null;
}

export async function areaPosition(placeId: string, session: string): Promise<{ lat: number; lng: number } | null> {
  const { result } = await record<{ lat: number; lng: number }>(placeId, session, "&only=location");
  return result ? { lat: result.lat, lng: result.lng } : null;
}

export async function getBasicPlace(placeId: string, signal: AbortSignal): Promise<{ place: GooglePlace | null; limited?: boolean }> {
  try {
    const response = await fetch(`/api/places/details?placeId=${encodeURIComponent(placeId)}&only=basic`, {
      headers: ownerHeaders(), cache: "no-store", signal,
    });
    if (response.status === 429) return { place: null, limited: true };
    const data = await response.json();
    return { place: data.result ?? null };
  } catch {
    return { place: null };
  }
}

// Geocode a neighbourhood name to a centroid (first area-typed text-search
// result, biased to where you are). null when the name isn't an area.
export async function geocodeArea(
  name: string
): Promise<{ name: string; lat: number; lng: number } | null> {
  const { results } = await searchPlaces(name, searchBias());
  const hit = results.find((r) => isAreaResult(r.googleTypes));
  return hit ? { name: hit.name, lat: hit.lat, lng: hit.lng } : null;
}

// Real places around a coordinate (the "pin where I am" picker). `accuracy`
// (meters, from the GPS fix) widens the search circle to match — a tight 120m
// radius against a poor fix (WiFi/cell-based, common on the first fix indoors
// or right after moving) reliably misses the real place and surfaces an
// unrelated neighbourhood instead.
export async function nearbyPlaces(
  lat: number,
  lng: number,
  accuracy?: number
): Promise<{ results: GooglePlace[]; error?: string }> {
  try {
    const res = await fetch("/api/places/nearby", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...ownerHeaders() },
      body: JSON.stringify({ lat, lng, accuracy }),
    });
    const data = await res.json();
    return { results: data.results ?? [], error: data.error || (!res.ok ? "fetch_failed" : undefined) };
  } catch {
    return { results: [], error: "fetch_failed" };
  }
}

// Expand a shared Maps link (maps.app.goo.gl etc.) server-side into whatever it
// carries — a place name and/or coordinates.
export async function resolveMapsLink(
  url: string
): Promise<{ name: string | null; placeId?: string; lat: number | null; lng: number | null; approximate?: boolean; error?: string }> {
  try {
    const res = await fetch("/api/places/resolve", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
    });
    return await res.json();
  } catch {
    return { name: null, lat: null, lng: null, error: "fetch_failed" };
  }
}

export type OpenedGooglePlace = {
  details: GooglePlace | null;
  photo: string | null;
  limited: boolean;
};

const pickedDetails = new Map<string, Promise<{ details: GooglePlace | null; limited: boolean }>>();
const openedPlaces = new Map<string, Promise<OpenedGooglePlace>>();

async function requestDetails(placeId: string, signal?: AbortSignal) {
  try {
    const response = await fetch(`/api/places/details?placeId=${encodeURIComponent(placeId)}`, {
      headers: ownerHeaders(), cache: "no-store", signal: signal ?? AbortSignal.timeout(12000),
    });
    if (response.status === 429) return { details: null, limited: true };
    const data = await response.json();
    return { details: (data.result ?? null) as GooglePlace | null, limited: false };
  } catch {
    return { details: null, limited: false };
  }
}

export function loadGoogleDetails(placeId: string, signal?: AbortSignal) {
  const existing = pickedDetails.get(placeId);
  if (existing) return existing;
  const pending = requestDetails(placeId, signal);
  pickedDetails.set(placeId, pending);
  void pending.then(({ details }) => {
    if (!details) pickedDetails.delete(placeId);
  });
  return pending;
}

export function loadGooglePlace(placeId: string): Promise<OpenedGooglePlace> {
  const existing = openedPlaces.get(placeId);
  if (existing) return existing;
  const loaded = (async () => {
    const result = await (loadGoogleDetails(placeId));
    const name = result.details?.photoName;
    if (!name) return { ...result, photo: null };
    try {
      const response = await fetch(`/api/places/photo?name=${encodeURIComponent(name)}`, {
        headers: ownerHeaders(), cache: "no-store", signal: AbortSignal.timeout(12000),
      });
      const data = await response.json();
      return {
        ...result, limited: response.status === 429,
        photo: typeof data.dataUrl === "string" && data.dataUrl.startsWith("data:image/") ? data.dataUrl : null,
      };
    } catch {
      return { ...result, photo: null };
    }
  })();
  openedPlaces.set(placeId, loaded);
  void loaded.then((result) => {
    if (!result.details || (result.details.photoName && !result.photo)) openedPlaces.delete(placeId);
  });
  return loaded;
}
