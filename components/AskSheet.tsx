"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, Clock, MapPin, RefreshCw, Sparkles, X } from "lucide-react";
import { parseFallback } from "@/lib/decide-fallback";
import { geocodeArea } from "@/lib/places";
import { BENGALURU_AREA_OPTIONS } from "@/lib/areas";
import { ownerHeaders } from "@/lib/sync/client";
import { TAG_OPTIONS } from "@/lib/types";
import type { DecideQuery } from "@/lib/decide";

// Ask, back on the map.
//
// It used to live here as a mascot you tapped — "Can't decide? Ask me" — and it
// left on 2026-08-19 with DecideSheet, when swipe became a mode and Ask moved
// inside the deck's filter panel. The map still needs its own version: not a way
// into the deck, but a way to narrow the pins you are already looking at.

type FilterField =
  | "area"
  | "cuisine"
  | "maxBudget"
  | "minRating"
  | "type"
  | "staple"
  | "occasion"
  | "vibe"
  | "practical";
type Category = { id: FilterField; label: string; values: { value: string; label: string }[] };

type Filters = {
  // Parsed, not chipped. "somewhere I haven't tried" is a real narrowing and
  // the map used to drop it on the floor: buildQuery hardcoded lifecycle:"any"
  // and there was no field to put it in. There is still no chip for it — it
  // shows up in the summary line instead, which is where the ask is echoed.
  lifecycle: "any" | "watchlist" | "visited" | "favorites";
  area: string;
  cuisine: string;
  maxBudget: number | null;
  minRating: number | null;
  type: string;
  staple: string;
  occasion: string;
  vibe: string;
  practical: string;
  openNow: boolean;
};

type Extras = Pick<
  DecideQuery,
  | "areaCenter"
  | "keywords"
  | "boostRatings"
  | "excludeCuisines"
  | "excludeTypes"
  | "excludeStaples"
  | "excludeOccasions"
  | "excludeVibes"
  | "excludePractical"
> & {
  // The FULL arrays the parse produced, kept beside the single-select chips.
  // "japanese or korean" parses to both and the chip can only show one; without
  // this the second one was silently dropped on the way to the ranker.
  multi?: Partial<Record<MultiField, string[]>>;
};

type MultiField = "types" | "cuisines" | "staples" | "occasions" | "vibes" | "practical";

// Chip field → the DecideQuery array it feeds.
const MULTI_OF: Record<MultiField, keyof Filters> = {
  types: "type",
  cuisines: "cuisine",
  staples: "staple",
  occasions: "occasion",
  vibes: "vibe",
  practical: "practical",
};

const EMPTY_FILTERS: Filters = {
  lifecycle: "any",
  area: "",
  cuisine: "",
  maxBudget: null,
  minRating: null,
  type: "",
  staple: "",
  occasion: "",
  vibe: "",
  practical: "",
  openNow: false,
};

const opt = (arr: string[]) => arr.map((v) => ({ value: v, label: v }));
const AREA_CAT: Category = { id: "area", label: "Area", values: opt(BENGALURU_AREA_OPTIONS) };
const CUISINE_CAT: Category = { id: "cuisine", label: "Cuisine", values: opt(TAG_OPTIONS.cuisine) };
const BUDGET_CAT: Category = {
  id: "maxBudget",
  label: "Budget",
  values: [500, 1000, 1500, 2500].map((n) => ({
    value: String(n),
    label: `Under ₹${n.toLocaleString("en-IN")}`,
  })),
};
const RATING_CAT: Category = {
  id: "minRating",
  label: "Your rating",
  values: [3.5, 4, 4.5].map((n) => ({ value: String(n), label: `${n.toFixed(1)}+` })),
};
const STANDARD_CATS: Category[] = [AREA_CAT, CUISINE_CAT, BUDGET_CAT, RATING_CAT];
const TAG_CATS: Category[] = [
  { id: "type", label: "Type", values: opt(TAG_OPTIONS.type) },
  { id: "staple", label: "Staple", values: opt(TAG_OPTIONS.staple) },
  { id: "occasion", label: "Occasion", values: opt(TAG_OPTIONS.occasion) },
  { id: "vibe", label: "Vibe", values: opt(TAG_OPTIONS.vibe) },
  { id: "practical", label: "Practical", values: opt(TAG_OPTIONS.practical) },
];

// The values to send for one namespace. The chip holds one; the parse may have
// found several. Keeping the rest only when the chip still shows the FIRST of
// them means a hand-picked chip overrides the ask (you chose it, you meant it)
// while an untouched one carries everything that was asked for.
function valuesFor(f: Filters, x: Extras, field: MultiField): string[] | undefined {
  const chip = f[MULTI_OF[field]] as string;
  if (!chip) return undefined;
  const parsed = x.multi?.[field];
  return parsed?.length && parsed[0] === chip ? parsed : [chip];
}

function buildQuery(f: Filters, x: Extras): DecideQuery {
  const q: DecideQuery = { lifecycle: f.lifecycle };
  if (f.openNow) q.openNow = true;
  q.cuisines = valuesFor(f, x, "cuisines");
  q.types = valuesFor(f, x, "types");
  q.staples = valuesFor(f, x, "staples");
  q.occasions = valuesFor(f, x, "occasions");
  q.vibes = valuesFor(f, x, "vibes");
  q.practical = valuesFor(f, x, "practical");
  if (x.boostRatings?.length) q.boostRatings = x.boostRatings;
  if (f.area) {
    q.area = f.area;
    if (x.areaCenter) q.areaCenter = x.areaCenter;
  }
  if (f.maxBudget != null) q.maxBudget = f.maxBudget;
  if (f.minRating != null) q.minRating = f.minRating;
  if (x.keywords?.length) q.keywords = x.keywords;
  for (const k of [
    "excludeCuisines",
    "excludeTypes",
    "excludeStaples",
    "excludeOccasions",
    "excludeVibes",
    "excludePractical",
  ] as const) {
    if (x[k]?.length) q[k] = x[k];
  }
  return q;
}

function mergeParsed(f: Filters, q: DecideQuery): Filters {
  return {
    ...f,
    lifecycle: q.lifecycle ?? f.lifecycle,
    area: q.area ?? f.area,
    cuisine: q.cuisines?.[0] ?? f.cuisine,
    maxBudget: q.maxBudget ?? f.maxBudget,
    minRating: q.minRating ?? f.minRating,
    type: q.types?.[0] ?? f.type,
    staple: q.staples?.[0] ?? f.staple,
    occasion: q.occasions?.[0] ?? f.occasion,
    vibe: q.vibes?.[0] ?? f.vibe,
    practical: q.practical?.[0] ?? f.practical,
    openNow: q.openNow ?? f.openNow,
  };
}

function extrasFromParsed(prev: Extras, q: DecideQuery): Extras {
  return {
    areaCenter: q.area ? q.areaCenter : prev.areaCenter,
    keywords: q.keywords,
    // Parsed by both the model and the offline fallback, consumed by
    // rankPlaces, and until now thrown away in between — "great ambiance" and
    // "good value" had no effect on either surface.
    boostRatings: q.boostRatings,
    multi: {
      types: q.types,
      cuisines: q.cuisines,
      staples: q.staples,
      occasions: q.occasions,
      vibes: q.vibes,
      practical: q.practical,
    },
    excludeCuisines: q.excludeCuisines,
    excludeTypes: q.excludeTypes,
    excludeStaples: q.excludeStaples,
    excludeOccasions: q.excludeOccasions,
    excludeVibes: q.excludeVibes,
    excludePractical: q.excludePractical,
  };
}

const LIFECYCLE_LABEL: Record<Filters["lifecycle"], string> = {
  any: "",
  watchlist: "not been yet",
  visited: "been before",
  favorites: "favourites",
};

function summarize(f: Filters, text: string, basic = false) {
  const bits: string[] = [];
  if (text) bits.push(text);
  // Says out loud that the sentence was read by the keyword parser, not the
  // model. It changes what the results mean, so it belongs on the line that
  // already tells you what you are looking at.
  if (basic) bits.push("basic matching");
  if (f.lifecycle !== "any") bits.push(LIFECYCLE_LABEL[f.lifecycle]);
  if (f.area) bits.push(f.area);
  for (const k of ["cuisine", "type", "staple", "occasion", "vibe", "practical"] as const) {
    if (f[k]) bits.push(f[k]);
  }
  if (f.maxBudget != null) bits.push(`under ₹${f.maxBudget.toLocaleString("en-IN")}`);
  if (f.minRating != null) bits.push(`${f.minRating.toFixed(1)}+`);
  if (f.openNow) bits.push("open now");
  return bits.join(" · ");
}

async function geocodeQueryArea(q: DecideQuery): Promise<DecideQuery> {
  if (!q.area || q.areaCenter) return q;
  try {
    const hit = await geocodeArea(q.area);
    if (hit) return { ...q, area: hit.name, areaCenter: { lat: hit.lat, lng: hit.lng } };
  } catch {
    // Keep the area name fallback.
  }
  return q;
}

export default function AskSheet({
  open,
  ratingLabel = "Your rating",
  onClose,
  onApply,
}: {
  open: boolean;
  ratingLabel?: string;
  onClose: () => void;
  onApply: (q: DecideQuery, said: string) => void;
}) {
  const [nl, setNl] = useState("");
  const [thinking, setThinking] = useState(false);
  const [filters, setFilters] = useState<Filters>(EMPTY_FILTERS);
  const [extras, setExtras] = useState<Extras>({});
  const [picker, setPicker] = useState<FilterField | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const pendingAsk = useRef<AbortController | null>(null);

  const dirty = useMemo(
    () =>
      !!nl.trim() ||
      Object.entries(filters).some(([k, v]) =>
        k === "openNow" ? v === true : k === "lifecycle" ? v !== "any" : v != null && v !== ""
      ) ||
      // `multi` is excluded: extrasFromParsed always writes the object (its
      // fields may all be undefined), so counting it made `dirty` permanently
      // true after ANY ask — which lit the Clear button and made the deck offer
      // to loosen a lens that was narrowing nothing.
      Object.entries(extras).some(([k, v]) =>
        k === "multi" ? false : Array.isArray(v) ? v.length > 0 : v != null
      ),
    [nl, filters, extras]
  );
  const openCat = picker ? [...STANDARD_CATS, ...TAG_CATS].find((c) => c.id === picker) ?? null : null;
  const valueOf = (id: FilterField): string => {
    const v = filters[id];
    return v == null || v === "" ? "" : String(v);
  };

  useEffect(() => {
    if (!open) return;
    const t = window.setTimeout(() => {
      setNl("");
      setThinking(false);
      setFilters(EMPTY_FILTERS);
      setExtras({});
      setPicker(null);
      inputRef.current?.focus();
    }, 60);
    return () => {
      window.clearTimeout(t);
      pendingAsk.current?.abort();
      pendingAsk.current = null;
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  const setField = (id: FilterField, value: string) => {
    setFilters((f) => ({
      ...f,
      [id]: id === "maxBudget" || id === "minRating" ? (value ? Number(value) : null) : value,
    }));
    if (id === "area") setExtras((x) => ({ ...x, areaCenter: undefined }));
    setPicker(null);
  };

  const clear = () => {
    setNl("");
    setFilters(EMPTY_FILTERS);
    setExtras({});
    setPicker(null);
  };

  const parseAsk = async (signal: AbortSignal): Promise<{
    filters: Filters;
    extras: Extras;
    text: string;
    basic: boolean;
  } | null> => {
    const text = nl.trim();
    if (!text) return { filters, extras, text, basic: false };
    let q: DecideQuery;
    // `basic` = the model layer didn't answer and the offline keyword parser
    // did. It has to be visible: a silently-degraded parse is exactly how the
    // whole feature ran for weeks looking fine and understanding almost
    // nothing. The route reports which one served the query.
    let basic = true;
    try {
      const res = await fetch("/api/decide", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...ownerHeaders() },
        body: JSON.stringify({ prompt: text }),
        signal,
      });
      const data = await res.json();
      if (data.query) {
        q = data.query;
        basic = data.parsedBy !== "model";
      } else {
        q = parseFallback(text);
      }
    } catch {
      q = parseFallback(text);
    }
    if (signal.aborted) return null;
    q = await geocodeQueryArea(q);
    const nextFilters = mergeParsed(filters, q);
    const nextExtras = extrasFromParsed(extras, q);
    return { filters: nextFilters, extras: nextExtras, text, basic };
  };

  const apply = async (parseText: boolean) => {
    if (pendingAsk.current || !dirty) return;
    const controller = new AbortController();
    pendingAsk.current = controller;
    setThinking(true);
    const parsed = parseText
      ? await parseAsk(controller.signal)
      : { filters, extras, text: nl.trim(), basic: false };
    if (!parsed || controller.signal.aborted) return;
    const q = await geocodeQueryArea(buildQuery(parsed.filters, parsed.extras));
    if (controller.signal.aborted) return;
    pendingAsk.current = null;
    setThinking(false);
    onApply(q, summarize(parsed.filters, parsed.text, parsed.basic));
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50" style={{ background: "rgba(10,8,12,0.64)" }} onClick={onClose}>
      <div
        className="animate-rise absolute inset-x-0 bottom-0 max-h-[82vh] overflow-y-auto px-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] pt-4"
        style={{
          background: "var(--bg-raised)",
          borderTopLeftRadius: "var(--radius-lg)",
          borderTopRightRadius: "var(--radius-lg)",
          boxShadow: "var(--shadow-sheet)",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-3 flex items-center justify-between">
          <span className="eyebrow" style={{ color: "var(--accent)" }}>
            Ask
          </span>
          <div className="flex items-center gap-2">
            {dirty && (
              <button
                onClick={clear}
                className="press px-2 py-1 text-[12px] font-semibold"
                style={{ color: "var(--text-tertiary)" }}
              >
                Clear all
              </button>
            )}
            <button
              onClick={onClose}
              aria-label="Close ask"
              className="press grid h-8 w-8 place-items-center rounded-full"
              style={{ background: "var(--bg-elevated)", color: "var(--text-tertiary)" }}
            >
              <X size={15} strokeWidth={2.25} />
            </button>
          </div>
        </div>

        <div
          className="flex items-center gap-2 px-3"
          style={{
            background: "var(--bg-elevated)",
            border: "1px solid var(--border-strong)",
            borderRadius: "var(--radius-sm)",
          }}
        >
          <Sparkles size={15} strokeWidth={2.25} style={{ color: "var(--accent)" }} />
          <input
            ref={inputRef}
            value={nl}
            onChange={(e) => setNl(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && apply(true)}
            placeholder="Somewhere cheap in Indiranagar…"
            className="min-w-0 flex-1 bg-transparent py-2.5 text-[14px] outline-none"
            style={{ color: "var(--text-primary)" }}
          />
          <button
            onClick={() => apply(true)}
            disabled={thinking || !dirty}
            className="press flex shrink-0 items-center gap-1.5 px-3 py-1.5 text-[12.5px] font-bold disabled:opacity-40"
            style={{
              background: "oklch(0.97 0 0)",
              color: "oklch(0.16 0.006 260)",
              borderRadius: "var(--radius-chip)",
            }}
          >
            {thinking ? <RefreshCw size={13} className="animate-spin" /> : <Sparkles size={13} strokeWidth={2.25} />}
            Ask
          </button>
        </div>

        <div className="mt-2.5 flex flex-wrap gap-1.5">
          {STANDARD_CATS.map((cat) => (
            <CatChip
              key={cat.id}
              cat={cat.id === "minRating" ? { ...cat, label: ratingLabel } : cat}
              value={valueOf(cat.id)}
              isOpen={picker === cat.id}
              onToggle={() => setPicker((p) => (p === cat.id ? null : cat.id))}
            />
          ))}
        </div>
        {openCat && STANDARD_CATS.some((c) => c.id === openCat.id) && (
          <ValueList cat={openCat} value={valueOf(openCat.id)} onPick={setField} />
        )}

        <div className="mt-3 pt-3" style={{ borderTop: "1px solid var(--border)" }}>
          <div className="scroll-quiet flex gap-1.5 overflow-x-auto pb-0.5">
            {TAG_CATS.map((cat) => (
              <CatChip
                key={cat.id}
                cat={cat}
                value={valueOf(cat.id)}
                isOpen={picker === cat.id}
                onToggle={() => setPicker((p) => (p === cat.id ? null : cat.id))}
              />
            ))}
            <button
              onClick={() => setFilters((f) => ({ ...f, openNow: !f.openNow }))}
              className="press flex shrink-0 items-center gap-1 px-3 py-1.5 text-[12px] font-medium transition-colors"
              style={{
                borderRadius: "var(--radius-chip)",
                background: filters.openNow ? "var(--s-watchlist)" : "transparent",
                color: filters.openNow ? "#1a1206" : "var(--text-secondary)",
                border: `1px solid ${filters.openNow ? "var(--s-watchlist)" : "var(--border-strong)"}`,
              }}
            >
              <Clock size={11} /> Open now
            </button>
          </div>
          {openCat && TAG_CATS.some((c) => c.id === openCat.id) && (
            <ValueList cat={openCat} value={valueOf(openCat.id)} onPick={setField} />
          )}
        </div>

        <button
          onClick={() => apply(!!nl.trim())}
          disabled={thinking || !dirty}
          className="press mt-4 flex w-full items-center justify-center gap-2 py-3 text-[14px] font-bold disabled:opacity-40"
          style={{
            background: "oklch(0.97 0 0)",
            color: "oklch(0.16 0.006 260)",
            borderRadius: "var(--radius-sm)",
          }}
        >
          {thinking ? <RefreshCw size={14} className="animate-spin" /> : <MapPin size={14} strokeWidth={2.25} />}
          Show on map
        </button>
      </div>
    </div>
  );
}

function CatChip({
  cat,
  value,
  isOpen,
  onToggle,
}: {
  cat: Category;
  value: string;
  isOpen: boolean;
  onToggle: () => void;
}) {
  const active = value !== "";
  const chosen = cat.values.find((v) => v.value === value)?.label;
  const shownLabel = active && chosen
    ? cat.id === "minRating" ? `${cat.label} ${chosen}` : chosen
    : cat.label;
  const highlight = active || isOpen;
  return (
    <button
      onClick={onToggle}
      className="press flex shrink-0 items-center gap-1 px-3 py-1.5 text-[12px] font-semibold capitalize transition-colors"
      style={{
        borderRadius: "var(--radius-chip)",
        background: highlight ? "oklch(0.97 0 0)" : "transparent",
        color: highlight ? "oklch(0.16 0.006 260)" : "var(--text-secondary)",
        border: `1px solid ${highlight ? "oklch(0.97 0 0)" : "var(--border-strong)"}`,
      }}
    >
      {shownLabel}
      <ChevronDown
        size={12}
        strokeWidth={2.5}
        style={{ transform: isOpen ? "rotate(180deg)" : "none", transition: "transform 0.15s" }}
      />
    </button>
  );
}

function ValueList({
  cat,
  value,
  onPick,
}: {
  cat: Category;
  value: string;
  onPick: (id: FilterField, value: string) => void;
}) {
  const [customArea, setCustomArea] = useState("");
  const typedArea = customArea.trim();
  const values = [{ value: "", label: "Any" }, ...cat.values];
  return (
    <div
      className="animate-rise scroll-quiet mt-2 flex max-h-[34vh] flex-col gap-2 overflow-y-auto p-3"
      style={{ background: "var(--bg-elevated)", border: "1px solid var(--border-strong)", borderRadius: "var(--radius-sm)" }}
    >
      {cat.id === "area" && (
        <div
          className="flex items-center gap-2 px-3"
          style={{
            background: "var(--bg-raised)",
            border: "1px solid var(--border-strong)",
            borderRadius: "var(--radius-sm)",
          }}
        >
          <MapPin size={14} strokeWidth={2.25} style={{ color: "var(--text-tertiary)" }} />
          <input
            value={customArea}
            onChange={(e) => setCustomArea(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && typedArea) onPick("area", typedArea);
            }}
            placeholder="Type any area"
            className="min-w-0 flex-1 bg-transparent py-2.5 text-[13px] outline-none"
            style={{ color: "var(--text-primary)" }}
          />
          <button
            onClick={() => typedArea && onPick("area", typedArea)}
            disabled={!typedArea}
            className="press px-3 py-1.5 text-[12px] font-bold disabled:opacity-40"
            style={{ background: "oklch(0.97 0 0)", color: "oklch(0.16 0.006 260)", borderRadius: "var(--radius-chip)" }}
          >
            Use
          </button>
        </div>
      )}
      <div className="flex flex-wrap gap-1.5">
        {values.map((v) => {
          const on = value === v.value;
          return (
            <button
              key={v.value || "any"}
              onClick={() => onPick(cat.id, v.value)}
              className="press px-3 py-1.5 text-[12.5px] font-semibold capitalize transition-colors"
              style={{
                borderRadius: "var(--radius-chip)",
                background: on ? "oklch(0.97 0 0)" : "transparent",
                color: on ? "oklch(0.16 0.006 260)" : "var(--text-secondary)",
                border: `1px solid ${on ? "oklch(0.97 0 0)" : "var(--border-strong)"}`,
              }}
            >
              {v.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}
