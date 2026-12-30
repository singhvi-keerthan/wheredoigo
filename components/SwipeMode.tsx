"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { RotateCcw, Sparkles, X, Heart, Check, SlidersHorizontal, ListChecks } from "lucide-react";
import { usePlaces, addPlace, removePlace, updatePlace, getPlace, toggleNeverAgain } from "@/lib/store";
import {
  searchDineout,
  getDineoutDetails,
  startSwiggyRenew,
  swiggyBusyFor,
  FALLBACK_COORDS,
  type SwiggyRestaurant,
  type SwiggyError,
  type UserCoords,
} from "@/lib/swiggyClient";
import { useIsSiteOwner } from "@/lib/sync/client";
import { biasContext, searchBias, subscribeGeoStatus } from "@/lib/bias";
import { searchPlaces, geocodeArea } from "@/lib/places";
import { openPlaceIds } from "@/lib/openNow";
import type { DecideQuery } from "@/lib/decide";
import { useOpenNow } from "./useOpenNow";
import { buildDeck, nearbyArea, refreshSavedCardPhotos, type DeckCard, type DeckSource } from "@/lib/deck";
import { coverSettled, coverUrl, warmCover } from "@/lib/covers";
import { bumpSkip, resetSkip, decSkip, peekSkip, setSkip } from "@/lib/skips";
import { readNewSwipeMemory, recordNewSwipe, undoNewSwipe, type SwipeDir, type NewSwipeMemory } from "@/lib/swipeMemory";
import { BENGALURU_AREA_OPTIONS } from "@/lib/areas";
import SwipeCard from "./SwipeCard";
import { useCardSwipe, DY_DAMP } from "./useCardSwipe";
import LensPanel, { SourceSwitch, useLens } from "./LensPanel";
import PicksSheet from "./PicksSheet";
import { usePicks, addPick, removePick, clearPicks } from "@/lib/picks";
import { pushBack } from "@/lib/backStack";
import { askOnOpen, setAskOnOpen } from "@/lib/entryPref";

const SWIPE_THRESHOLD = 92; // px past which a release commits (horizontal)
const EXIT_MS = 240;
// A fast flick commits before the distance threshold — so a confident wrist
// flick sends the card without dragging it all the way across.
const FLICK_VELOCITY = 0.55; // px/ms
const FLICK_MIN = 44; // px — ignore taps / jitter below this travel
// The deck is the screen, not a card on it.
//
// It was inset 10px on every side — a rounded, bordered, shadowed rectangle
// sitting on a near-black field — and read as a card floating on the phone
// rather than as the app. Framing it under the masthead (which fixed a photo
// that used to start above the status bar) only made that worse: more gutter,
// more float. So the gutters are gone. The photo runs to both edges and to the
// bottom of the glass, and the only inset left is the top — where the app's own
// name sits, on the app's own surface, which reads as chrome instead of as a
// gap.
//
// What that costs: the next card no longer peeks out from behind the top one.
// The deck says "deck" through motion instead — the deal on arrival, and the
// card that scales up behind the one you just sent away.
//
const OUT_MS = 190; // the mode's own fade-out, before AppShell unmounts it
// How many covers to have in hand ahead of the top card (lib/covers.ts). The
// stack itself mounts three; warming further ahead is what keeps a quick run
// of swipes from ever catching a card without its picture.
const COVERS_AHEAD = 6;

// ---- the opening beat -----------------------------------------------------
// Every run of the deck opens the same way: the cards are dealt, then the two
// decisions introduce themselves by DOING them — the top card leans left under
// a Nope stamp, comes back, leans right under the other one. Then the controls
// retire and the deck is yours. They are a coach, not furniture: a permanent
// pair of buttons under a gesture-first surface just tells you, every second of
// every session, that the gesture wasn't obvious. Any touch or key skips the
// whole thing instantly — the first person who already knows never sits
// through it twice.
const DEAL_MS = 700; // cards land (0.52s animation + 120ms of stagger)
const FAN_MS = 790; // the reveal's beat 6 (0.66s animation + 110ms of stagger)
const COACH_AT = 640;
const DEMO_LEFT_IN = 900;
const DEMO_LEFT_OUT = 1400;
const DEMO_RIGHT_IN = 1650;
const DEMO_RIGHT_OUT = 2150;
const COACH_FADE = 2500;
const COACH_GONE = 2860;
// How far the demo leans the card. Kept small on purpose: the card is only
// 10px narrower than the screen on each side, so a lean big enough to feel like
// a swipe slices the place's own name off the edge — it reads as breakage when
// the card is holding still rather than travelling. 24px plus a degree and a
// half is a lean; the stamp and the lit button carry the rest of the meaning.
// The coach bar's own height. It used to live on the card as reserved padding,
// because the buttons were permanent and the card had to stay clear of them.
// Nothing is reserved now — the bar floats over the card for its couple of
// seconds and the card's content runs the full height either side of that.
const COACH_BAR_H = 124;
const DEMO_DX = 24;
const DEMO_ROT = 0.07; // deg per px of lean
type Phase = "deal" | "coach" | "done";

// placeId → reverse a real add on undo; skipId → the place whose skip count the
// undo has to put right; restoreSkip → the exact count to put back (a right
// swipe RESETS the count, and neither decSkip nor a second reset can undo that),
// absent when the swipe merely bumped it and a decrement is the reverse.
type UndoEntry = {
  key: string;
  placeId: string | null;
  skipId?: string;
  restoreSkip?: number;
  newSwipe?: { restaurant: SwiggyRestaurant; dir: SwipeDir };
  // The place this swipe NEWLY picked (lib/picks.ts) — undo takes the pick
  // back. Absent when the yes only re-confirmed a pick already on the list,
  // which undo must leave alone.
  pick?: string;
};

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const sync = () => setReduced(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);
  return reduced;
}

const normName = (v: string) => v.toLowerCase().replace(/[^a-z0-9]/g, "");

// Either name containing the other whole. Prefix rules break on the honorifics
// and branch suffixes these two catalogues disagree about.
const nameCarries = (a: string, b: string) => {
  const x = normName(a);
  const y = normName(b);
  return x !== "" && y !== "" && (x.includes(y) || y.includes(x));
};

// Swiggy publishes no restaurant coordinates (see the note on SwiggyRestaurant),
// so a saved Swiggy find has no position of its own. Google does know it: one
// Text Search on "<name>, <area>" returns coordinates AND a placeId — which
// also upgrades the record off the null googlePlaceId the Swiggy path used to
// store, so its details can load when opened.
//
// Deliberately fire-and-forget and AFTER the place exists: a swipe must never
// wait on a network call. The place is stored at your own position and the pin
// moves to the real one a moment later.
async function fixSwiggyPosition(placeId: string, r: SwiggyRestaurant) {
  const query = [r.name, r.area].filter(Boolean).join(", ");
  const { results, error } = await searchPlaces(query, searchBias());
  if (error) {
    // A failed request is not "no such restaurant" — don't let it fall through
    // to the centroid as though Google had answered.
    console.warn("[swiggy] position lookup failed", error);
    return;
  }
  const hit = results[0];
  // Text Search returns a plausible neighbour when it can't find the exact
  // place, and a confidently wrong pin is worse than a vague one — so the names
  // must contain one another whole, in either direction. A leading-prefix rule
  // failed real cases: Google answers "Bengaluru Brewery" for "The Bengaluru
  // Brewery", and "Toit" for "Toit - Indiranagar".
  if (hit && nameCarries(hit.name, r.name)) {
    if (!getPlace(placeId)) return; // undone while we were away
    // Google knows exactly where it is — the pin is no longer a guess.
    updatePlace(placeId, { lat: hit.lat, lng: hit.lng, googlePlaceId: hit.placeId, approxLocation: false });
    return;
  }

  // Google has never heard of it, or what it found isn't it. Leaving the seed
  // in place would pin the restaurant at YOUR position — and with no
  // googlePlaceId the enrichment path never runs, so it would sit at your house
  // forever, indistinguishable from a real pin. The locality centroid is still
  // approximate, but it's approximate in the neighbourhood the card already
  // names, which is the honest version of "we don't know exactly where".
  if (!r.area) return;
  const centroid = await geocodeArea(r.area);
  // removePlace is a soft delete, and updatePlace patches by id regardless — so
  // a right-swipe you immediately undid would otherwise get these coordinates
  // written into its tombstone, bumping updatedAt and making the deleted row
  // the newer record on the next sync push.
  if (centroid && getPlace(placeId)) updatePlace(placeId, { lat: centroid.lat, lng: centroid.lng });
}

// Maps a Swiggy result to the app's Place shape — same mapping the old Swiggy
// panel used, so a swipe-saved find is consistent with places added any way.
function saveNew(r: SwiggyRestaurant, seed: UserCoords): string {
  const created = addPlace({
    googlePlaceId: null,
    name: r.name,
    address: r.address,
    area: r.area,
    // A Place must have a position, and holding the save until Google answers
    // would put a round-trip inside the swipe — so seed with where you are and
    // let fixSwiggyPosition correct it.
    lat: r.lat ?? seed.lat,
    lng: r.lng ?? seed.lng,
    // Seeded from your position, so it's a guess until fixSwiggyPosition says
    // otherwise — and it stays a guess if Google can only find the locality.
    approxLocation: r.lat == null || r.lng == null,
    status: "watchlist",
    myRating: null,
    swiggyRating: r.rating,
    myBudgetPerPerson: null,
    notes: "",
    tags: r.cuisines.map((c) => ({ namespace: "cuisine" as const, value: c })),
    source: "swiggy",
    swiggyId: r.id,
  });
  // Fire-and-forget, but never unhandled: updatePlace writes to localStorage,
  // which throws on a full or read-only store.
  if (r.lat == null || r.lng == null) {
    void fixSwiggyPosition(created.id, r).catch((e) =>
      console.warn("[swiggy] position lookup failed", e)
    );
  }
  return created.id;
}

// Swipe mode — one of the app's two ways of looking at your places, not a
// feature of the other one. There is no mode control in here, or anywhere: the
// wordmark AppShell renders above both modes is the toggle, and it holds its
// position while the world behind it changes. That's what the entrance animates
// around. Because this is a mode and not a destination, it carries its own lens
// (source + ask + filters) instead of being handed one on the way in.
export default function SwipeMode({
  entrance = "deal",
  mastheadBottom,
  closing,
  onModalChange,
  onRequestClose,
  onClosed,
  onOpenSaved,
  onToast,
}: {
  // "fan" = we were opened by the reveal, so the cards are thrown out of its
  // flare (beat 6, see ModeReveal). "deal" = the plain arrival, which is also
  // what every LATER run of the deck uses — a lens change or a reshuffle isn't
  // a reveal and shouldn't pretend to be one.
  entrance?: "fan" | "deal";
  // The bottom of the wordmark's box, in px, measured by AppShell on this
  // device. Not a layout constant — a reading.
  mastheadBottom: number;
  closing: boolean; // AppShell has asked us to leave — play the outro
  onModalChange: (open: boolean) => void;
  onRequestClose: () => void; // Escape, from in here
  onClosed: () => void; // outro finished; safe to unmount
  onOpenSaved: (id: string) => void; // the escape hatch — full place screen
  onToast: (msg: string) => void;
}) {
  const lens = useLens();
  const { source, query, area, searchPlan } = lens;
  const areaCenter = query.areaCenter;
  const [lensOpen, setLensOpen] = useState(false);
  const hours = useOpenNow();
  const { checked: checkedHours, now: checkedAt } = hours;
  // The yeses — where a right swipe leads (lib/picks.ts). Kept across lens
  // changes and reloads; the header counts them, the sheet lists them, and the
  // end of the deck offers them before "Start over".
  const storedPicks = usePicks();
  const [picksOpen, setPicksOpen] = useState(false);
  // Back closes the sheet on top, not the deck under it (his call, 2026-11-07:
  // "Just the filters"). Each open sheet holds one Back entry above the deck's;
  // closing it any other way gives the entry back (lib/backStack.ts).
  useEffect(() => {
    if (!lensOpen) return;
    return pushBack(() => setLensOpen(false));
  }, [lensOpen]);
  useEffect(() => {
    if (!picksOpen) return;
    return pushBack(() => setPicksOpen(false));
  }, [picksOpen]);
  // The two doors on opening: "go wild" deals straight away, "I know what I
  // want" opens the filter editor as a form. Shown unless this device said
  // not to ask (lib/entryPref.ts; the map's menu turns it back on). Either way
  // the deck's own header carries the switch and the filters afterwards, so
  // the doors teach the deck rather than guard it.
  const [doors, setDoors] = useState<"closed" | "doors" | "form">(() => (askOnOpen() ? "doors" : "closed"));
  const [dontAsk, setDontAsk] = useState(false);

  const leaveDoors = () => {
    if (dontAsk) setAskOnOpen(false);
    setDoors("closed");
  };
  const places = usePlaces();
  // Only picks whose place still exists count — a place deleted from the
  // full place screen leaves its pick behind in the ledger, and a header
  // counting ghosts over a sheet with nothing in it is the mismatch Codex
  // caught (2026-10-10). The ledger itself is pruned once the sheet opens.
  const picks = useMemo(() => {
    const live = new Set(places.filter((p) => !p.deletedAt).map((p) => p.id));
    return storedPicks.filter((k) => live.has(k.id));
  }, [storedPicks, places]);
  useEffect(() => {
    if (!picksOpen) return;
    const live = new Set(places.filter((p) => !p.deletedAt).map((p) => p.id));
    for (const k of storedPicks) if (!live.has(k.id)) removePick(k.id);
  }, [picksOpen, storedPicks, places]);
  const reduced = usePrefersReducedMotion();
  // Latest-places snapshot read only at deck-build time — kept in a ref (updated
  // in an effect, never during render) so a mid-session add doesn't reshuffle
  // the stack under the user's thumb.
  const placesRef = useRef(places);
  useEffect(() => {
    placesRef.current = places;
  });

  const seenRef = useRef<Set<string>>(new Set()); // session dismiss/decided ledger
  // Bumped on every deck rebuild. An advance that waited for a cover (see
  // commit) checks it before moving: a deck rebuilt meanwhile owns its own
  // position, and a late advance must not eat its first card.
  const runGen = useRef(0);
  const pile = useRef(0); // moves on only when the deck in hand is replaced
  // True while the booking sheet's Add is waiting on the next card's cover. A
  // swipe has `exiting` to hold the deck still for its own wait; this is the
  // same hold for the add, which has no fly-out to hang it on.
  const advancing = useRef(false);
  const newMemoryRef = useRef<NewSwipeMemory | null>(null);
  if (newMemoryRef.current === null) newMemoryRef.current = readNewSwipeMemory();
  const [deck, setDeck] = useState<DeckCard[]>([]);
  const [pos, setPos] = useState(0);
  const [seed, setSeed] = useState(1);
  const [undo, setUndo] = useState<UndoEntry[]>([]);

  const [swiggy, setSwiggy] = useState<SwiggyRestaurant[]>([]);
  const [newDetails, setNewDetails] = useState<Record<string, SwiggyRestaurant>>({});
  const detailRequested = useRef<Set<string>>(new Set());
  // Which search the results in `swiggy` answer. Anything else is still loading.
  const [answered, setAnswered] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0); // "Try again" starts a fresh search and deal
  const siteOwner = useIsSiteOwner();
  const [newError, setNewError] = useState<SwiggyError | null>(null);
  const retrySeconds = newError === "swiggy_busy" ? swiggyBusyFor() : 0;
  const retryMinutes = Math.ceil(retrySeconds / 60);
  const [, countDown] = useState(0);
  useEffect(() => {
    if (retrySeconds <= 0) return;
    const t = setTimeout(() => countDown((n) => n + 1), 1000);
    return () => clearTimeout(t);
  });
  // Walking to Swiggy's consent page (phone + OTP). Stays true through the
  // navigation away; reset only if starting the renewal itself failed.
  const [reconnecting, setReconnecting] = useState(false);
  // The terms Swiggy was actually asked for. Only used by the empty state, so
  // it can name what came back with nothing instead of blaming your filter.
  const [searchedTerms, setSearchedTerms] = useState<string[]>([]);
  // The lens's own concept terms the server TRIED (never the locality it
  // added; a term whose call failed included), so the deck ranks coverage of
  // what was asked — a failed "Rooftop" leaves every card "Rooftop unconfirmed",
  // not a full match.
  const [searchedConcepts, setSearchedConcepts] = useState<string[]>([]);
  // The facet searches that ran (lib/swiggyTerms.ts) — evidence for the deck's
  // order, never for a card's place in it.
  const [searchedFacets, setSearchedFacets] = useState<string[]>([]);
  // Every Swiggy tool takes the same coordinate pair from search through slots
  // to booking. Use whatever bias the app already has (GPS only if permission
  // was previously granted, otherwise the map centre), then fall back. Swipe
  // mode must not trigger a browser location prompt just by opening.
  const [coords] = useState<UserCoords>(() => searchBias() ?? FALLBACK_COORDS);
  // The same position WITHOUT the fallback, for ranking your saved places by
  // distance. Captured apart from `coords` on purpose: Swiggy's tools need a
  // coordinate pair no matter what, so the fallback is right there — but a
  // deck that measured from it would demote every Jaipur pin while you stand
  // in Jaipur with location off. No verified position, no distance term.
  const [anchor, setAnchor] = useState(() => biasContext());
  // A fix that lands AFTER the deck opened still counts — until you touch it.
  // Flicking straight into the deck usually beats MapView's watch to its first
  // fix, and a deck that ignored the answer ranked your saved places with no
  // distance term at all (cross-city pins at 5 and 6, replayed on the live
  // library 2026-09-14). From the first pointer-down the pile is yours and
  // must not reorder under your finger — a rebuild mid-drag would hand the
  // release to a card you never saw, or strand the drag on a card that lost
  // its handlers — so a fix after that waits for the next deck. The keyboard
  // and the booking sheet count as touches too.
  const touchedRef = useRef(false);
  useEffect(() => {
    if (anchor) return;
    return subscribeGeoStatus(() => {
      if (touchedRef.current) return;
      const ctx = biasContext();
      if (ctx) setAnchor(ctx);
    });
  }, [anchor]);

  const [exiting, setExiting] = useState<{ dir: "left" | "right"; key: string } | null>(null);
  // 3rd-skip escalation: the saved card to offer a permanent hide for.
  const [confirmHide, setConfirmHide] = useState<Extract<DeckCard, { kind: "saved" }> | null>(null);
  const sheetOpen = lensOpen || picksOpen || !!confirmHide || doors === "form";
  const covered = doors !== "closed" || sheetOpen;
  useEffect(() => {
    if (doors === "form") return pushBack(() => setDoors("doors"));
  }, [doors]);
  // "Not now" — reset the count so it takes three fresh skips to ask again.
  const keepAround = useCallback(() => {
    if (!confirmHide) return;
    resetSkip(confirmHide.place.id);
    setConfirmHide(null);
  }, [confirmHide]);

  useEffect(() => {
    if (confirmHide) return pushBack(keepAround);
  }, [confirmHide, keepAround]);


  // ---- the opening beat's state -----------------------------------------
  const [dealing, setDealing] = useState(true);
  // The entrance we were MOUNTED with. Captured, not read live: AppShell drops
  // the reveal layer at the end of the sequence, flipping the prop back to
  // "deal", and a live read would re-arm mode-in and flash the screen a second
  // after you arrived. `firstRun` is the other half — only the first run of the
  // deck came out of the flash; a lens change or a reshuffle is just a rebuild.
  useEffect(() => {
    onModalChange(sheetOpen);
    return () => onModalChange(false);
  }, [onModalChange, sheetOpen]);
  const [entryKind] = useState(entrance);
  const [firstRun, setFirstRun] = useState(true);
  const [phase, setPhase] = useState<Phase>("deal");
  const [coachOut, setCoachOut] = useState(false);
  const [demo, setDemo] = useState<"left" | "right" | null>(null);
  const coachTimers = useRef<number[]>([]);
  const clearCoach = () => {
    coachTimers.current.forEach(clearTimeout);
    coachTimers.current = [];
  };
  // Skip the rest of the coach. Called by the first touch, the first key, and
  // by any decision — the moment you act, you've been taught.
  const endCoach = () => {
    if (phase === "done") return;
    clearCoach();
    setDemo(null);
    setCoachOut(true);
    coachTimers.current.push(
      window.setTimeout(() => {
        setPhase("done");
        setCoachOut(false);
      }, 320)
    );
  };

  // Leaving: AppShell keeps us mounted for the outro, then drops us. onClosed
  // is read through a ref because AppShell passes a fresh closure every render,
  // and a re-armed timer would never fire.
  const onClosedRef = useRef(onClosed);
  useEffect(() => {
    onClosedRef.current = onClosed;
  });
  useEffect(() => {
    if (!closing) return;
    const t = window.setTimeout(() => onClosedRef.current(), OUT_MS);
    return () => clearTimeout(t);
  }, [closing]);

  // Fetch Swiggy's catalog for New/Both whenever the source or discovery lens
  // changes. The lens hands over a SEARCH PLAN — one resolved Swiggy term per
  // concept — rather than a cuisine and a bag of leftover words; see
  // lib/swiggyTerms.ts for why the old shape returned nothing.
  //
  // `areaCenter` is the geocoded centre of the asked locality when Ask found
  // one. Sending it makes the concept searches run where the ask pointed
  // instead of where the phone is, which is the difference between "rooftop"
  // returning 1 Indiranagar result and returning 4. `coords` still travels
  // as the user's own position, because Swiggy needs that pair
  // unchanged.
  const planKey = JSON.stringify(searchPlan);
  // The locality a bare deck browses: the one your nearest saved pins stand in,
  // measured from `anchor` — a position you actually established — and never
  // from `coords`, whose Bengaluru fallback is transport plumbing for Swiggy's
  // tools. Read off the fallback it sent a Jaipur deck to a Bengaluru
  // neighbourhood. Empty when the lens names a term or an area, or when no
  // position exists yet; a fix that lands before the first touch changes it at
  // most once, which is the one extra search it can cost.
  const nearArea =
    !area && searchPlan.terms.length === 0 && anchor
      ? (nearbyArea(places, anchor.coords) ?? "")
      : "";
  const queryKey = JSON.stringify(query);
  const runKey = `${source}|${queryKey}|${seed}|${attempt}|${query.openNow ? checkedAt : ""}`;
  // Held once you've started swiping: a place you just added can shift which
  // locality is nearest, and that must not refetch the pile in your hand.
  const [landedRun, setLandedRun] = useState<string | null>(null);
  const [landedArea, setLandedArea] = useState<string | null>(null);
  const browseArea = undo.length > 0 && landedRun === runKey && landedArea !== null ? landedArea : nearArea;
  const searchKey = source === "saved" || query.openNow
    ? null
    : JSON.stringify([planKey, area, areaCenter, coords.lat, coords.lng, browseArea, attempt]);
  const loadingNew = searchKey !== null && answered !== searchKey;
  useEffect(() => {
    if (searchKey === null) return;
    let cancelled = false;
    const run = async () => {
      const plan = JSON.parse(planKey) as { terms: string[]; facets?: string[]; unsupported?: string[] };
      // Dineout has no term for what was asked — a museum is not in the
      // catalogue — so there is nothing true to search. No call; the empty
      // state says why, instead of the locality's restaurants under that name.
      if (plan.unsupported?.length) {
        setSwiggy([]);
        setNewError(null);
        setSearchedTerms([]);
        setSearchedConcepts([]);
        setSearchedFacets([]);
        setAnswered(searchKey);
        return;
      }
      const { results, error, searched, attempted } = await searchDineout({
        terms: plan.terms,
        facets: plan.facets,
        // The lens's locality when it names one, else the browse locality
        // above. Only the SEARCH sees it: it is not a filter on the deck.
        area: area ?? (browseArea || undefined),
        areaLat: areaCenter?.lat,
        areaLng: areaCenter?.lng,
        lat: coords.lat,
        lng: coords.lng,
      });
      if (!cancelled) {
        setSwiggy(results);
        setNewError(error ?? null);
        setSearchedTerms(searched);
        const concept = new Set(plan.terms.map((t) => t.toLowerCase()));
        setSearchedConcepts(attempted.filter((t) => concept.has(t.toLowerCase())));
        const facet = new Set((plan.facets ?? []).map((t) => t.toLowerCase()));
        setSearchedFacets(attempted.filter((t) => facet.has(t.toLowerCase())));
        setAnswered(searchKey);
      }
    };
    run();
    return () => {
      cancelled = true;
    };
    // searchKey is every input above, by value.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchKey]);

  // Rebuild the ordered deck when the lens changes (results / seed). The lens
  // itself is frozen at launch, so in practice this is the Swiggy fetch landing
  // and the "start over" reshuffle.
  //
  // newMemory is READ FROM A REF ON PURPOSE, and is deliberately not a dep. A
  // swipe updates the attribute map immediately (see commit), but re-ranking on
  // it here would reorder the pile under the user's thumb mid-session — the
  // card behind the one they are holding would change identity between the
  // drag and the release. So what a swipe teaches lands on the NEXT deck: a
  // lens change, a reshuffle, or the next session. If you ever want it to bite
  // sooner, add it as a dep AND stop resetting pos/undo, or it will also throw
  // away the user's position on every swipe.
  const checkLensHours = (next: DecideQuery) => {
    if (!next.openNow) {
      hours.check(null);
      return;
    }
    const candidates = buildDeck({
      source: "saved", places, query: { ...next, openNow: false }, swiggy: [], seed,
      seen: seenRef.current,
      anchor: anchor ? { ...anchor.coords, source: anchor.source } : undefined,
    });
    hours.check(candidates.flatMap((card) => card.kind === "saved" ? [card.place] : []));
  };
  // Dropping a filter or starting over brings back places whose hours were never
  // checked, so with Open now on they're checked again.
  const recheckHours = useRef(false);
  const hoursKey = useRef("");
  useEffect(() => {
    const key = `${queryKey}|${seed}`;
    const changed = hoursKey.current !== key;
    hoursKey.current = key;
    if (!recheckHours.current) return;
    recheckHours.current = false;
    if (changed && query.openNow) checkLensHours(query);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queryKey, seed, source]);
  // A deck lands only with its top card's picture in hand (lib/covers.ts). A
  // new run holds visibly — the stage stays on "Finding places…", there is
  // nothing true to show yet. A rebuild inside a run (the GPS fix that
  // re-anchors the pile before the first touch) holds quietly: the dealt pile
  // stays up, complete, and the re-ranked one replaces it once its own top
  // cover has settled — unless the pile was touched meanwhile, in which case
  // it is theirs and the re-rank is dropped, as a late fix always was.
  const [landing, setLanding] = useState(false);
  const dealtRun = useRef<string | null>(null);
  useEffect(() => {
    // Never dealt from the last search's results: the right ones would then
    // arrive as a late change to a pile already in hand, and be dropped.
    if (loadingNew) return;
    // A pile already in hand stays.
    if (dealtRun.current === runKey && touchedRef.current) {
      setLanding(false); // another deck may have been waiting on its picture
      return;
    }
    runGen.current += 1;
    const gen = runGen.current;
    const built = buildDeck({
      source,
      places: placesRef.current,
      query,
      openPlaceIds: openPlaceIds(checkedHours ?? [], placesRef.current, checkedAt),
      swiggy,
      seed,
      seen: seenRef.current,
      newMemory: newMemoryRef.current ?? {},
      anchor: anchor ? { ...anchor.coords, source: anchor.source } : undefined,
      terms: searchedConcepts,
      facets: searchedFacets,
    });
    const quiet = dealtRun.current === runKey;
    let dropped = false; // you moved to another deck before this one landed
    const land = () => {
      if (dropped || (quiet && touchedRef.current)) return;
      dealtRun.current = runKey;
      pile.current += 1;
      setLandedRun(runKey);
      setLandedArea(browseArea);
      setDeck(built);
      setPos(0);
      setUndo([]);
      setExiting(null);
      setLanding(false);
    };
    const cover = built.length ? coverUrl(built[0]) : null;
    if (coverSettled(cover)) {
      land();
      return;
    }
    if (!quiet) setLanding(true);
    void warmCover(cover).then(() => {
      if (runGen.current === gen) land();
    });
    return () => {
      dropped = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source, queryKey, swiggy, seed, attempt, loadingNew, anchor, searchedConcepts, searchedFacets, checkedHours, checkedAt]);

  // The localities the Area filter can offer. New discovery cannot derive this
  // only from the current Swiggy page, because that page is small and area is
  // itself one way to broaden the page.
  // Most-held first: the filter editor shows only the first few as chips (the
  // rest are a search away), so those few are the localities this pool has the
  // most places in.
  // A function of the source because the editor's draft can switch it: a
  // Saved deck's editor set to New must offer New's areas.
  const areasFor = useCallback(
    (src: DeckSource) => {
      const count = new Map<string, number>();
      const add = (a: string | undefined, n: number) => {
        if (a) count.set(a, (count.get(a) ?? 0) + n);
      };
      for (const p of places) add(p.area, 1);
      if (src !== "saved") {
        for (const r of swiggy) add(r.area, 1);
        for (const a of BENGALURU_AREA_OPTIONS) add(a, 0);
      }
      return [...count.entries()].sort((a, b) => b[1] - a[1]).map(([a]) => a);
    },
    [places, swiggy]
  );

  const enrichCard = (card: DeckCard): DeckCard => {
    if (card.kind !== "new") return card;
    const enriched = newDetails[card.r.id];
    return enriched ? { ...card, r: enriched } : card;
  };

  const currentBase = deck[pos] ?? null;
  const current = currentBase ? enrichCard(currentBase) : null;
  const currentNew = current?.kind === "new" ? current.r : null;

  // The top card's gallery, warmed the moment it is on top (lib/covers.ts), so
  // paging through it opens each photo in hand rather than a beat late.
  const galleryKey = currentNew?.photos?.join("\n") ?? "";
  useEffect(() => {
    for (const url of galleryKey ? galleryKey.split("\n") : []) void warmCover(url);
  }, [galleryKey]);

  useEffect(() => {
    if (!currentNew) return;
    const hasUsefulDetails =
      (currentNew.photos?.length ?? 0) > 1 ||
      Boolean(currentNew.description || currentNew.highlights?.length || currentNew.offers?.length);
    if (hasUsefulDetails || detailRequested.current.has(currentNew.id)) return;

    let cancelled = false;
    detailRequested.current.add(currentNew.id);
    getDineoutDetails(currentNew, { lat: coords.lat, lng: coords.lng }).then(({ restaurant, error }) => {
      // The marker is claimed BEFORE the request so two renders of the same
      // card can't both fire it. That made it a permanent suppression on any
      // path that stored nothing: swipe away mid-flight, change the lens, or
      // get an error back, and the id stayed claimed with no details behind
      // it — so undoing to that card, or meeting the same restaurant again
      // later in the session, silently never enriched. Release it on every
      // path that does not store.
      if (cancelled || error || !restaurant) {
        detailRequested.current.delete(currentNew.id);
        return;
      }
      setNewDetails((prev) => (prev[currentNew.id] ? prev : { ...prev, [currentNew.id]: restaurant }));
    });
    return () => {
      cancelled = true;
    };
  }, [currentNew, coords]);

  // The cover the card behind the top will open on — enriched, as SwipeCard
  // will see it, so an advance waits on the picture that actually mounts.
  const behindCover = (): string | null => {
    const next = deck[pos + 1] as DeckCard | undefined;
    return next ? coverUrl(enrichCard(next)) : null;
  };

  // ---- actions -----------------------------------------------------------
  const commit = (dir: "left" | "right") => {
    if (!current || exiting || advancing.current) return;
    touchedRef.current = true;
    const card = current;
    let entry: UndoEntry = { key: card.key, placeId: null };
    let prompt = false; // 3rd skip on a saved card → offer a permanent hide
    if (dir === "right") {
      if (card.kind === "new") {
        newMemoryRef.current = recordNewSwipe(card.r, dir);
        const placeId = saveNew(card.r, coords);
        // A fresh Place is always a fresh pick; the pick holds the place id,
        // never the Swiggy row.
        addPick(placeId);
        entry = { key: card.key, placeId, newSwipe: { restaurant: card.r, dir }, pick: placeId };
        onToast(`Added to watchlist · ${picks.length + 1} picked`);
      } else {
        // Changed your mind — drop the skip ramp, but remember where it was so
        // Undo genuinely reverses the swipe instead of quietly keeping the reset.
        const prior = peekSkip(card.place.id);
        resetSkip(card.place.id);
        // The yes goes somewhere now: the place joins tonight's picks. Before
        // this the toast said "Already on your map" and the swipe was a no-op.
        const fresh = addPick(card.place.id);
        entry = {
          key: card.key,
          placeId: null,
          skipId: card.place.id,
          restoreSkip: prior,
          ...(fresh ? { pick: card.place.id } : {}),
        };
        onToast(fresh ? `Picked · ${picks.length + 1}` : "Already in your picks");
      }
    } else {
      if (card.kind === "new") {
        newMemoryRef.current = recordNewSwipe(card.r, dir);
        entry = { key: card.key, placeId: null, newSwipe: { restaurant: card.r, dir } };
      } else {
        // Soft dismiss, but count it: the 3rd skip of the same place prompts.
        const n = bumpSkip(card.place.id);
        entry = { key: card.key, placeId: null, skipId: card.place.id };
        if (n >= 3) prompt = true;
      }
    }
    setUndo((u) => [...u, entry]);
    seenRef.current.add(card.key); // now, so switching decks mid-swipe can't deal it again
    setExiting({ dir, key: card.key });
    const inHand = pile.current;
    const behind = behindCover();
    // No drag reset needed here: useCardSwipe clears its own state before it
    // calls onCommit, and the keyboard/button paths never had a drag.
    window.setTimeout(() => {
      // The card behind comes to the top with its picture, never before it —
      // bounded, see lib/covers.ts. It has been warming since it entered the
      // stack, so this is normally already settled.
      void warmCover(behind).then(() => {
        if (pile.current !== inHand) return;
        setPos((p) => p + 1);
        setExiting(null);
        if (prompt && card.kind === "saved") setConfirmHide(card);
      });
    }, EXIT_MS);
  };

  const swipe = useCardSwipe({
    enabled: !exiting && !!current,
    threshold: SWIPE_THRESHOLD,
    flickVelocity: FLICK_VELOCITY,
    flickMin: FLICK_MIN,
    onCommit: (dir) => {
      endCoach();
      commit(dir);
    },
  });
  const drag = swipe.drag;

  // "Hide for good" — the escalation's yes. The card is already dismissed; this
  // just also flags neverAgain so it never surfaces anywhere again, and drops
  // the now-meaningless undo (you can't un-skip your way back to a hidden place).
  const hideForGood = () => {
    if (!confirmHide) return;
    toggleNeverAgain(confirmHide.place.id);
    resetSkip(confirmHide.place.id);
    setUndo((u) => u.slice(0, -1));
    onToast("Hidden — won’t show again");
    setConfirmHide(null);
  };

  const doUndo = () => {
    if (exiting || advancing.current || !undo.length) return;
    const last = undo[undo.length - 1];
    // Side effects run here in the handler — never inside a setState updater
    // (React runs those during render, and store writes fan out to other
    // components mid-render).
    if (last.pick) removePick(last.pick); // reverse the pick — only one this swipe made
    if (last.placeId) removePlace(last.placeId); // reverse the add
    if (last.skipId) {
      // A right swipe reset the count (restore it exactly); a left swipe bumped
      // it by one (step it back).
      if (last.restoreSkip != null) setSkip(last.skipId, last.restoreSkip);
      else decSkip(last.skipId);
    }
    if (last.newSwipe) {
      newMemoryRef.current = undoNewSwipe(last.newSwipe.restaurant, last.newSwipe.dir);
    }
    seenRef.current.delete(last.key);
    setUndo((u) => u.slice(0, -1));
    setPos((p) => Math.max(0, p - 1));
  };

  const reshuffle = () => {
    recheckHours.current = true;
    seenRef.current.clear();
    setSeed((s) => s + 1);
  };

  // ---- render ------------------------------------------------------------
  // A right swipe does two different things, so it can't wear one label. On a
  // NEW card it genuinely adds to the watchlist. On a SAVED card it adds
  // nothing — the place is already on your map (it may be visited, or a
  // favourite); the swipe just picks it and clears its skip ramp. Promising
  // "Add to watchlist" there is a lie the stamp, the button and the coach were
  // all telling.
  const isNewCard = current?.kind === "new";
  const rightStamp = isNewCard ? "Watchlist" : "Yes";
  const rightAction = isNewCard ? "Add to watchlist" : "Yes, I’d go";

  // Ranking stays frozen under the user's thumb, but photo bytes hydrate after
  // the place records: first from IndexedDB, and on a newly synced device from
  // Blob. Refresh only the visible Saved cards' photo arrays so those images
  // appear without resetting pos/undo or reordering the stack.
  const displayDeck = useMemo(() => refreshSavedCardPhotos(deck, places), [deck, places]);
  // The top card always has its cover — the deck landed on it, and every
  // advance waited for it. The cards behind mount as theirs settle, never
  // before: what shows under a card flying out is always a complete card.
  const stack = displayDeck
    .slice(pos, pos + 3)
    .map(enrichCard)
    .filter((card, i) => i === 0 || coverSettled(coverUrl(card)));
  const exhausted = deck.length > 0 && pos >= deck.length;
  const empty = deck.length === 0;
  // Busy the whole time a Swiggy fetch is in flight — not just on first load — so
  // a cuisine/keyword change hides the previous pool's cards immediately instead
  // of leaving them swipeable against a lens they no longer match.
  const busy = loadingNew || landing || landedRun !== runKey || (query.openNow && hours.checking);
  // A Swiggy failure has to read differently from "no matches" — the deck is
  // empty either way, but only one of them is fixable by changing the filter.
  const swiggyFailed = searchKey !== null && newError !== null;
  // On Both, your own places still make a deck when Swiggy doesn't answer.
  const newFailed = swiggyFailed && (source === "new" || empty);
  const savedOnly = swiggyFailed && !newFailed && !busy;
  // Swiggy answered, and its answer was nothing. Distinct from a failure (there
  // is nothing to reconnect or retry) and from a tight lens (there is nothing
  // to loosen — the catalogue simply has no match for the term).
  // Both sources, not just New: on a Both deck with no saved matches, an empty
  // catalogue answer produced exactly the "loosen a filter" message this branch
  // exists to avoid.
  const emptyFromSwiggy =
    source !== "saved" && !query.openNow && !newError && swiggy.length === 0 && searchedTerms.length > 0;
  // The ask named only things Dineout does not list (lib/swiggyTerms.ts). No
  // search ran; the honest deck is empty and says so.
  const unsupportedAsk = source !== "saved" && !query.openNow && (searchPlan.unsupported?.length ?? 0) > 0;
  // Held while the doors are up, so the deal and the coach play when the deck
  // is actually in front of you, not behind a choice.
  const showCards = doors === "closed" && !busy && !newFailed && !empty && !exhausted;

  // ---- keyboard (desktop / PWA — no touch) -------------------------------
  // Only a card you can see can be swiped.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      if (doors !== "closed") {
        if (e.key === "Escape") {
          e.preventDefault();
          if (doors === "form") setDoors("doors");
          else leaveDoors();
        }
        return;
      }
      if (confirmHide || lensOpen || picksOpen) {
        if (e.key === "Escape") {
          e.preventDefault();
          if (picksOpen) setPicksOpen(false);
          else if (lensOpen) setLensOpen(false);
          else keepAround();
        }
        return;
      }
      if (["ArrowLeft", "ArrowRight", "Backspace"].includes(e.key) || e.key.toLowerCase() === "u") {
        endCoach();
      }
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        if (showCards) commit("left");
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        if (showCards) commit("right");
      } else if (e.key === "Backspace" || e.key.toLowerCase() === "u") {
        e.preventDefault();
        doUndo();
      } else if (e.key === "Escape") {
        e.preventDefault();
        if (lensOpen) setLensOpen(false);
        else onRequestClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deck, pos, exiting, confirmHide, lensOpen, picksOpen, showCards, undo.length, phase, doors, dontAsk]);

  // ---- covers ahead of the stack ------------------------------------------
  // Warm the next few covers (lib/covers.ts) so a run of quick swipes never
  // catches a card without its picture; each settle re-renders so a card
  // behind the top can mount (see `stack`).
  const [, settleTick] = useState(0);
  useEffect(() => {
    let live = true;
    for (const card of displayDeck.slice(pos, pos + COVERS_AHEAD)) {
      const url = coverUrl(card);
      if (coverSettled(url)) continue;
      void warmCover(url).then(() => {
        if (live) settleTick((t) => t + 1);
      });
    }
    return () => {
      live = false;
    };
  }, [displayDeck, pos]);

  // The coach runs once per RUN of the deck — opening the mode, changing the
  // lens, starting over — and only once there are actually cards to teach on.
  useEffect(() => {
    if (!showCards) return;
    // The deal is not part of the coach and is never cancelled: it is the
    // arrival itself, and cutting it mid-flight would snap the cards.
    const deal = window.setTimeout(
      () => setDealing(false),
      entryKind === "fan" && firstRun ? FAN_MS : DEAL_MS
    );

    const at = (ms: number, fn: () => void) => coachTimers.current.push(window.setTimeout(fn, ms));
    at(COACH_AT, () => setPhase("coach"));
    if (!reduced) {
      // Show, don't tell: the card leans the way each button sends it.
      at(DEMO_LEFT_IN, () => setDemo("left"));
      at(DEMO_LEFT_OUT, () => setDemo(null));
      at(DEMO_RIGHT_IN, () => setDemo("right"));
      at(DEMO_RIGHT_OUT, () => setDemo(null));
    }
    at(COACH_FADE, () => setCoachOut(true));
    at(COACH_GONE, () => {
      setPhase("done");
      setCoachOut(false);
    });

    // Winding a run down is also what arms the next one: the state goes back to
    // the top HERE rather than at the head of the effect, so a run never opens
    // by setting four pieces of state during its own first commit.
    return () => {
      clearTimeout(deal);
      clearCoach();
      setFirstRun(false);
      setDealing(true);
      setPhase("deal");
      setCoachOut(false);
      setDemo(null);
    };
  }, [runKey, showCards, reduced]);

  // What a release right now would commit to. During the coach's demo the same
  // stamp appears with no finger behind it — soft, so it fades rather than
  // snapping in.
  const stamp = (() => {
    if (drag) {
      const { dx } = drag;
      if (dx > 0) return { label: rightStamp, color: "var(--s-watchlist)", opacity: dx / SWIPE_THRESHOLD };
      if (dx < 0) return { label: "Nope", color: "var(--s-favorite)", opacity: -dx / SWIPE_THRESHOLD };
      return null;
    }
    if (demo === "right") return { label: rightStamp, color: "var(--s-watchlist)", opacity: 0.75, soft: true };
    if (demo === "left") return { label: "Nope", color: "var(--s-favorite)", opacity: 0.75, soft: true };
    return null;
  })();

  const topTransform = (): CSSProperties => {
    if (exiting) {
      return {
        transform: `translateX(${exiting.dir === "right" ? "140%" : "-140%"}) rotate(${exiting.dir === "right" ? 18 : -18}deg)`,
        opacity: 0,
        transition: `transform ${EXIT_MS}ms ease, opacity ${EXIT_MS}ms ease`,
      };
    }
    if (drag) {
      // The axis lock guarantees this only ever runs on a horizontal gesture,
      // so dy here is thumb-arc, not scroll intent — damped hard to keep the
      // card level. Rotation is coupled to horizontal travel and clamped.
      const rot = Math.max(-15, Math.min(15, drag.dx * 0.055));
      return {
        transform: `translate(${drag.dx}px, ${drag.dy * DY_DAMP}px) rotate(${rot}deg)`,
        transition: "none",
      };
    }
    if (demo) {
      const dx = demo === "right" ? DEMO_DX : -DEMO_DX;
      return {
        transform: `translateX(${dx}px) rotate(${dx * DEMO_ROT}deg)`,
        transition: "transform 0.42s var(--ease-spring)",
      };
    }
    // Snappy, slightly springy return — reads as "tight", not floaty.
    return { transform: "none", transition: "transform 0.34s var(--ease-spring)" };
  };

  return (
    <div
      className={`fixed inset-x-0 top-0 z-[52] flex flex-col ${closing ? "mode-out" : entryKind === "fan" ? "" : "mode-in"}`}
      // The deck's own ground, not the map's. It matches the card body exactly,
      // which is what makes the strip iOS leaves below a standalone PWA's
      // viewport read as more screen instead of as a gap under a card.
      style={{ width: "100dvw", height: "var(--app-viewport-h)", background: "var(--deck-bg)" }}
    >
      {/* The masthead's shadow. AppShell's wordmark is position:fixed and so is
          outside this tree; this reserves exactly the room it occupies ON THIS
          SCREEN — measured off its own box, safe-area inset and webfont metrics
          included — instead of a rem someone tuned against one phone. Everything
          below is ordinary flow, so the stage begins wherever the type actually
          ends rather than wherever a constant said it would. */}
      <div aria-hidden className="shrink-0" style={{ height: mastheadBottom, minHeight: "env(safe-area-inset-top)" }} />

      {/* ---- line two: which deck, and what it is filtered to.
          This was a 12.5px mono caption ("Saved places") that opened a sheet
          holding the Saved / New / Both switch as its first row — three
          rounds of restyling one line, and people still didn't see that there
          were three decks or any filters. The medium was the problem, not the
          type: a choice of three hidden behind a caption is hidden navigation,
          which NN/g measured being used 57% of the time against 86% for
          visible. So both are now on the screen: the switch itself, and a row
          that says what the deck is filtered to, every pick removable in place. */}
      <div
        className="relative z-10 mx-auto w-full max-w-[430px] shrink-0 px-4"
        style={{ marginTop: "0.75rem" }}
        // Out of reach while the doors or the editor cover it — the editor
        // holds a draft, and a change made underneath would be overwritten by
        // its Apply.
        inert={covered}
      >
        <SourceSwitch
          source={source}
          onPick={(s) => {
            recheckHours.current = s !== source; // New and Both drop some filters
            lens.setSource(s);
          }}
          dense
        />
        <div className="scroll-quiet mt-2 flex gap-1.5 overflow-x-auto pb-0.5">
          <button
            onClick={() => setLensOpen(true)}
            aria-label={`Filters${lens.applied.length ? `, ${lens.applied.length} on` : ""}`}
            className="press flex min-h-[32px] shrink-0 items-center gap-1.5 px-3 text-[12.5px] font-semibold"
            style={{
              borderRadius: "var(--radius-chip)",
              border: "1px solid var(--border-strong)",
              color: "var(--text-primary)",
            }}
          >
            <SlidersHorizontal size={13} strokeWidth={2.5} style={{ color: "var(--accent)" }} />
            Filters
            {lens.applied.length > 0 && (
              <span style={{ fontFamily: "var(--font-mono)", color: "var(--text-tertiary)" }}>{lens.applied.length}</span>
            )}
          </button>
          {/* The yeses, reachable the whole run — nobody should have to
              exhaust the deck to finish choosing. Same chip as Filters; the
              count turns amber once there is something to come back to. */}
          <button
            onClick={() => setPicksOpen(true)}
            aria-label={`Your picks${picks.length ? `, ${picks.length}` : ""}`}
            className="press flex min-h-[32px] shrink-0 items-center gap-1.5 px-3 text-[12.5px] font-semibold"
            style={{
              borderRadius: "var(--radius-chip)",
              border: "1px solid var(--border-strong)",
              color: "var(--text-primary)",
            }}
          >
            <ListChecks size={13} strokeWidth={2.5} style={{ color: picks.length ? "var(--accent)" : "var(--text-tertiary)" }} />
            Picks
            {picks.length > 0 && (
              <span style={{ fontFamily: "var(--font-mono)", color: "var(--accent)" }}>{picks.length}</span>
            )}
          </button>
          {lens.applied.map((a) => (
            <button
              key={a.key}
              onClick={() => {
                recheckHours.current = true;
                lens.removeApplied(a);
              }}
              aria-label={`Remove ${a.label}`}
              className="press flex min-h-[32px] shrink-0 items-center gap-1 pl-3 pr-2.5 text-[12.5px] font-semibold"
              style={{ borderRadius: "var(--radius-chip)", background: "oklch(0.97 0 0)", color: "oklch(0.16 0.006 260)" }}
            >
              {a.join && <span className="font-normal" style={{ opacity: 0.6 }}>{a.join}</span>}
              {a.label}
              <X size={12} strokeWidth={2.5} />
            </button>
          ))}
        </div>
      </div>
      {query.openNow && (
        <p role="status" className="mt-1 text-center text-[12px]" style={{ color: "var(--text-tertiary)" }}>
          {hours.label}
        </p>
      )}
      {savedOnly && (
        <p role="status" className="mt-1 text-center text-[12px]" style={{ color: "var(--text-tertiary)" }}>
          Couldn’t load new places. These are your saved ones.
        </p>
      )}
      <div aria-hidden className="shrink-0" style={{ height: "0.6rem" }} />

      {/* ---- card stage: whatever is left ----
          Edge to edge on a phone, which is the shape these cards are drawn
          for — and only there. A photo-first portrait card stretched across a
          desktop window is a letterboxed mural, so the stage clamps to a
          phone's width and centres in whatever is wider. The coach bar and
          undo carry the same clamp below: absolutely positioned with both
          insets set, max-width + auto margins centre them over the column,
          not the window. */}
      <div className="relative mx-auto min-h-0 w-full max-w-[430px] flex-1" style={{ marginBottom: phase === "coach" && !covered ? COACH_BAR_H : 0 }} inert={covered}>
        {/* Nothing is dealt behind the doors: the deal animation is the
            arrival, so it plays when the deck is actually in front of you. */}
        {doors !== "closed" ? null : busy ? (
          <Centered>
            <Sparkles size={20} className="animate-pulse" style={{ color: "var(--accent)" }} />
            <p className="mt-2 text-[13px]" style={{ color: "var(--text-tertiary)" }}>
              Finding places…
            </p>
          </Centered>
        ) : newFailed ? (
          <Centered>
            <p className="text-[15px] font-semibold" style={{ color: "var(--text-secondary)" }}>
              {newError === "owner_only"
                ? "Sign in to see new places"
                : newError === "swiggy_reauth"
                  ? (siteOwner ? "Swiggy needs reconnecting" : "New places are off right now")
                  : newError === "swiggy_busy"
                    ? "Swiggy is busy"
                    : "Swiggy didn’t answer"}
            </p>
            <p className="mt-1 text-[12.5px] leading-snug" style={{ color: "var(--text-tertiary)" }}>
              {newError === "owner_only"
                ? "Your saved places still work."
                : newError === "swiggy_reauth"
                  ? !siteOwner ? "Your saved places still work." : "Access tokens last 5 days. Reconnect below — a phone OTP on Swiggy's page, and the deck comes back."
                  : newError === "swiggy_busy"
                    ? retrySeconds > 60
                      ? `Try again in ${retryMinutes} minutes. Your saved places still work.`
                      : retrySeconds > 0
                        ? `Try again in ${retrySeconds} ${retrySeconds === 1 ? "second" : "seconds"}. Your saved places still work.`
                        : "Try again. Your saved places still work."
                    : "Dineout is unreachable right now — your saved places still work."}
            </p>
            {newError !== "owner_only" && newError !== "swiggy_reauth" && (
              <button
                onClick={() => setAttempt((n) => n + 1)}
                disabled={retrySeconds > 0}
                className="press mt-4 px-4 py-2.5 text-[13.5px] font-semibold"
                style={{
                  borderRadius: "var(--radius-chip)",
                  border: "1px solid var(--border-strong)",
                  color: "var(--text-primary)",
                  opacity: retrySeconds > 0 ? 0.6 : 1,
                }}
              >
                Try again
              </button>
            )}
            {newError === "swiggy_reauth" && siteOwner && (
              <button
                onClick={() => {
                  setReconnecting(true);
                  void startSwiggyRenew().then(({ url }) => {
                    // Navigating away IS the success path; staying here means
                    // the start failed, so hand the button back.
                    if (url) window.location.assign(url);
                    else setReconnecting(false);
                  });
                }}
                disabled={reconnecting}
                className="press mt-4 flex items-center gap-2 px-4 py-2.5 text-[13.5px] font-semibold"
                style={{
                  borderRadius: "var(--radius-chip)",
                  border: "1px solid var(--border-strong)",
                  color: "var(--text-primary)",
                  opacity: reconnecting ? 0.6 : 1,
                }}
              >
                {reconnecting ? "Opening Swiggy…" : "Reconnect Swiggy"}
              </button>
            )}
          </Centered>
        ) : empty ? (
          <Centered>
            <p className="text-[15px] font-semibold" style={{ color: "var(--text-secondary)" }}>
              {unsupportedAsk
                ? "Swiggy can’t search for that"
                : emptyFromSwiggy
                  ? "Swiggy had nothing for this"
                  : "Nothing matches this filter"}
            </p>
            <p className="mt-1 text-[12.5px] leading-snug" style={{ color: "var(--text-tertiary)" }}>
              {/* An empty catalogue answer is not the same as an over-tight
                  filter, and telling someone to "loosen one" when the search
                  itself came back with nothing sends them to fix the one thing
                  that was never the problem. Name the term that found nothing. */}
              {unsupportedAsk
                ? `Dineout doesn’t list ${(searchPlan.unsupported ?? []).map((v) => v.replace(/-/g, " ")).join(" or ")} — it books restaurants. Your own saved places do; switch the deck to Saved.`
                : emptyFromSwiggy
                  ? `No Dineout results for ${searchedTerms.slice(0, 3).join(", ")}. Try a different word — or swipe your own saved places.`
                  : lens.dirty
                  ? "Loosen one and the deck comes back."
                  : "Nothing here to swipe yet."}
            </p>
            {lens.dirty && (
              <button
                onClick={() => setLensOpen(true)}
                className="press mt-4 flex items-center gap-2 px-4 py-2.5 text-[13.5px] font-semibold"
                style={{ borderRadius: "var(--radius-chip)", border: "1px solid var(--border-strong)", color: "var(--text-primary)" }}
              >
                <SlidersHorizontal size={14} /> Change filters
              </button>
            )}
          </Centered>
        ) : exhausted ? (
          <Centered>
            <p className="text-[15px] font-semibold" style={{ color: "var(--text-secondary)" }}>
              That&rsquo;s everyone
            </p>
            <p className="mt-1 text-[12.5px]" style={{ color: "var(--text-tertiary)" }}>
              {picks.length > 0
                ? `You said yes to ${picks.length} ${picks.length === 1 ? "place" : "places"}.`
                : "You’ve seen every place in this deck."}
            </p>
            {/* The end of the deck is the picks when there are any: the run
                earned a shortlist, so the shortlist is what it ends on, and
                dealing again is the second choice, not the only one. */}
            {picks.length > 0 && (
              <button
                onClick={() => setPicksOpen(true)}
                className="press mt-4 flex items-center gap-2 px-5 py-3 text-[14px] font-bold"
                style={{ borderRadius: "var(--radius-chip)", background: "oklch(0.97 0 0)", color: "oklch(0.16 0.006 260)" }}
              >
                <ListChecks size={15} strokeWidth={2.5} /> Review your picks
              </button>
            )}
            <button
              onClick={reshuffle}
              className={`press flex items-center gap-2 px-4 py-2.5 text-[13.5px] font-semibold ${picks.length > 0 ? "mt-2" : "mt-4"}`}
              style={{
                borderRadius: "var(--radius-chip)",
                border: picks.length > 0 ? "1px solid transparent" : "1px solid var(--border-strong)",
                color: picks.length > 0 ? "var(--text-tertiary)" : "var(--text-primary)",
              }}
            >
              <RotateCcw size={14} /> Start over
            </button>
          </Centered>
        ) : (
          stack
            .map((card, i) => {
              const top = i === 0;
              const peek: CSSProperties = top
                ? topTransform()
                : {
                    transform: `scale(${1 - i * 0.03}) translateY(${i * 10}px)`,
                    opacity: 1 - i * 0.14,
                    transition: "transform 0.24s ease, opacity 0.24s ease",
                  };
              // The deal animation and the stack transform can't share an
              // element — a CSS animation owns `transform` outright and would
              // drop the peek offset the moment it finished. Outer deals, inner
              // stacks; the gesture stays on the outer, which is what
              // useCardSwipe captures the pointer on.
              const fanning = dealing && entryKind === "fan" && firstRun;
              // Thrown out of the flare and fanned wide before squaring up. The
              // top card lands dead centre; the two behind it are the ones that
              // spread, so the card you actually decide on never does tricks.
              const FAN = [
                { x: "0px", y: "0px", rot: "-5deg" },
                { x: "62px", y: "16px", rot: "24deg" },
                { x: "-64px", y: "26px", rot: "-26deg" },
              ][i] ?? { x: "0px", y: "0px", rot: "0deg" };
              return (
                <div
                  key={card.key}
                  className={`absolute inset-0${dealing ? (fanning ? " fan-in" : " deal-in") : ""}`}
                  style={
                    {
                      zIndex: stack.length - i,
                      // Back card first: the stack builds UNDER the one you
                      // decide on, so the top card is the last thing to land.
                      "--deal-delay": `${(stack.length - 1 - i) * 60}ms`,
                      "--deal-rot": i % 2 === 0 ? "6deg" : "-7deg",
                      "--fan-delay": `${(stack.length - 1 - i) * 55}ms`,
                      "--fan-x": FAN.x,
                      "--fan-y": FAN.y,
                      "--fan-rot": FAN.rot,
                    } as CSSProperties
                  }
                  // The cards underneath are decoration until they're on top:
                  // inert keeps their Directions/Full-details controls out of
                  // the tab order and out of a screen reader, which otherwise
                  // reads three stacked copies of every card.
                  inert={!top}
                  {...(top
                    ? {
                        ...swipe.handlers,
                        onPointerDown: (e: React.PointerEvent) => {
                          endCoach(); // you touched it — the lesson is over
                          touchedRef.current = true; // and the pile is yours — no late re-anchor
                          swipe.handlers.onPointerDown(e);
                        },
                      }
                    : {})}
                >
                  <div className="absolute inset-0" style={peek}>
                    <SwipeCard
                      card={card}
                      stamp={top ? stamp : null}
                      interactive={top}
                      entering={top && dealing}
                      wasDrag={swipe.wasDrag}
                      onOpenDetails={() => {
                        if (card.kind === "saved") onOpenSaved(card.place.id);
                      }}
                    />
                  </div>
                </div>
              );
            })
            // paint the top card LAST so it wins stacking + receives the pointer
            .reverse()
        )}
      </div>

      {/* The 120px scrim that used to live here is gone with the reason for it:
          the wordmark and the lens chip no longer sit over the photo, they sit
          above the card on the deck's own surface, which is already dark. */}



      {/* ---- the coach: which way is which, shown once per run ---- */}
      {phase === "coach" && current && (
        <div
          className="pointer-events-none absolute inset-x-0 bottom-0 mx-auto w-full max-w-[430px]"
          style={{
            zIndex: 12,
            height: COACH_BAR_H,
            opacity: coachOut ? 0 : 1,
            transition: "opacity 0.32s ease",
          }}
        >
          <div
            className="absolute inset-0"
            style={{ background: "linear-gradient(0deg, rgba(6,7,10,0.9) 20%, rgba(6,7,10,0))" }}
          />
          <div className="relative flex h-full items-start justify-center gap-16">
            <CoachAction
              arrow="←"
              way="Left"
              means="Nope"
              color="var(--s-favorite)"
              label="Skip"
              delay={0}
              lit={demo === "left"}
              disabled={!!exiting}
              onClick={() => {
                endCoach();
                commit("left");
              }}
            >
              <X size={26} strokeWidth={2.75} />
            </CoachAction>

            <CoachAction
              arrow="→"
              way="Right"
              means={rightStamp}
              color="var(--s-watchlist)"
              label={rightAction}
              delay={70}
              lit={demo === "right"}
              disabled={!!exiting}
              onClick={() => {
                endCoach();
                commit("right");
              }}
            >
              {isNewCard ? (
                <Heart size={24} strokeWidth={2.5} fill="currentColor" />
              ) : (
                // A heart over a place you already saved reads as "save it" too —
                // same false promise as the label, so the glyph branches with it.
                <Check size={26} strokeWidth={3} />
              )}
            </CoachAction>
          </div>
        </div>
      )}

      {/* Undo is not one of the two decisions and doesn't retire with them: it
          only exists once there IS something to take back, and it has to
          outlive the cards — mis-swiping the LAST card would otherwise leave a
          touch user with no way back at all. */}
      {undo.length > 0 && phase !== "coach" && (
        <div
          className="absolute inset-x-0 bottom-0 mx-auto flex w-full max-w-[430px] justify-end pr-4 pb-[max(1.25rem,env(safe-area-inset-bottom))]"
          style={{ zIndex: 11 }}
          // Out of reach under a sheet, like the header and the stage: a Tab
          // from the picks sheet must not land on Undo and take back a swipe
          // (and the place it saved) behind the sheet's back.
          inert={covered}
        >
          <button
            onClick={doUndo}
            disabled={!!exiting}
            aria-label="Undo last swipe"
            className="press animate-rise flex items-center gap-1.5 rounded-full px-3.5 py-2 text-[12.5px] font-semibold disabled:opacity-40"
            style={{
              background: "var(--glass)",
              backdropFilter: "blur(22px) saturate(1.3)",
              WebkitBackdropFilter: "blur(22px) saturate(1.3)",
              border: "1px solid rgba(255,255,255,0.1)",
              boxShadow: "0 10px 28px -12px rgba(0,0,0,0.5)",
              color: "oklch(0.86 0 0)",
            }}
          >
            <RotateCcw size={14} strokeWidth={2.5} /> Undo
          </button>
        </div>
      )}

      {doors === "doors" && (
        <div
          className="absolute inset-x-0 bottom-0 z-20 flex flex-col"
          style={{ top: mastheadBottom, background: "var(--deck-bg)" }}
          role="dialog"
          aria-label="How do you want to choose?"
        >
          <div className="mx-auto flex w-full max-w-[430px] min-h-0 flex-1 flex-col overflow-y-auto px-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] pt-6">
            {/* One composition, not a headline stranded over a void: the
                question sits directly on its two answers, and the whole group
                rides low, in the thumb's reach. The spacer is ABOVE it. */}
            <div className="flex-1" />
            <h2
              className="text-[34px] leading-[1.06]"
              style={{ fontFamily: "var(--font-display)", color: "var(--text-primary)", textWrap: "balance" }}
            >
              Where to tonight?
            </h2>
            <p className="mt-2 text-[14px]" style={{ color: "var(--text-tertiary)" }}>
              Two ways in. Change anything from the deck after.
            </p>
            <div className="mt-6 flex flex-col gap-3">
              <DoorButton
                title="I wanna go wild"
                body="Deal me good places nearby. No questions."
                onClick={() => {
                  lens.clear();
                  leaveDoors();
                }}
              />
              <DoorButton
                title="I think I know what I want"
                body="Pick an area, food or vibe first. All optional."
                onClick={() => setDoors("form")}
              />
            </div>
            {/* A quiet line, not a boxed control: it is a preference, not a
                third door. The way back (under Filters) is said once, small. */}
            <label className="mt-5 flex min-h-[44px] cursor-pointer items-center justify-center gap-2.5 px-2">
              <input
                type="checkbox"
                checked={dontAsk}
                onChange={(e) => setDontAsk(e.target.checked)}
                className="h-4 w-4 shrink-0"
                style={{ accentColor: "var(--accent)" }}
              />
              <span className="text-[13px]" style={{ color: "var(--text-tertiary)" }}>
                Don&rsquo;t ask again
                <span className="max-[359px]:hidden"> · turn it back on under Filters</span>
              </span>
            </label>
          </div>
        </div>
      )}

      {doors === "form" && (
        <LensPanel
          lens={lens}
          areasFor={areasFor}
          variant="form"
          onClose={() => setDoors("doors")}
          onApply={(next) => { checkLensHours(next); leaveDoors(); }}
        />
      )}

      {lensOpen && (
        <LensPanel
          lens={lens}
          areasFor={areasFor}
          onClose={() => setLensOpen(false)}
          onApply={(next) => { checkLensHours(next); setLensOpen(false); }}
          // Panel first, then the outro — the leaving animation belongs to the
          // deck, not to a sheet it would otherwise play under.
          onOpenMap={() => {
            setLensOpen(false);
            onRequestClose();
          }}
        />
      )}

      {picksOpen && (
        <PicksSheet
          picks={picks}
          places={places}
          onClose={() => setPicksOpen(false)}
          // The full place screen — PlaceDetail sits below the mode, so this
          // is the same leave-and-open the card's own escape hatch uses.
          onOpen={(id) => {
            setPicksOpen(false);
            onOpenSaved(id);
          }}
          onRemove={removePick}
          onClear={clearPicks}
        />
      )}

      {confirmHide && (
        <div className="fixed inset-0 z-[56] grid place-items-center px-8" style={{ background: "rgba(6,7,10,0.72)" }}>
          <div
            className="w-full max-w-[320px] p-5 text-center"
            style={{ background: "var(--bg-raised)", borderRadius: "var(--radius-lg)", boxShadow: "var(--shadow-sheet)" }}
          >
            <p className="text-[17px] font-semibold" style={{ color: "var(--text-primary)" }}>
              Hide {confirmHide.place.name} for good?
            </p>
            <p className="mt-1.5 text-[13px] leading-snug" style={{ color: "var(--text-tertiary)" }}>
              You&rsquo;ve skipped it three times. Hiding marks it Skip — it won&rsquo;t show up in recommendations again.
            </p>
            <div className="mt-4 flex flex-col gap-2">
              <button
                onClick={hideForGood}
                className="press w-full py-3 text-[14px] font-bold"
                style={{ background: "var(--s-favorite)", color: "#fff", borderRadius: "var(--radius-chip)" }}
              >
                Yes, hide it
              </button>
              <button
                onClick={keepAround}
                className="press w-full py-3 text-[14px] font-semibold"
                style={{ border: "1px solid var(--border-strong)", color: "var(--text-primary)", borderRadius: "var(--radius-chip)" }}
              >
                Not now
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// One side of the coach: the button, the direction it stands for, and what that
// direction does to THIS card. Dark-glass circle, state colour on the glyph
// only — the deck's stamp vocabulary (amber = watchlist/yes, red = nope) reads
// the same on the stamp, the button and the caption. `lit` is the demo passing
// through: the button the card is leaning towards brightens with it, so the
// lean and the control are visibly the same thing.
function CoachAction({
  arrow,
  way,
  means,
  color,
  label,
  delay,
  lit,
  disabled,
  onClick,
  children,
}: {
  arrow: string;
  way: string;
  means: string;
  color: string;
  label: string; // the real accessible name — "Skip" / "Add to watchlist"
  delay: number;
  lit: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <div
      className="coach-in flex flex-col items-center"
      style={{ "--coach-delay": `${delay}ms` } as CSSProperties}
    >
      <button
        onClick={onClick}
        aria-label={label}
        disabled={disabled}
        className="press pointer-events-auto grid place-items-center rounded-full disabled:opacity-35"
        style={{
          height: 60,
          width: 60,
          color,
          background: "var(--glass)",
          backdropFilter: "blur(22px)",
          WebkitBackdropFilter: "blur(22px)",
          border: `1px solid ${lit ? color : "var(--border-strong)"}`,
          boxShadow: lit ? `0 0 0 4px color-mix(in oklch, ${color} 22%, transparent)` : "var(--shadow-pop)",
          transform: lit ? "scale(1.08)" : "none",
          transition: "transform 0.3s var(--ease-spring), box-shadow 0.3s ease, border-color 0.3s ease",
        }}
      >
        {children}
      </button>
      <span
        className="mt-2 text-[11.5px] font-bold"
        style={{ color, opacity: lit ? 1 : 0.9, transition: "opacity 0.3s ease" }}
      >
        {arrow === "←" ? `${arrow} ${way}` : `${way} ${arrow}`}
      </span>
      <span className="text-[11px] font-medium" style={{ color: "rgba(255,255,255,0.6)" }}>
        {means}
      </span>
    </div>
  );
}

function Centered({ children }: { children: React.ReactNode }) {
  return (
    <div
      className="absolute inset-0 grid place-items-center px-8 text-center"
      style={{ borderRadius: "var(--radius-lg)", border: "1px dashed var(--border-strong)" }}
    >
      <div className="flex flex-col items-center">{children}</div>
    </div>
  );
}

function DoorButton({ title, body, onClick }: { title: string; body: string; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      className="press w-full px-5 py-5 text-left"
      style={{ background: "var(--bg-raised)", border: "1px solid var(--border-strong)", borderRadius: "var(--radius)" }}
    >
      <span className="block text-[18px] font-bold" style={{ color: "var(--text-primary)" }}>
        {title}
      </span>
      <span className="mt-1 block text-[13.5px] leading-snug" style={{ color: "var(--text-tertiary)" }}>
        {body}
      </span>
    </button>
  );
}
