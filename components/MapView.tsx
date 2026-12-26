"use client";

import { APIProvider, APILoadingStatus, Map, useApiLoadingStatus, useMap } from "@vis.gl/react-google-maps";
import { useEffect, useRef, useState } from "react";
import type { Place } from "@/lib/types";
import { displayState } from "@/lib/types";
import { DEFAULT_VIEW } from "@/lib/seed";
import { cityOf } from "@/lib/city";
import { noteGpsFix, noteMapCenter, onGeoGranted, noteGeoStatus, getGeoStatus } from "@/lib/bias";
import MapMarker from "./MapMarker";
import { MAP_BACKGROUND, MAP_STYLES } from "./mapStyle";
import Pin, { type PinVariant } from "./Pin";
import PlaceGlyph from "./PlaceGlyph";
import PlaceList from "./PlaceList";
import { ownerHeaders } from "@/lib/sync/client";
import { launchedFromHomeScreen } from "./InstalledAppRedirect";

// A browser key: visible to everyone by design, so it must be restricted to this
// site and to the Maps JavaScript API. Never the server's GOOGLE_PLACES_API_KEY.
const MAPS_KEY = process.env.NEXT_PUBLIC_GOOGLE_MAPS_KEY ?? "";

// Google's zoom numbers run one higher than the 512px-tile scale the rest of
// the app (DEFAULT_VIEW, lib/bias.ts) was tuned on: its 14 shows the same
// ground as our 13. Convert at this boundary and nowhere else.
const ZOOM_SHIFT = 1;

const STATE_VAR: Record<string, string> = {
  watchlist: "--s-watchlist",
  visited: "--s-visited",
  favorite: "--s-favorite",
  never_again: "--s-never",
};

// Resolve a CSS custom property to its computed hex (SVG fills can't use var()).
function cssVar(name: string): string {
  if (typeof window === "undefined") return "#ffffff";
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || "#fff";
}

// The places in whichever city has the most of them — the shared view's
// opening frame. Ties keep the first city seen, which is stable because the
// records arrive in a fixed order.
function largestCity(places: Place[]): Place[] {
  // A plain record, not a Map — `Map` is the map component in this file.
  const byCity: Record<string, Place[]> = {};
  for (const p of places) {
    const key = cityOf(p) || "?";
    (byCity[key] ??= []).push(p);
  }
  let best: Place[] = [];
  for (const group of Object.values(byCity)) if (group.length > best.length) best = group;
  return best.length ? best : places;
}

// Zoom → pin detail. The 40px label-sticker pins collide into soup on a
// city-wide view once the map grows, so pins degrade: name cards up close,
// glyph discs at mid zoom, dots city-wide — always, regardless of how many
// places are on the map (even two overlapping label-stickers read as clutter).
// The map opens on you at neighbourhood zoom — close enough to read the street
// you are standing on, not so close that nothing else is on screen.
const ME_ZOOM = 14 + ZOOM_SHIFT;
// How long the saved-places fit waits for a location fix before giving up and
// taking the view itself. Long enough for a warm fix, short enough that a denied
// or absent one is not a visible stall.
const LOCATION_GRACE_MS = 1800;

function bandFor(zoom: number): PinVariant {
  const z = zoom - ZOOM_SHIFT;
  return z >= 13.5 ? "full" : z >= 12 ? "disc" : "dot";
}

interface MapViewProps {
  places: Place[];
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  // The /go share view renders this same map for someone who is not Keerthan.
  // Two things have to change for them and nothing else: the map opens on the
  // PLACES rather than on the viewer (a friend across town would otherwise get
  // their own empty neighbourhood and never see a pin), and the "you are here"
  // marker drops the avatar, because that face is his.
  shared?: boolean;
}

export default function MapView(props: MapViewProps) {
  // Google charges when the map is drawn, not when its script loads, so the
  // script is fetched while the question is out and nobody waits twice.
  const [draw, setDraw] = useState<"asking" | "map" | "list">("asking");
  useEffect(() => {
    let gone = false;
    // The page that is about to hand over to /app must not use one up.
    if (props.shared && launchedFromHomeScreen()) return;
    // Google calls this by name when it refuses the key or its own quota is up.
    (window as { gm_authFailure?: () => void }).gm_authFailure = () => setDraw("list");
    fetch("/api/map", { method: "POST", headers: ownerHeaders() })
      .then((r) => r.status === 429, () => false)
      .then((refused) => {
        if (!gone) setDraw((d) => (d === "asking" ? (refused ? "list" : "map") : d));
      });
    return () => {
      gone = true;
    };
  }, [props.shared]);

  if (draw === "list") return <PlaceList places={props.places} onSelect={props.onSelect} />;
  return (
    <APIProvider apiKey={MAPS_KEY}>
      {draw === "map" ? (
        <MapOrList {...props} />
      ) : (
        <div className="absolute inset-0" style={{ background: MAP_BACKGROUND }} />
      )}
    </APIProvider>
  );
}

function MapOrList(props: MapViewProps) {
  const failed = useApiLoadingStatus() === APILoadingStatus.FAILED;
  return failed ? <PlaceList places={props.places} onSelect={props.onSelect} /> : <MapCanvas {...props} />;
}

function MapCanvas({ places, selectedId, onSelect, shared = false }: MapViewProps) {
  const map = useMap();
  const [band, setBand] = useState<PinVariant>(() => bandFor(DEFAULT_VIEW.zoom + ZOOM_SHIFT));
  const [ready, setReady] = useState(false);
  // A pan that starts and ends on the same pin still fires a click on it.
  const dragged = useRef(false);

  // Live "you are here": watch the GPS fix and drop the avatar marker at it.
  // Startup DOES ask for location, deliberately: your dot is a first-class
  // part of this screen and the map opens on your position, so there is nothing
  // to defer the question for. (An earlier revision gated the watch on an
  // already-granted permission to avoid a startup prompt — that silently
  // removed the marker for anyone who had never been asked.) Only an outright
  // denial stops the watch; the location is used to draw you, never stored.
  const [me, setMe] = useState<{ lat: number; lng: number } | null>(null);
  useEffect(() => {
    // An old home-screen install still launches at "/", the share view, and
    // InstalledAppRedirect reloads it into /app in the same instant. Asking
    // for location here too meant two prompts per launch — this page's, then
    // the app's after the reload. The page that is about to leave doesn't ask.
    if (shared && launchedFromHomeScreen()) return;
    if (typeof navigator === "undefined" || !("geolocation" in navigator)) {
      noteGeoStatus("unavailable");
      return;
    }

    let cancelled = false;
    let permission: PermissionStatus | null = null;
    let watchId: number | null = null;
    let waiting = false; // for this watch's own first answer

    const clearWatch = () => {
      if (watchId != null) {
        navigator.geolocation.clearWatch(watchId);
        watchId = null;
      }
      setMe(null);
      noteGpsFix(null);
    };

    const startWatch = () => {
      if (watchId != null) return;
      noteGeoStatus("locating");
      waiting = true;
      watchId = navigator.geolocation.watchPosition(
        (pos) => {
          waiting = false;
          const c = { lat: pos.coords.latitude, lng: pos.coords.longitude };
          setMe(c);
          noteGpsFix(c); // doubles as the search bias — see lib/bias.ts
          noteGeoStatus("granted");
        },
        (err) => {
          waiting = false;
          // A geolocation watch is NOT cancelled by an error — the browser
          // keeps trying. Tearing it down here (what this did) turned one
          // routine indoor TIMEOUT into "no avatar until reload", because
          // nothing restarts it: syncPermission only re-runs on
          // permission.onchange, which a timeout never fires. Only a denial is
          // permanent; a timeout or an unavailable fix is a bad moment, not a
          // bad session. Drop the stale marker either way — a "you are here"
          // pin we can no longer confirm is worse than none.
          if (err.code === err.PERMISSION_DENIED) {
            noteGeoStatus("denied");
            clearWatch();
            return;
          }
          setMe(null);
          noteGpsFix(null);
          noteGeoStatus("unavailable");
        },
        { enableHighAccuracy: true, maximumAge: 15_000, timeout: 20_000 }
      );
    };

    // "Pin where I am" succeeding proves permission exists, in this session, on
    // any browser. Safe to register unconditionally: where the Permissions API
    // works, onchange gets there first and startWatch is idempotent.
    const offGrant = onGeoGranted(() => {
      if (!cancelled) startWatch();
    });

    const syncPermission = () => {
      if (cancelled || !permission) return;
      // "prompt" starts the watch too — that IS the ask. Only a denial is a no.
      if (permission.state === "denied") {
        noteGeoStatus("denied");
        clearWatch();
      } else startWatch();
    };

    // No Permissions API (Safari) — we cannot ask what the state is, so we ask
    // the browser directly. It shows its own prompt once and remembers.
    const withoutPermissionsApi = () => startWatch();

    if (!("permissions" in navigator)) {
      withoutPermissionsApi();
    } else {
      navigator.permissions
        .query({ name: "geolocation" as PermissionName })
        .then((status) => {
          if (cancelled) return;
          permission = status;
          permission.onchange = syncPermission;
          syncPermission();
        })
        // Safari HAS navigator.permissions but rejects the geolocation name, so
        // this catch — not the branch above — is the live path there.
        .catch(() => {
          if (!cancelled) withoutPermissionsApi();
        });
    }

    return () => {
      cancelled = true;
      if (permission) permission.onchange = null;
      offGrant();
      clearWatch();
      // Nobody is looking any more, so "Still looking" would never end.
      if (waiting && getGeoStatus() === "locating") noteGeoStatus("idle");
    };
  }, [shared]);

  // ---- where the map opens -------------------------------------------------
  // Your own location first: that is the view you want when the app comes up.
  // The saved-places fit is the FALLBACK — for location denied, unavailable, or
  // simply slow — and DEFAULT_VIEW is the last resort behind both. Whichever
  // resolves first wins, and only once.
  const viewSet = useRef(false);
  // Whether the camera has ever actually been put on the user. Tracked apart
  // from viewSet because the two used to be the same flag, and that conflation
  // is why granting location changed nothing: the saved-places fallback sets
  // viewSet after its grace window, so a fix arriving even a second later — or
  // minutes later, when someone finally turns the permission on — found the
  // view already "claimed" and returned early. The map would sit on a fit of
  // your pins for the rest of the session, having never once shown you where
  // you were.
  const centeredOnMe = useRef(false);

  // 1. Your location, the first time there is a fix. Never on the shared view —
  //    there, the places ARE the subject and the viewer is incidental.
  useEffect(() => {
    if (shared || centeredOnMe.current || !ready || !me || !map) return;
    // Whether anything has framed the map yet decides how we move, not whether.
    // At startup nothing has, so jump — an animation from a default view is
    // motion with no meaning. If the fallback (or a later grant) got there
    // first, fly: the camera is leaving a view the person can see, and a cut
    // would read as the map losing its place rather than finding them.
    const alreadyFramed = viewSet.current;
    viewSet.current = true;
    centeredOnMe.current = true;
    if (alreadyFramed) {
      map.panTo(me); // glides when the target is near, cuts when it is far
      map.setZoom(ME_ZOOM);
    } else map.moveCamera({ center: me, zoom: ME_ZOOM });
    setBand(bandFor(ME_ZOOM));
  }, [ready, me, shared, map]);

  // 2. Fallback: fit the saved places — but give the fix a moment to land
  //    first. Records hydrate from localStorage instantly while a GPS fix takes
  //    seconds, so fitting the moment they arrive would beat location to the
  //    view every single time and you would never open on yourself.
  useEffect(() => {
    if (viewSet.current || !ready || !places.length || !map) return;
    const t = window.setTimeout(() => {
      if (viewSet.current) return; // a fix landed inside the grace window
      // mapGooglePlace falls back to `lat: 0, lng: 0` when Google returns no
      // location, so a single such record drags the bounds to Null Island and
      // opens the map on the Atlantic. Fit to the places that actually have a
      // position — and if none do, leave the view unset so the next set of
      // records still gets its chance instead of being locked out forever.
      const locatable = places.filter(
        (p) => Number.isFinite(p.lat) && Number.isFinite(p.lng) && !(p.lat === 0 && p.lng === 0)
      );
      if (!locatable.length) return;
      viewSet.current = true;
      // Fit the biggest CITY, not every pin. Fitting all of them is right for
      // one city and useless across several: a library spanning Bengaluru,
      // Mumbai and Jaipur frames the whole subcontinent, and the share link
      // opens on four grey dots and an ocean. The city with the most places is
      // the one the map is about; the rest are a pan away.
      const fit = shared ? largestCity(locatable) : locatable;
      const lngs = fit.map((p) => p.lng);
      const lats = fit.map((p) => p.lat);
      // Never tighter than zoom 14: a single pin (or a tight cluster) would slam
      // the camera into the pavement, and fitBounds has no ceiling of its own.
      // So widen the box to what that zoom shows in the uncovered part of the map.
      const pad = { top: 96, bottom: 240, left: 48, right: 48 }; // clears the docked controls
      const box = map.getDiv();
      const midLat = (Math.min(...lats) + Math.max(...lats)) / 2;
      const midLng = (Math.min(...lngs) + Math.max(...lngs)) / 2;
      const degPerPx = 360 / (256 * 2 ** (14 + ZOOM_SHIFT));
      const halfLng = Math.max(
        (Math.max(...lngs) - Math.min(...lngs)) / 2,
        (Math.max(1, box.clientWidth - pad.left - pad.right) * degPerPx) / 2
      );
      const halfLat = Math.max(
        (Math.max(...lats) - Math.min(...lats)) / 2,
        (Math.max(1, box.clientHeight - pad.top - pad.bottom) * degPerPx * Math.cos((midLat * Math.PI) / 180)) / 2
      );
      map.fitBounds(
        { west: midLng - halfLng, south: midLat - halfLat, east: midLng + halfLng, north: midLat + halfLat },
        pad
      );
    }, shared ? 0 : LOCATION_GRACE_MS);
    return () => window.clearTimeout(t);
  }, [ready, places, shared, map]);

  // Fly to a place when it becomes selected (pin tap or search pick). Bottom
  // padding keeps the pin above the docked sheet.
  useEffect(() => {
    if (!selectedId) return;
    const p = places.find((x) => x.id === selectedId);
    if (!p || !map) return;
    if (shared) viewSet.current = true;
    map.setZoom(Math.max(map.getZoom() ?? 0, 14 + ZOOM_SHIFT));
    map.panTo({ lat: p.lat, lng: p.lng });
    map.panBy(0, 130); // half the docked sheet, so the pin sits above it
  }, [selectedId, places, map, shared]);

  return (
    <Map
      defaultCenter={{ lat: DEFAULT_VIEW.latitude, lng: DEFAULT_VIEW.longitude }}
      defaultZoom={DEFAULT_VIEW.zoom + ZOOM_SHIFT}
      styles={MAP_STYLES}
      backgroundColor={MAP_BACKGROUND}
      disableDefaultUI
      keyboardShortcuts={false} // also takes Google's "Keyboard shortcuts" link off the map
      clickableIcons={false} // Google's own POIs must not open cards over ours
      gestureHandling="greedy" // one finger pans; this is an app, not an embed
      isFractionalZoomEnabled
      onBoundsChanged={() => setReady(true)} // first viewport: framing need not wait for tiles
      onZoomChanged={(e) => {
        const b = bandFor(e.detail.zoom);
        setBand((prev) => (prev === b ? prev : b)); // no re-render unless the band flips
      }}
      // Zoom goes with the centre: lib/bias.ts drops views too wide to mean
      // anything, which is what stops a two-city fit becoming the search bias.
      onIdle={(e) => {
        const c = e.map.getCenter();
        const z = e.map.getZoom();
        if (c && z != null) noteMapCenter({ lat: c.lat(), lng: c.lng() }, z - ZOOM_SHIFT);
      }}
      // Touch the map yourself and you own the view: a fix landing a second
      // later must not yank the camera out from under your thumb.
      onDragstart={() => {
        viewSet.current = true;
        dragged.current = true;
      }}
      onClick={() => onSelect(null)}
      style={{ position: "absolute", inset: 0 }}
    >
      {places.map((p, i) => {
        const state = displayState(p);
        const active = p.id === selectedId;
        const variant: PinVariant = active ? "full" : band;
        return (
          <MapMarker
            key={p.id}
            lat={p.lat}
            lng={p.lng}
            anchor={variant === "full" ? "bottom" : "center"}
            zIndex={active ? 10 : 1}
          >
            {/* staggered "lights turning on" reveal */}
            <button
              aria-label={p.name}
              onPointerDown={() => {
                dragged.current = false;
              }}
              onClick={(e) => {
                if (e.detail > 0 && dragged.current) return; // detail 0 = keyboard
                onSelect(p.id);
              }}
              className="light-on relative block"
              style={{ animationDelay: `${Math.min(i, 12) * 55 + 150}ms` }}
            >
              <Pin
                name={p.name}
                glyph={<PlaceGlyph place={p} size={17} strokeWidth={2.4} />}
                color={cssVar(STATE_VAR[state])}
                active={active}
                variant={variant}
              />
            </button>
          </MapMarker>
        );
      })}

      {/* live "you are here" — the standard blue dot, centred on the GPS fix.
          Sits above the place pins but below a selected one; never intercepts
          map gestures. */}
      {me && (
        <MapMarker lat={me.lat} lng={me.lng} anchor="center" zIndex={5} interactive={false}>
          <div className="me-marker light-on" aria-label="You are here">
            <span className="me-pulse" />
            <span
              className="relative block rounded-full"
              style={{ width: 16, height: 16, background: "#2b6df6", border: "2.5px solid #fff", boxShadow: "0 2px 8px rgba(0,0,0,0.35)" }}
            />
          </div>
        </MapMarker>
      )}
    </Map>
  );
}
