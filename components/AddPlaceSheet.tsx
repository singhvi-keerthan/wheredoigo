"use client";

import { labelOf } from "@/lib/filterVocab";
import { createElement, useEffect, useEffectEvent, useRef, useState } from "react";
import {
  X,
  Search,
  LocateFixed,
  ArrowLeft,
  MapPin,
  Star,
  Loader2,
  Navigation2,
  Check,
  Clapperboard,
} from "lucide-react";
import { addPlace, findDuplicate, getPlace, updatePlace } from "@/lib/store";
import { parseMapPosition, isUrl, mapLinkPlaceId } from "@/lib/capture";
import {
  searchPlaces, nearbyPlaces, resolveMapsLink, getBasicPlace, loadGoogleDetails, newSession, pickSuggestion, suggestPlaces,
  type GooglePlace, type PlaceSuggestion,
} from "@/lib/places";
import { tagsFromGoogleTypes } from "@/lib/googleTags";
import { pushBack } from "@/lib/backStack";
import { useBack } from "./useBack";
import { TAG_OPTIONS, removedAfter, type CaptureSource, type Tag } from "@/lib/types";
import { searchBias, noteGpsFix, noteGeoGranted, noteGeoStatus } from "@/lib/bias";
import { glyphFor } from "./PlaceGlyph";
import Pin from "./Pin";
import { useSheetDrag } from "./useSheetDrag";
import { WHITE_ACTION, INK_PILL, IgDot } from "./placeChrome";

// The + surface = ADDING a place, not searching what's already logged (that's
// the search dock). It opens on one field — the map's search dock, continued —
// which takes a name (Google text search) or a pasted Maps link (short goo.gl
// links resolve server-side) alike; "pin where I am" sits under it as the one
// other way in, reverse-matched to the real places around you (raw GPS is only
// the fallback). Every route ends on the same confirm screen, where the pick is
// shown as the sticker it is about to become on the map.
type Mode = "search" | "nearby" | "confirm";

// A picked-but-not-yet-saved place. `commit()` creates it and returns its id;
// `backTo` is the route to return to if you back out of confirm. `baseTags` is
// whatever Google implied MINUS the type — the type is picked on the confirm
// screen, so it is passed back in separately rather than baked in here.
type Pending = {
  name: string;
  sub?: string;
  backTo: Mode;
  baseTags: Tag[];
  seedTypes: string[]; // Google's guess at the type, pre-selected but editable
  pin?: { lat: number; lng: number };
  googlePick?: { id: string; partial: boolean };
  commit: (notes: string, reelUrl: string | undefined, types: string[], name: string) => string;
};

const TITLES: Record<Mode, string> = {
  search: "Add a place",
  nearby: "Around you",
  confirm: "Save it",
};

export type AddedOpts = {
  duplicate?: boolean;
  beenAlready?: boolean;
  // A shared reel on a place already saved: "added" to it, or "kept" the one it had.
  reel?: "added" | "kept";
};

export default function AddPlaceSheet({
  open,
  onClose,
  onAdded,
  initialQuery,
  initialReel,
}: {
  open: boolean;
  onClose: () => void;
  onAdded: (id: string, opts?: AddedOpts) => void;
  initialQuery?: string;
  // A reel shared in from another app (Android's share sheet, lib/share.ts):
  // the link is already known, so the sheet opens straight on the name.
  initialReel?: string;
}) {
  const [mode, setMode] = useState<Mode>("search");
  const [q, setQ] = useState(initialQuery ?? "");
  const [search, setSearch] = useState<{ query: string; session: string; results: PlaceSuggestion[]; error?: string } | null>(null);
  const session = useRef("");
  const pickInFlight = useRef<object | null>(null);
  const [picking, setPicking] = useState<string | null>(null); // the suggestion being opened
  const [pickFailed, setPickFailed] = useState(false);
  const cancelPick = () => {
    pickInFlight.current = null;
    setPicking(null);
    setPickFailed(false);
  };
  const locateRun = useRef(0);
  const [retry, setRetry] = useState(0);
  const [pinName, setPinName] = useState("");
  const [manualPin, setManualPin] = useState(false);
  const [dupe, setDupe] = useState<{ id: string; name: string } | null>(null);
  // Keyed by the exact URL it resolved, so a changed input never shows stale
  // results and the effect body never sets state synchronously.
  const [resolved, setResolved] = useState<{
    q: string;
    approximate: boolean;
    name: string | null;
    results: GooglePlace[];
    coords: { lat: number; lng: number } | null;
  } | null>(null);
  const [nearby, setNearby] = useState<{ lat: number; lng: number; results: GooglePlace[]; accuracy?: number } | null>(null);
  const [locating, setLocating] = useState(false);
  const [geoError, setGeoError] = useState<string | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [pickedRating, setPickedRating] = useState<{ id: string; rating: number | null; limited: boolean } | null>(null);
  const googlePick = pending?.googlePick;
  useEffect(() => {
    if (!open || mode !== "confirm" || !googlePick || googlePick.partial) return;
    let current = true;
    void loadGoogleDetails(googlePick.id).then(({ details, limited }) => {
      if (current) setPickedRating({ id: googlePick.id, rating: details?.googleRating ?? null, limited });
    });
    return () => { current = false; };
  }, [open, mode, googlePick]);
  const rating = pickedRating?.id === googlePick?.id ? pickedRating?.rating : null;
  const detailsLimited = googlePick?.partial || (pickedRating?.id === googlePick?.id && pickedRating?.limited);

  const [note, setNote] = useState("");
  const [reel, setReel] = useState(initialReel ?? ""); // optional Instagram reel link, taken on confirm
  // What kind of place this is. Seeded from Google's types where it knows, but
  // always editable and always offered — this app maps viewpoints and museums,
  // not only somewhere to eat, and Google is silent on plenty of them.
  const [types, setTypes] = useState<string[]>([]);
  const edited = !!pending && (!!note.trim() || (!!pending.pin && pinName !== (pending.name === "Pinned location" ? "" : pending.name)) || reel.trim() !== (initialReel ?? "") ||
    types.length !== pending.seedTypes.length || types.some((t) => !pending.seedTypes.includes(t)));
  const close = () => {
    if (edited && !window.confirm("Discard this place?")) return false;
    locateRun.current++;
    cancelPick();
    onClose();
    return true;
  };

  // Escape mirrors the Back button rather than closing outright: this sheet is
  // a couple of screens deep (search/nearby → confirm) and a blunt dismiss
  // halfway through would throw away a place you'd already picked. Step back
  // one level; from the field, leave. Same target the ArrowLeft uses.
  const requestClose = useEffectEvent(() => { close(); });
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (mode === "search") requestClose();
      else setMode(mode === "confirm" && pending ? pending.backTo : "search");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, mode, pending]);
  // The phone's Back steps back a screen, as the arrow does.
  const viaNearby = mode === "nearby" || (mode === "confirm" && pending?.backTo === "nearby");
  const backOut = useEffectEvent(() => close());
  useEffect(() => {
    if (!open) return;
    let active = true;
    let release = pushBack(onBack);
    // "Keep editing" puts the entry back, or the next Back would leave the app.
    function onBack() {
      if (!backOut()) queueMicrotask(() => { if (active) release = pushBack(onBack); });
    }
    return () => { active = false; release(); };
  }, [open]);
  useBack(open && viaNearby, () => setMode("search"));
  useBack(open && mode === "confirm", () => setMode(pending?.backTo ?? "search"));
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => () => { pickInFlight.current = null; locateRun.current++; }, [open]);
  const { sheetRef, handleProps } = useSheetDrag(close);

  // Focus the field whenever the search screen is showing (mounted fresh each
  // open, so state starts there — no reset effect needed).
  useEffect(() => {
    if (mode === "search") inputRef.current?.focus();
  }, [mode]);

  // One field, three readings: a URL resolves as a link, "lat, lng" pins
  // straight away, anything else is a name to search.
  const query = q.trim();
  const urlMode = isUrl(query);
  const localCoords = query ? parseMapPosition(query) : null;
  const showResults = open && mode === "search" && !urlMode && !localCoords && query.length >= 2;

  const currentSearch = search?.query === query ? search : null;
  const gResults = currentSearch?.results ?? [];
  const gLoading = showResults && !currentSearch;

  // Google's suggestions (debounced), biased to where you are. Only "new"
  // places here — no local list, so the + never re-surfaces what you've logged.
  // All state writes happen inside the deferred callback; the render gates on
  // `showResults` so stale results never show once the query drops below 2.
  useEffect(() => {
    if (!showResults) return;
    const ctrl = new AbortController();
    let active = true;
    const t = setTimeout(async () => {
      if (!active) return;
      const token = session.current ||= newSession();
      const { results, error } = await suggestPlaces(query, token, { center: searchBias(), signal: ctrl.signal });
      if (active && !ctrl.signal.aborted && session.current === token) {
        setSearch({ query, session: token, results, error });
      }
    }, 350);
    return () => {
      active = false;
      ctrl.abort();
      clearTimeout(t);
    };
  }, [query, showResults, retry]);

  // Pasted URL → expand server-side. Try its place id before searching by name.
  // All state writes are deferred into the timeout (React 19 lint) and keyed to
  // the query, so stale resolutions never leak onto a changed input.
  useEffect(() => {
    if (!open || mode !== "search" || !urlMode) return;
    let active = true;
    const t = setTimeout(async () => {
      if (!active) return;
      const r = await resolveMapsLink(query);
      if (!active) return;
      const coords = r.lat != null && r.lng != null ? { lat: r.lat, lng: r.lng } : null;
      const exact = r.placeId ? (await getBasicPlace(r.placeId, AbortSignal.timeout(12000))).place : null;
      if (!active) return;
      let results: GooglePlace[] = exact ? [exact] : [];
      if (!exact && r.name) {
        // The link's own coordinates beat everything when it carried any.
        ({ results } = await searchPlaces(r.name, coords ?? searchBias()));
        if (!active) return;
      }
      setResolved({ q: query, results, coords, approximate: !!r.approximate, name: r.name });
    }, 500);
    return () => {
      active = false;
      clearTimeout(t);
    };
  }, [open, mode, urlMode, query]);

  const link = urlMode && resolved?.q === query ? resolved : null;
  const resolving = urlMode && !link;
  const linkResults = link?.results ?? [];
  const resolveFailed = !!link && !linkResults.length && !link.coords;

  if (!open) return null;

  const finish = (id: string, opts?: AddedOpts) => {
    onAdded(id, opts);
    onClose();
  };

  // A shared reel that turns out to be about a place already on your map goes
  // onto that place — unless it already has a reel, which is never replaced
  // silently (the old link was saved on purpose).
  const finishDuplicate = (id: string, beenAlready = false) => {
    if (!initialReel) return finish(id, { duplicate: true, beenAlready });
    const existing = getPlace(id)?.reelUrl;
    if (!existing) updatePlace(id, { reelUrl: initialReel });
    finish(id, { duplicate: true, beenAlready, reel: existing ? "kept" : "added" });
  };

  // Move to the confirm screen (type + optional note), unless it's already saved.
  const toConfirm = (
    name: string,
    sub: string | undefined,
    backTo: Mode,
    baseTags: Tag[],
    seedTypes: string[],
    commit: (notes: string, reelUrl: string | undefined, chosen: string[], name: string) => string,
    pin?: { lat: number; lng: number },
    googlePick?: Pending["googlePick"]
  ) => {
    cancelPick();
    locateRun.current++;
    setLocating(false);
    setManualPin(false);
    setDupe(null);
    // Going back and picking the same place again keeps what was typed for it.
    const same = !!pending && (googlePick
      ? pending.googlePick?.id === googlePick.id
      : !!pin && pending.pin?.lat === pin.lat && pending.pin?.lng === pin.lng);
    if (!same) {
      setPinName(name === "Pinned location" ? "" : name);
      setNote("");
      // A shared reel is the reason this sheet opened; it survives picking a place.
      setReel(initialReel ?? "");
      setTypes(seedTypes);
    }
    setPickedRating(null);
    setPending({ name, sub, backTo, baseTags, seedTypes, commit, pin, googlePick });
    setMode("confirm");
  };

  const addAt = (lat: number, lng: number, name: string, source: CaptureSource, backTo: Mode, approximate = false) => {
    toConfirm(name, undefined, backTo, [], [], (notes, reelUrl, chosen, enteredName) =>
      addPlace({
        googlePlaceId: null,
        name: enteredName || name,
        approxLocation: approximate,
        address: "",
        lat,
        lng,
        status: "watchlist",
        myRating: null,
        myBudgetPerPerson: null,
        notes,
        reelUrl,
        tags: chosen.map((value) => ({ namespace: "type" as const, value })),
        source,
      }).id, { lat, lng }
    );
    setManualPin(true);
  };

  const addGoogle = (r: GooglePlace, backTo: Mode, partial = false) => {
    const dup = findDuplicate({ googlePlaceId: r.placeId, name: r.name, lat: r.lat, lng: r.lng });
    if (dup) return finishDuplicate(dup.id);
    // Google's guess splits two ways: the type seeds the chips (editable), and
    // everything else it inferred (cuisine, staple…) rides along untouched.
    const derived = tagsFromGoogleTypes(r.googleTypes);
    const seedTypes = derived.filter((t) => t.namespace === "type").map((t) => t.value);
    const baseTags = derived.filter((t) => t.namespace !== "type");
    toConfirm(r.name, [r.area, r.address].filter(Boolean).join(" · "), backTo, baseTags, seedTypes, (notes, reelUrl, chosen) => {
      const place = addPlace({
        googlePlaceId: r.placeId,
        name: r.name,
        address: r.address,
        area: r.area,
        city: r.city,
        lat: r.lat,
        lng: r.lng,
        status: "watchlist",
        myRating: null,
        myBudgetPerPerson: null,
        notes,
        reelUrl,
        // What you picked on the confirm screen, plus the rest of what Google
        // implied — searchable immediately either way.
        tags: [...chosen.map((value) => ({ namespace: "type" as const, value })), ...baseTags],
        removedTags: removedAfter(undefined, derived, [...chosen.map((value) => ({ namespace: "type" as const, value })), ...baseTags]),
        googleTypes: r.googleTypes,
        source: "search",
      });
      return place.id;
    }, undefined, { id: r.placeId, partial });
  };

  // A suggestion is only a name. Fetch the place it stands for, then carry on
  // as for any other result.
  const pickSuggested = async (s: PlaceSuggestion) => {
    if (pickInFlight.current || !currentSearch || currentSearch.session !== session.current) return;
    const dup = findDuplicate({ googlePlaceId: s.placeId, name: "", lat: 0, lng: 0 });
    if (dup) return finishDuplicate(dup.id);
    const mine = {};
    pickInFlight.current = mine;
    session.current = "";
    setPicking(s.placeId);
    setPickFailed(false);
    const got = await pickSuggestion(s.placeId, currentSearch.session);
    if (pickInFlight.current !== mine) return;
    pickInFlight.current = null;
    setPicking(null);
    if (!got) {
      setPickFailed(true);
      return;
    }
    addGoogle(got.place, "search", got.partial);
  };

  const saveConfirm = (beenAlready = false) => {
    if (!pending) return;
    const name = pinName.trim() || pending.name;
    if (pending.pin) {
      const existing = findDuplicate({ ...pending.pin, name });
      if (existing) {
        // Anything typed here would be lost by jumping to the other pin.
        if (note.trim() || reel.trim() !== (initialReel ?? "")) return setDupe({ id: existing.id, name: existing.name });
        return finishDuplicate(existing.id, beenAlready);
      }
    }
    finish(pending.commit(note.trim(), reel.trim() || undefined, types, name), { beenAlready });
  };

  // "Pin where I am": reverse-match the GPS fix to the real places around it.
  // Only if nothing matches (or there's no API key) does it fall back to a raw
  // dropped pin — location is used for the lookup, not stored as the place.
  const pinHere = () => {
    if (!("geolocation" in navigator)) {
      setGeoError("Location isn’t available on this device.");
      return;
    }
    setGeoError(null);
    setLocating(true);
    const run = ++locateRun.current;
    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        const { latitude: lat, longitude: lng, accuracy } = pos.coords;
        // The one place the app is allowed to ask for location is also the only
        // proof of permission some browsers will ever give us — bank both the
        // fix and the fact that it was granted. See lib/bias.ts.
        noteGpsFix({ lat, lng });
        noteGeoStatus("granted");
        noteGeoGranted();
        const { results } = await nearbyPlaces(lat, lng, accuracy);
        // You typed, picked or left while this was looking.
        if (run !== locateRun.current) return;
        setLocating(false);
        if (results.length) {
          cancelPick();
          setNearby({ lat, lng, results, accuracy });
          setMode("nearby");
        } else {
          addAt(lat, lng, "Pinned location", "manual", "search");
        }
      },
      (err) => {
        if (run !== locateRun.current) return;
        setLocating(false);
        setGeoError(
          err.code === err.PERMISSION_DENIED
            ? "Location permission denied."
            : "Couldn’t get your location — try again."
        );
      },
      { enableHighAccuracy: true, timeout: 10_000 }
    );
  };

  // While a link is still being read, an exact point already in it can be used.
  const early = localCoords && !localCoords.approximate && (!urlMode || !mapLinkPlaceId(new URL(query))) ? localCoords : null;
  const coords = urlMode ? (link ? link.coords ?? localCoords : early) : localCoords;
  const approximate = !!(link?.coords ? link.approximate : localCoords?.approximate);
  // The glyph the sticker will carry: the type picked on this screen, else
  // whatever Google implied. A lucide icon is a component, so it is rendered
  // with createElement rather than as a JSX tag chosen during render.
  const pendingGlyph = pending
    ? createElement(
        glyphFor({ tags: [...types.map((value) => ({ namespace: "type" as const, value })), ...pending.baseTags] }),
        { size: 16, strokeWidth: 2.25 }
      )
    : null;

  return (
    <div className="fixed inset-0 z-50" style={{ background: "rgba(10,8,12,0.64)" }} onClick={close}>
      <div
        ref={sheetRef}
        className="scroll-quiet absolute inset-x-0 bottom-0 max-h-[94dvh] overflow-y-auto pb-[max(1.5rem,env(safe-area-inset-bottom))]"
        style={{
          background: "var(--bg-raised)",
          borderTopLeftRadius: "var(--radius-lg)",
          borderTopRightRadius: "var(--radius-lg)",
          boxShadow: "var(--shadow-sheet)",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* handle + header */}
        <div className="sticky top-0 z-10 px-5 pt-2" style={{ background: "var(--bg-raised)" }}>
          <div {...handleProps} className="flex cursor-grab touch-none justify-center pb-3 pt-0.5">
            <span className="h-[5px] w-10 rounded-full" style={{ background: "var(--ink-line)" }} />
          </div>
          <div className="flex items-center justify-between pb-3">
            <div className="flex min-w-0 items-center gap-2.5 pr-2">
              {mode !== "search" && (
                <button
                  onClick={() => setMode(mode === "confirm" && pending ? pending.backTo : "search")}
                  aria-label="Back"
                  className="press grid h-8 w-8 place-items-center rounded-full"
                  style={{ background: "rgba(255,255,255,0.07)", color: "var(--text-secondary)" }}
                >
                  <ArrowLeft size={15} strokeWidth={2.25} />
                </button>
              )}
              <h1
                className="text-[22px] font-medium leading-none tracking-[-0.01em]"
                style={{ fontFamily: "var(--font-display)", color: "var(--text-primary)" }}
              >
                {mode === "confirm" && pending && !manualPin ? pending.name : TITLES[mode]}
              </h1>
            </div>
            <button
              onClick={close}
              aria-label="Close"
              className="press grid h-8 w-8 place-items-center rounded-full"
              style={{ background: "rgba(255,255,255,0.07)", color: "var(--text-secondary)" }}
            >
              <X size={14} strokeWidth={2.25} />
            </button>
          </div>
        </div>

        <div className="px-5 pt-1">
          {mode === "search" && (
            <div className="pb-2">
              {initialReel && reel === initialReel && (
                <p className="mb-3 flex items-center gap-1.5 text-[12.5px]" style={{ color: "var(--text-tertiary)" }}>
                  <Clapperboard size={13} strokeWidth={2.25} style={{ color: "var(--accent)" }} />
                  Reel attached — now find the place it’s about
                </p>
              )}
              {/* the field: the map's search dock, continued */}
              <div
                className="flex h-12 items-center gap-2.5 pl-4 pr-3"
                style={{ background: "var(--bg-elevated)", border: "1px solid var(--border-strong)", borderRadius: "var(--radius-chip)" }}
              >
                <Search size={17} strokeWidth={2.25} className="shrink-0" style={{ color: "var(--accent)" }} />
                <input
                  ref={inputRef}
                  value={q}
                  onChange={(e) => {
                    const value = e.target.value;
                    if (value.trim() !== query) { cancelPick(); locateRun.current++; setLocating(false); setSearch(null); setResolved(null); }
                    setQ(value);
                  }}
                  placeholder="Name, or a Google Maps link"
                  className="min-w-0 flex-1 bg-transparent text-[16px] outline-none"
                  style={{ color: "var(--text-primary)" }}
                />
                {/* fixed slot — the spinner never nudges the field */}
                <span className="grid h-4 w-4 shrink-0 place-items-center">
                  {((showResults && gLoading) || (urlMode && resolving)) && (
                    <Loader2 size={15} className="animate-spin" style={{ color: "var(--text-tertiary)" }} />
                  )}
                </span>
              </div>

              <div className="mt-2.5 flex flex-wrap items-center gap-2">
                <button
                  onClick={pinHere}
                  disabled={locating}
                  className="press inline-flex h-11 items-center gap-1.5 px-4 text-[13px] font-semibold disabled:opacity-70"
                  style={INK_PILL}
                >
                  {locating ? <Loader2 size={15} className="animate-spin" /> : <LocateFixed size={15} strokeWidth={2.25} style={{ color: "var(--accent)" }} />}
                  {locating ? "Finding places around you…" : "Pin where I am"}
                </button>
                {geoError && (
                  <span className="text-[12.5px]" style={{ color: "var(--s-favorite)" }}>{geoError}</span>
                )}
              </div>

              {/* The panel holds its height from the moment this screen opens,
                  not from the first result. The sheet is bottom-anchored, so a
                  panel that only appears on the second keystroke shoves the
                  field — and the thumb already resting on it — a third of the
                  screen upward mid-word. Reserved up front, only the CONTENTS
                  switch as you type. CommandPalette's list does the same. */}
              <div className="scroll-quiet mt-3 flex h-[42vh] flex-col overflow-y-auto">
                {!showResults && !urlMode && !coords && (
                  <p className="px-1 py-5 text-center text-[13px] leading-relaxed" style={{ color: "var(--text-tertiary)" }}>
                    Saw it in a reel? Type the name.
                    <br />
                    Or paste any Google Maps link someone sent.
                  </p>
                )}
                {showResults && pickFailed && (
                  <div role="alert" className="py-3 text-center text-sm">
                    Couldn’t open that place.
                    <button className="press ml-2 underline" onClick={() => { setPickFailed(false); setSearch(null); setRetry((n) => n + 1); }}>Try again</button>
                  </div>
                )}
                {showResults && gResults.map((r) => (
                  <ResultRow key={r.placeId} r={r} busy={picking === r.placeId} onPick={() => void pickSuggested(r)} />
                ))}
                {showResults && currentSearch?.error && (
                  <div role="status" className="py-4 text-center text-sm">
                    Google search is unavailable.
                    <button className="press ml-2 underline" onClick={() => { setSearch(null); setRetry((n) => n + 1); }}>Retry</button>
                  </div>
                )}
                {showResults && currentSearch && !currentSearch.error && gResults.length === 0 && (
                  <p className="px-1 py-5 text-center text-[13px]" style={{ color: "var(--text-tertiary)" }}>
                    No matches — check the spelling or paste a link instead.
                  </p>
                )}

                {linkResults.map((r) => (
                  <ResultRow key={r.placeId} r={r} onPick={() => addGoogle(r, "search")} />
                ))}
                {coords && linkResults.length === 0 && (
                  <button
                    onClick={() => addAt(coords.lat, coords.lng, link?.name || "Pinned location", "paste", "search", approximate)}
                    className="press mt-1 flex h-12 w-full items-center gap-2.5 px-4"
                    style={WHITE_ACTION}
                  >
                    <Navigation2 size={16} strokeWidth={2.5} />
                    <span className="text-[14.5px] font-semibold">{approximate ? "Use approximate map center" : "Pin this location"}</span>
                    <span className="ml-auto text-[11.5px]" style={{ fontFamily: "var(--font-mono)", opacity: 0.6 }}>
                      {coords.lat.toFixed(4)}, {coords.lng.toFixed(4)}
                    </span>
                  </button>
                )}
                {urlMode && !coords && linkResults.length === 0 && (
                  <p className="px-1 py-5 text-center text-[13px]" style={{ color: "var(--text-tertiary)" }}>
                    {resolveFailed ? "Couldn’t read that link — try the place’s name instead." : "Reading the link…"}
                  </p>
                )}
              </div>
            </div>
          )}

          {mode === "nearby" && nearby && (
            <div className="pb-2">
              <p className="mb-1 text-[13px]" style={{ color: "var(--text-secondary)" }}>
                Pick the one you’re at.
              </p>
              {/* GPS on the first fix (or indoors) can land 100s of m off —
                  say so rather than let a wrong pick look confident. */}
              {nearby.accuracy != null && nearby.accuracy > 300 && (
                <p className="mb-1 text-[12px]" style={{ color: "var(--s-favorite)" }}>
                  Location is approximate (±{Math.round(nearby.accuracy)}m) — pick carefully, or drop a pin instead.
                </p>
              )}
              <div className="flex flex-col">
                {nearby.results.map((r) => (
                  <ResultRow key={r.placeId} r={r} onPick={() => addGoogle(r, "nearby")} />
                ))}
              </div>
              <button
                onClick={() => addAt(nearby.lat, nearby.lng, "Pinned location", "manual", "nearby")}
                className="press mt-3 inline-flex h-10 items-center gap-1.5 text-[13px] font-medium"
                style={{ color: "var(--text-tertiary)" }}
              >
                <MapPin size={14} /> None of these — just drop a pin here
              </button>
            </div>
          )}

          {mode === "confirm" && pending && (
            <div className="pb-2">
              {/* what lands on the map: the sticker, on a scrap of the paper */}
              <div
                className="grid h-[66px] w-full place-items-center overflow-hidden"
                style={{
                  borderRadius: "var(--radius)",
                  background: "radial-gradient(rgba(20,16,24,0.13) 1px, transparent 1.2px) 0 0 / 14px 14px, #f3f3f0",
                }}
              >
                <div className="pointer-events-none max-w-[86%]">
                  <Pin
                    name={manualPin ? pinName.trim() || pending.name : pending.name}
                    glyph={pendingGlyph}
                    color="var(--s-watchlist)"
                    active
                    maxWidth={240}
                  />
                </div>
              </div>
              {manualPin && <input aria-label="Place name" className="mt-3 w-full bg-transparent px-4 py-2.5 text-base outline-none" style={{ borderRadius: "var(--radius)", border: "1px solid var(--border-strong)", color: "var(--text-primary)" }} value={pinName} placeholder="Name this place" onChange={(e) => { setDupe(null); setPinName(e.target.value); }} />}
              {dupe && (
                <p role="alert" className="mt-2 text-[13px] leading-snug" style={{ color: "var(--text-secondary)" }}>
                  {dupe.name} is already pinned here. Use a different name, or{" "}
                  <button className="press underline" onClick={() => finishDuplicate(dupe.id)}>open that one</button> without this note.
                </p>
              )}
              {pending.sub && (
                <p className="mt-2.5 text-center text-sm leading-snug" style={{ color: "var(--text-secondary)" }}>
                  {pending.sub}
                </p>
              )}

              {(rating != null || detailsLimited) && (
                <p className="mt-1 flex items-center justify-center gap-1 text-[12.5px]" style={{ color: "var(--text-secondary)" }}>
                  {rating != null && <><Star size={11} fill="currentColor" /> {rating.toFixed(1)} · </>}
                  Google Maps{detailsLimited ? " · Limit reached" : ""}
                </p>
              )}

              {/* What kind of place. Asked every time rather than inferred and
                  hidden: this map is for viewpoints and museums as much as for
                  dinner, and Google has no type at all for plenty of them.
                  Pre-selected where Google was confident, always editable. */}
              <p className="mt-5 text-[13.5px]" style={{ color: "var(--text-secondary)" }}>What kind of place is it?</p>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {TAG_OPTIONS.type.map((v) => {
                  const on = types.includes(v);
                  return (
                    <button
                      key={v}
                      onClick={() => setTypes((prev) => (on ? prev.filter((x) => x !== v) : [...prev, v]))}
                      className="press inline-flex items-center gap-1 px-3 py-[7px] text-[13px] font-medium transition-colors"
                      style={{
                        borderRadius: "var(--radius-chip)",
                        background: on ? "oklch(0.97 0 0)" : "rgba(255,255,255,0.07)",
                        color: on ? "oklch(0.16 0.006 260)" : "var(--text-secondary)",
                      }}
                    >
                      {on && <Check size={11} strokeWidth={3} />}
                      {labelOf(v)}
                    </button>
                  );
                })}
              </div>

              {/* optional one-liner — the assistant reads this. No autoFocus:
                  the type chips sit above it, and a keyboard opening on arrival
                  would cover the question you're meant to answer first. */}
              <textarea
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="Why you saved it — “the courtyard looked unreal”"
                rows={2}
                className="mt-5 w-full resize-none bg-transparent pb-2 text-[16px] italic leading-snug outline-none"
                style={{ fontFamily: "var(--font-serif)", color: "var(--text-primary)", borderBottom: "1px solid var(--border-strong)" }}
              />

              {/* optional reel link — most saves start on a reel; this is the
                  "go back and see why" handle, shown later as Watch on Instagram */}
              <div className="mt-2 flex items-center gap-2.5" style={{ borderBottom: "1px solid var(--border-strong)" }}>
                {/* Once a link is in, its dot is the way to open it and check
                    it is about the place you picked — a shared reel arrives
                    unseen by this sheet. */}
                {reel.trim() ? (
                  <a
                    href={/^https?:\/\//i.test(reel.trim()) ? reel.trim() : `https://${reel.trim()}`}
                    target="_blank"
                    rel="noreferrer"
                    aria-label="Watch the reel"
                    className="press grid h-11 w-8 shrink-0 place-items-center"
                  >
                    <IgDot size={18} />
                  </a>
                ) : (
                  <Clapperboard size={16} strokeWidth={2} className="shrink-0" style={{ color: "var(--text-tertiary)" }} />
                )}
                <input
                  value={reel}
                  onChange={(e) => setReel(e.target.value)}
                  inputMode="url"
                  placeholder="The reel it came from — optional"
                  className="min-w-0 flex-1 bg-transparent py-3 text-[14px] outline-none"
                  style={{ color: "var(--text-primary)" }}
                />
              </div>

              <button
                onClick={() => saveConfirm()}
                className="press mt-5 flex h-12 w-full items-center justify-center gap-2 text-[14.5px] font-bold"
                style={WHITE_ACTION}
              >
                <Check size={16} strokeWidth={2.75} /> Save to watchlist
              </button>
              <button
                onClick={() => saveConfirm(true)}
                className="press mt-1 flex h-11 w-full items-center justify-center gap-1.5 text-[13.5px] font-semibold"
                style={{ color: "var(--text-secondary)" }}
              >
                I’ve already been here
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// One Google result — shared by search, link, and nearby. Drawn as the pin it
// would become: the watchlist disc with the type Google implied, the name, the
// address, the reference numbers in mono. Rows are separated by a hairline, not
// boxed: a list of places, not a list of cards.
function ResultRow({ r, onPick, busy = false }: { r: PlaceSuggestion & Partial<GooglePlace>; onPick: () => void; busy?: boolean }) {
  const glyph = createElement(glyphFor({ tags: tagsFromGoogleTypes(r.googleTypes) }), { size: 18, strokeWidth: 2 });
  return (
    <button
      onClick={onPick}
      aria-busy={busy}
      className="press flex w-full items-center gap-3 py-2.5 text-left"
      style={{ borderTop: "1px solid var(--ink-line)" }}
    >
      <span className="grid h-10 w-10 shrink-0 place-items-center" style={{ borderRadius: 12, background: "var(--s-watchlist)", color: "#fff" }}>
        {glyph}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[15px] font-semibold tracking-[-0.01em]" style={{ color: "var(--text-primary)" }}>
          {r.name}
        </span>
        {r.address && (
          <span className="block truncate text-[12.5px]" style={{ color: "var(--text-tertiary)" }}>
            {r.address}
          </span>
        )}
      </span>
      {busy && <Loader2 size={15} className="ml-auto shrink-0 animate-spin" style={{ color: "var(--text-tertiary)" }} />}
    </button>
  );
}
