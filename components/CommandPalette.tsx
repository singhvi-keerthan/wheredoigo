"use client";

import { useEffect, useState } from "react";
import { Command } from "cmdk";
import { Search, X, Loader2, Navigation2, Plus } from "lucide-react";
import { usePlaces } from "@/lib/store";
import { displayState, TAG_OPTIONS, type Place } from "@/lib/types";
import { stateMeta } from "@/lib/format";
import { areaPosition, newSession, suggestPlaces } from "@/lib/places";
import { distanceKm, isAreaResult } from "@/lib/geo";
import { searchBias } from "@/lib/bias";
import { areaMatches } from "@/lib/decide";
import { knownAreaFromText } from "@/lib/areas";
import { visitNoteTexts } from "@/lib/words";
import { useSheetDrag } from "./useSheetDrag";

// Search across the places you've ALREADY saved — nothing else. Adding lives on
// the + sheet. Two behaviours in one box:
//   • text  → substring match on name / tags / area ("pizza", "date", "toit").
//   • area  → if the query geocodes to a neighbourhood ("jayanagar"), switch to
//             a radius view: saved places within ~2.5km, nearest first.
const RADIUS_KM = 2.5;
const ALL_TAG_VALUES = Object.values(TAG_OPTIONS).flat();

// Records the geocode outcome for one exact query so we neither refetch nor let a
// stale area leak onto a changed query.
type AreaState = { q: string; hit: { name: string; lat: number; lng: number } | null; failed: boolean };

export default function CommandPalette({
  open,
  onClose,
  onPick,
  onAddNew,
}: {
  open: boolean;
  onClose: () => void;
  onPick: (id: string) => void;
  onAddNew: (query: string) => void; // "no matches" → jump to the + sheet, query carried over
}) {
  const places = usePlaces();
  const [q, setQ] = useState("");
  const [area, setArea] = useState<AreaState | null>(null);
  const [geoLoading, setGeoLoading] = useState(false);
  // Reset on every exit — the component stays mounted (parent toggles `open`),
  // so without this the query + stale area results leak into the next open.
  const close = () => {
    setQ("");
    setArea(null);
    onClose();
  };
  const { sheetRef, handleProps } = useSheetDrag(close);

  const trimmed = q.trim();
  const ql = trimmed.toLowerCase();
  const knownArea = trimmed ? knownAreaFromText(trimmed) : undefined;

  // Geocode when the query could be an area: long enough and not a controlled
  // tag word ("date", "café"). We deliberately do NOT skip on place-name matches
  // — a place literally named "Jayanagar Bakery" must not suppress the radius
  // view for the neighbourhood "jayanagar".
  const looksLikeTag = ql.length > 0 && ALL_TAG_VALUES.some((v) => v.startsWith(ql));
  const shouldGeo = trimmed.length >= 3 && !looksLikeTag;

  // Debounced geocode. All state writes are deferred into the timeout so the
  // effect body itself never setState (React 19 lint) and stale requests abort.
  useEffect(() => {
    if (!open || !shouldGeo) return;
    const ctrl = new AbortController();
    let active = true;
    const t = setTimeout(async () => {
      if (!active) return;
      setGeoLoading(true);
      const session = newSession();
      const { results } = await suggestPlaces(trimmed, session, { center: searchBias(), signal: ctrl.signal, areas: true });
      if (!active || ctrl.signal.aborted) return;
      const top = results.find((r) => isAreaResult(r.googleTypes));
      const at = top ? await areaPosition(top.placeId, session) : null;
      if (!active) return;
      const hit = top && at ? { name: top.name, ...at } : null;
      setArea({ q: trimmed, hit, failed: !!top && !at });
      setGeoLoading(false);
    }, 450);
    return () => {
      active = false;
      ctrl.abort();
      clearTimeout(t);
    };
  }, [open, trimmed, shouldGeo]);

  if (!open) return null;

  const pick = (id: string) => {
    onPick(id);
    close();
  };

  const activeArea = area && area.q === trimmed ? area.hit : null;
  const activeAreaName = activeArea?.name ?? knownArea ?? null;
  // We intend to geocode this query but haven't resolved it yet — show a
  // "searching" state instead of flashing "No matches".
  const geoPending = !knownArea && shouldGeo && (!area || area.q !== trimmed);

  // Area mode: everything within the radius of the geocoded centroid, nearest
  // first (catches adjacent neighbourhoods, not just an exact name match).
  const around = activeArea
    ? places
        .map((p) => ({ p, d: distanceKm(activeArea, { lat: p.lat, lng: p.lng }) }))
        .filter((x) => x.d <= RADIUS_KM)
        .sort((a, b) => a.d - b.d)
    : knownArea
      ? places
          .filter((p) => areaMatches(p.area, knownArea))
          .map((p) => ({ p, d: null }))
    : [];

  // Text mode: substring across name / area / address / tags / notes — so
  // a one-liner like "saw on insta, pizza looked unreal" is found by "pizza".
  const matches = (p: Place) =>
    p.name.toLowerCase().includes(ql) ||
    !!p.area?.toLowerCase().includes(ql) ||
    p.address.toLowerCase().includes(ql) ||
    p.notes.toLowerCase().includes(ql) ||
    visitNoteTexts(p).some((note) => note.includes(ql)) ||
    p.tags.some((t) => t.value.toLowerCase().includes(ql));
  const inName = (p: Place) => p.name.toLowerCase().includes(ql);
  const found = trimmed ? places.filter(matches) : places;
  const text = [...found.filter(inName), ...found.filter((p) => !inName(p))];
  // An area can be guessed from a few letters ("to" → Richmond Town), so saved
  // places whose name matches come first and are never hidden by it.
  const named = around.length ? text.filter(inName) : [];
  const near = around.filter((x) => !named.includes(x.p));

  const fmtDist = (d: number) => (d < 1 ? `${Math.round(d * 1000)} m` : `${d.toFixed(1)} km`);

  return (
    <div className="fixed inset-0 z-50" style={{ background: "rgba(6,7,10,0.62)" }} onClick={close}>
      <div
        ref={sheetRef}
        className="absolute inset-x-0 bottom-0 pb-[max(1rem,env(safe-area-inset-bottom))]"
        style={{
          background: "var(--bg-raised)",
          borderTopLeftRadius: "var(--radius-lg)",
          borderTopRightRadius: "var(--radius-lg)",
          boxShadow: "var(--shadow-sheet)",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <Command
          label="Search your places"
          shouldFilter={false}
          onKeyDown={(e) => e.key === "Escape" && close()}
          className="flex flex-col"
        >
          {/* handle + search field */}
          <div className="shrink-0 px-4 pt-2">
            <div {...handleProps} className="flex cursor-grab touch-none justify-center pb-2.5 pt-0.5">
              <div className="h-[4px] w-9 rounded-full" style={{ background: "var(--ink-line)" }} />
            </div>
            <div
              className="flex items-center gap-2.5 px-3.5"
              style={{ background: "var(--bg-elevated)", border: "1px solid var(--border-strong)", borderRadius: "var(--radius-sm)" }}
            >
              <Search size={16} strokeWidth={2.25} style={{ color: "var(--accent)" }} />
              <Command.Input
                autoFocus
                value={q}
                onValueChange={setQ}
                placeholder="Name, tag, or area — “jayanagar”, “date”…"
                className="min-w-0 flex-1 bg-transparent py-3 text-[15px] outline-none"
                style={{ color: "var(--text-primary)" }}
              />
              {/* fixed slot — the spinner appears/disappears without nudging the field */}
              <span className="grid h-3.5 w-3.5 shrink-0 place-items-center">
                {geoLoading && shouldGeo && <Loader2 size={14} className="animate-spin" style={{ color: "var(--text-tertiary)" }} />}
              </span>
              <button
                onClick={close}
                aria-label="Close"
                className="press grid h-6 w-6 shrink-0 place-items-center rounded-full"
                style={{ background: "var(--bg-raised)", color: "var(--text-tertiary)" }}
              >
                <X size={13} strokeWidth={2.25} />
              </button>
            </div>
          </div>

          {/* Fixed height (not max-height): the sheet is bottom-anchored, so a
              growing/shrinking list would ride the search field up and down as
              you type. A constant panel height keeps the field dead still. */}
          <Command.List className="scroll-quiet h-[44vh] overflow-y-auto px-3 pb-1 pt-2">
            {area?.q === trimmed && area.failed && (
              <p role="alert" className="py-3 text-center text-sm">Couldn’t open that place.</p>
            )}
            {activeAreaName && (around.length > 0 || text.length === 0) ? (
              <>
                {named.map((p) => <Row key={p.id} place={p} right={stateWord(p)} onPick={pick} />)}
                {(near.length > 0 || around.length === 0) && (
                  <div className="flex items-center gap-1.5 px-2 pb-1.5 text-[11px] font-semibold uppercase tracking-[0.06em]" style={{ color: "var(--text-tertiary)" }}>
                    <Navigation2 size={11} /> {activeArea ? "Around" : "In"} {activeAreaName}
                  </div>
                )}
                {around.length === 0 ? (
                  <p className="px-2 py-6 text-center text-[13px]" style={{ color: "var(--text-tertiary)" }}>
                    Nothing saved around {activeAreaName} yet.
                  </p>
                ) : (
                  near.map(({ p, d }) => <Row key={p.id} place={p} right={d == null ? "area" : fmtDist(d)} onPick={pick} />)
                )}
              </>
            ) : text.length === 0 ? (
              <div className="px-2 py-6 text-center">
                <p className="text-[13px]" style={{ color: "var(--text-tertiary)" }}>
                  {geoPending
                    ? `Searching “${trimmed}”…`
                    : places.length === 0
                      ? "No saved places yet — add one with +."
                      : "Nothing saved matches that."}
                </p>
                {trimmed && !geoPending && (
                  <button
                    onClick={() => {
                      const carry = trimmed;
                      setQ("");
                      setArea(null);
                      onAddNew(carry);
                    }}
                    className="press mt-3 inline-flex items-center gap-1.5 px-4 py-2.5 text-[13px] font-semibold"
                    style={{ borderRadius: "var(--radius-chip)", background: "oklch(0.97 0 0)", color: "oklch(0.16 0.006 260)" }}
                  >
                    <Plus size={14} strokeWidth={2.5} /> Add “{trimmed}” to your map
                  </button>
                )}
              </div>
            ) : (
              text.map((p) => <Row key={p.id} place={p} right={stateWord(p)} onPick={pick} />)
            )}
          </Command.List>
        </Command>
      </div>
    </div>
  );
}

const stateWord = (p: Place) => (displayState(p) === "visited" ? "been" : stateMeta(p).label.toLowerCase());

// One compact result row — a single line: state dot · name · area, with a
// right-aligned label (state, or distance in area mode).
function Row({ place, right, onPick }: { place: Place; right: string; onPick: (id: string) => void }) {
  const meta = stateMeta(place);
  return (
    <Command.Item
      value={place.id}
      onSelect={() => onPick(place.id)}
      className="mb-1 flex cursor-pointer items-center gap-2.5 rounded-[var(--radius-sm)] px-3 py-2"
      style={{ background: "var(--bg-elevated)" }}
    >
      <span className="h-2 w-2 shrink-0 rounded-[2px]" style={{ background: meta.color }} />
      <span className="min-w-0 flex-1 truncate text-[14px]">
        <span style={{ color: "var(--text-primary)" }}>{place.name}</span>
        {place.area && <span style={{ color: "var(--text-secondary)" }}> · {place.area}</span>}
      </span>
      <span className="shrink-0 text-[11.5px]" style={{ color: "var(--text-secondary)" }}>
        {right}
      </span>
    </Command.Item>
  );
}
