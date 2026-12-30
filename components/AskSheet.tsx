"use client";

import {
  EMPTY_FILTERS, TAG_GROUPS, appliedOf, askBites, buildQuery, describe, fromAsk, labelOf, setMatch, toggleTag, withAsk,
  type AskExtras, type Filters, type TagField,
} from "@/lib/filterVocab";
import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { ChevronDown, Clock, MapPin, RefreshCw, Sparkles, X } from "lucide-react";
import { parseFallback } from "@/lib/decide-fallback";
import { geocodeArea } from "@/lib/places";
import { BENGALURU_AREA_OPTIONS } from "@/lib/areas";
import { ownerHeaders } from "@/lib/sync/client";
import { TAG_OPTIONS } from "@/lib/types";
import { matchModeOf, type DecideQuery } from "@/lib/decide";
import { useDialogFocus } from "./useDialogFocus";
import { useBack } from "./useBack";
import MatchSwitch from "./MatchSwitch";

// Ask, back on the map.
//
// It used to live here as a mascot you tapped — "Can't decide? Ask me" — and it
// left on 2026-08-19 with DecideSheet, when swipe became a mode and Ask moved
// inside the deck's filter panel. The map still needs its own version: not a way
// into the deck, but a way to narrow the pins you are already looking at.

type Category = {
  id: "area" | "maxBudget" | "minRating" | TagField;
  label: string;
  values: { value: string; label: string }[];
};

const opt = (arr: string[]) => arr.map((v) => ({ value: v, label: labelOf(v) }));
const AREA_CAT: Category = { id: "area", label: "Area", values: opt(BENGALURU_AREA_OPTIONS) };
const CUISINE_CAT: Category = { id: "cuisines", label: "Cuisine", values: opt(TAG_OPTIONS.cuisine) };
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
  { id: "types", label: "Type", values: opt(TAG_OPTIONS.type) },
  { id: "staples", label: "Dishes & drinks", values: opt(TAG_OPTIONS.staple) },
  { id: "occasions", label: "Good for", values: opt(TAG_OPTIONS.occasion) },
  { id: "vibes", label: "Vibe", values: opt(TAG_OPTIONS.vibe) },
  { id: "practical", label: "Practical", values: opt(TAG_OPTIONS.practical) },
];

const isTagField = (id: Category["id"]): id is TagField => TAG_GROUPS.some((g) => g.field === id);

// The line on the map that says what is filtering it. `basic` says out loud that
// the sentence was read by the keyword parser, not the model: it changes what the
// results mean.
function summarize(f: Filters, text: string, basic: boolean) {
  return [text, basic && "basic matching", describe(appliedOf(f))].filter(Boolean).join(" · ");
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
  active = false,
  ratingLabel = "Your rating",
  onClose,
  onApply,
  onClear,
}: {
  open: boolean;
  // The map is filtered right now: opening again shows those picks to change.
  active?: boolean;
  ratingLabel?: string;
  onClose: () => void;
  onApply: (q: DecideQuery, said: string) => void;
  onClear?: () => void;
}) {
  const [nl, setNl] = useState("");
  const [thinking, setThinking] = useState(false);
  const [filters, setFilters] = useState<Filters>(EMPTY_FILTERS);
  const [extras, setExtras] = useState<AskExtras | null>(null);
  // What is on the map, so leaving without applying drops the edits.
  const applied = useRef<{ filters: Filters; extras: AskExtras | null }>({ filters: EMPTY_FILTERS, extras: null });
  const [picker, setPicker] = useState<Category["id"] | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const pendingAsk = useRef<AbortController | null>(null);

  const dirty = useMemo(
    () => !!nl.trim() || appliedOf(filters).length > 0 || askBites(extras),
    [nl, filters, extras]
  );
  const openCat = picker ? [...STANDARD_CATS, ...TAG_CATS].find((c) => c.id === picker) ?? null : null;
  const picked = (id: Category["id"]): string[] => {
    const v = filters[id];
    return Array.isArray(v) ? v : v == null || v === "" ? [] : [String(v)];
  };

  const restore = useEffectEvent(() => {
    const was = active ? applied.current : { filters: EMPTY_FILTERS, extras: null };
    setNl("");
    setThinking(false);
    setFilters(was.filters);
    setExtras(was.extras);
    setPicker(null);
  });
  useEffect(() => {
    if (!open) return;
    const t = window.setTimeout(() => {
      restore();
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

  useBack(open, onClose);

  if (!open) return null;

  const pick = (id: Category["id"], value: string) => {
    if (isTagField(id)) {
      setFilters((f) => (value ? toggleTag(f, id, value) : { ...f, [id]: [] }));
      return; // stays open: you may want two
    }
    setFilters((f) => ({ ...f, [id]: id === "area" ? value : value ? Number(value) : null }));
    setPicker(null);
  };

  const clear = () => {
    // An answer still on its way would put the picks back.
    pendingAsk.current?.abort();
    pendingAsk.current = null;
    setThinking(false);
    setNl("");
    setFilters(EMPTY_FILTERS);
    setExtras(null);
    setPicker(null);
    if (active) onClear?.();
  };

  const parseAsk = async (signal: AbortSignal) => {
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
    return { ...fromAsk(filters, q, text), text, basic };
  };

  const apply = async () => {
    if (pendingAsk.current) return;
    if (!dirty) {
      // Every pick taken off: show the whole map again.
      if (active) { onClear?.(); onClose(); }
      return;
    }
    const controller = new AbortController();
    pendingAsk.current = controller;
    setThinking(true);
    const parsed = await parseAsk(controller.signal);
    if (!parsed || controller.signal.aborted) return;
    const q = await geocodeQueryArea(withAsk(buildQuery(parsed.filters), parsed.extras));
    if (controller.signal.aborted) return;
    pendingAsk.current = null;
    setThinking(false);
    applied.current = { filters: parsed.filters, extras: parsed.extras };
    const text = parsed.text || (askBites(parsed.extras) ? parsed.extras!.said : "");
    onApply(q, summarize(parsed.filters, text, parsed.basic));
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50" style={{ background: "rgba(10,8,12,0.64)" }} onClick={onClose}>
      <AskDialog>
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
            onKeyDown={(e) => e.key === "Enter" && void apply()}
            placeholder="Somewhere cheap in Indiranagar…"
            className="min-w-0 flex-1 bg-transparent py-2.5 text-[14px] outline-none"
            style={{ color: "var(--text-primary)" }}
          />
          <button
            onClick={() => apply()}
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

        {askBites(extras) && (
          <button
            onClick={() => setExtras(null)}
            aria-label={`Remove “${extras!.said}”`}
            className="press mt-2.5 flex min-h-[34px] max-w-full items-center gap-1.5 px-3 text-[12.5px] font-semibold"
            style={{ borderRadius: "var(--radius-chip)", background: "oklch(0.97 0 0)", color: "oklch(0.16 0.006 260)" }}
          >
            <span className="truncate">“{extras!.said}”</span>
            <X size={12} strokeWidth={2.5} className="shrink-0" />
          </button>
        )}

        <div className="mt-2.5 flex flex-wrap gap-1.5">
          {STANDARD_CATS.map((cat) => (
            <CatChip
              key={cat.id}
              cat={cat.id === "minRating" ? { ...cat, label: ratingLabel } : cat}
              picked={picked(cat.id)}
              isOpen={picker === cat.id}
              onToggle={() => setPicker((p) => (p === cat.id ? null : cat.id))}
            />
          ))}
        </div>
        {openCat && STANDARD_CATS.some((c) => c.id === openCat.id) && (
          <ValueList cat={openCat} picked={picked(openCat.id)} onPick={pick}
            match={
              isTagField(openCat.id) && picked(openCat.id).length > 1 ? (
                <MatchSwitch
                  group={openCat.label}
                  count={picked(openCat.id).length}
                  mode={matchModeOf(filters.match, openCat.id)}
                  onPick={(mode) => setFilters((f) => setMatch(f, openCat.id as TagField, mode))}
                />
              ) : null
            }
          />
        )}

        <div className="mt-3 pt-3" style={{ borderTop: "1px solid var(--border)" }}>
          <div className="scroll-quiet flex gap-1.5 overflow-x-auto pb-0.5">
            {TAG_CATS.map((cat) => (
              <CatChip
                key={cat.id}
                cat={cat}
                picked={picked(cat.id)}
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
            <ValueList cat={openCat} picked={picked(openCat.id)} onPick={pick}
            match={
              isTagField(openCat.id) && picked(openCat.id).length > 1 ? (
                <MatchSwitch
                  group={openCat.label}
                  count={picked(openCat.id).length}
                  mode={matchModeOf(filters.match, openCat.id)}
                  onPick={(mode) => setFilters((f) => setMatch(f, openCat.id as TagField, mode))}
                />
              ) : null
            }
          />
          )}
        </div>

        <button
          onClick={() => apply()}
          disabled={thinking || (!dirty && !active)}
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
      </AskDialog>
    </div>
  );
}

// Its own component so focus moves in when the sheet opens and back out when it closes.
function AskDialog({ children }: { children: React.ReactNode }) {
  const ref = useDialogFocus<HTMLDivElement>();
  return (
    <div
      ref={ref}
      role="dialog"
      aria-modal="true"
      aria-label="Filter places"
      tabIndex={-1}
      className="animate-rise absolute inset-x-0 bottom-0 max-h-[82vh] overflow-y-auto px-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] pt-4 outline-none"
      style={{
        background: "var(--bg-raised)",
        borderTopLeftRadius: "var(--radius-lg)",
        borderTopRightRadius: "var(--radius-lg)",
        boxShadow: "var(--shadow-sheet)",
      }}
      onClick={(e) => e.stopPropagation()}
    >
      {children}
    </div>
  );
}

function CatChip({
  cat,
  picked,
  isOpen,
  onToggle,
}: {
  cat: Category;
  picked: string[];
  isOpen: boolean;
  onToggle: () => void;
}) {
  const active = picked.length > 0;
  const chosen = (cat.values.find((v) => v.value === picked[0])?.label ?? picked[0]) + (picked.length > 1 ? ` +${picked.length - 1}` : "");
  const shownLabel = active
    ? cat.id === "minRating" ? `${cat.label} ${chosen}` : chosen
    : cat.label;
  const highlight = active || isOpen;
  return (
    <button
      onClick={onToggle}
      className="press flex shrink-0 items-center gap-1 px-3 py-1.5 text-[12px] font-semibold transition-colors"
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
  picked,
  match,
  onPick,
}: {
  cat: Category;
  picked: string[];
  match: React.ReactNode;
  onPick: (id: Category["id"], value: string) => void;
}) {
  const [customArea, setCustomArea] = useState("");
  const typedArea = customArea.trim();
  const known = new Set(cat.values.map((v) => v.value));
  const values = [
    { value: "", label: "Any" },
    ...cat.values,
    ...picked.filter((v) => !known.has(v)).map((v) => ({ value: v, label: labelOf(v) })),
  ];
  return (
    <div
      className="animate-rise scroll-quiet mt-2 flex max-h-[34vh] flex-col gap-2 overflow-y-auto p-3"
      style={{ background: "var(--bg-elevated)", border: "1px solid var(--border-strong)", borderRadius: "var(--radius-sm)" }}
    >
      {isTagField(cat.id) && (
        <div className="flex min-h-[36px] items-center justify-between gap-3 text-[12.5px]" style={{ color: "var(--text-tertiary)" }}>
          {match ? "Places with" : "Pick one or more"}
          {match}
        </div>
      )}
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
          const on = v.value ? picked.includes(v.value) : picked.length === 0;
          return (
            <button
              key={v.value || "any"}
              aria-pressed={on}
              onClick={() => onPick(cat.id, v.value)}
              className="press px-3 py-1.5 text-[12.5px] font-semibold transition-colors"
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
