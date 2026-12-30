import { TAG_OPTIONS, type TagNamespace } from "./types";
import type { Place } from "./types";
import type { DeckSource } from "./deck";
import { matchModeOf, type DecideQuery, type MatchMode, type TagField } from "./decide";
import { parseFallback } from "./decide-fallback";
import { labelOf } from "./labels";
import { searchableOnSwiggy } from "./swiggyTerms";

// ---------------------------------------------------------------------------
// The deck's filter vocabulary — one list, shared by the first-open form and
// the deck's filter sheet, so the two can never drift into two languages.
//
// Each group is exactly one DecideQuery field, so what a chip says is what the
// ranker and the Swiggy planner receive. A group shows a SHORT list (the few
// values people reach for); the rest of its vocabulary is one search away.
// On a New deck a group only offers values Swiggy has a term for
// (searchableOnSwiggy) — a chip the catalogue search would silently ignore is
// the over-promise this editor exists to remove.
// ---------------------------------------------------------------------------

export type { TagField };
export { labelOf };

export interface TagGroup {
  field: TagField;
  title: string;
  // Shown before any search. Ordered by what the measured catalogue answers
  // best (2026-10-07: cuisines and these moods return 28–30 rated rows at
  // Indiranagar, Koramangala and Whitefield; "Bar" returns name matches, so it
  // is not first).
  short: string[];
  all: string[];
}

export const TAG_GROUPS: TagGroup[] = [
  {
    field: "cuisines",
    title: "Cuisine",
    short: ["north-indian", "south-indian", "italian", "chinese", "japanese"],
    all: TAG_OPTIONS.cuisine,
  },
  {
    field: "staples",
    title: "Dishes & drinks",
    short: ["biryani", "pizza", "burger", "dosa", "momos"],
    all: TAG_OPTIONS.staple,
  },
  {
    field: "types",
    title: "Kind of place",
    short: ["café", "restaurant", "bar", "pub", "dessert"],
    all: TAG_OPTIONS.type,
  },
  {
    field: "vibes",
    title: "Vibe",
    short: ["rooftop", "lively", "outdoor", "fine-dining", "romantic"],
    all: TAG_OPTIONS.vibe,
  },
  {
    field: "practical",
    title: "Practical",
    short: ["pure-veg", "veg-options", "parking", "live-music", "groups"],
    all: TAG_OPTIONS.practical,
  },
  {
    field: "occasions",
    title: "Good for",
    short: ["date", "friends", "family", "cousins", "work"],
    all: TAG_OPTIONS.occasion,
  },
];

// The tag a typed one already is ("Craft beer", "late night"), so adding it by
// hand never makes a twin.
export function knownTag(ns: TagNamespace, typed: string): string | undefined {
  const flat = (s: string) => s.trim().toLowerCase().replace(/[\s-]+/g, " ");
  return TAG_OPTIONS[ns].find((v) => flat(v) === flat(typed) || flat(labelOf(v)) === flat(typed));
}

// What a group may offer on this deck. Saved and Both offer the whole tag
// vocabulary (your own places carry every tag; on Both the saved half honours
// what Swiggy can't). New offers only what has a Swiggy term.
export function offerable(group: TagGroup, source: DeckSource): string[] {
  if (source !== "new") return group.all;
  return group.all.filter((v) => searchableOnSwiggy(group.field, v));
}

// The chips a group shows right now: its short list (what this deck can
// offer), plus anything already picked — a pick made through search must
// never vanish from view, or it can't be seen or cleared.
export function chipsFor(group: TagGroup, source: DeckSource, picked: string[]): string[] {
  const allowed = new Set(offerable(group, source));
  const shown = group.short.filter((v) => allowed.has(v));
  for (const p of picked) if (!shown.includes(p)) shown.push(p);
  return shown;
}

export type Suggestion =
  | { kind: "tag"; field: TagField; value: string; label: string; group: string }
  | { kind: "area"; value: string; label: string; group: string };

// Type-ahead across every group, plus the areas this deck actually holds.
// Prefix match on any word ("kor" → Koramangala, Korean; "ind" → North
// Indian, Indiranagar). Areas come from the pool the deck is drawing on, so a
// suggestion is always somewhere that has places — in whatever city the
// person is in. A typed area that isn't in the pool is offered as itself.
export function suggest(
  text: string,
  source: DeckSource,
  areas: string[],
  // Tags of your own that are on your places ("burmese").
  own: { field: TagField; value: string }[] = [],
  limit = 8
): Suggestion[] {
  const q = text.trim().toLowerCase();
  if (!q) return [];
  const hit = (label: string, value: string) =>
    [label, value.replace(/-/g, " ")].some((s) =>
      s
        .toLowerCase()
        .split(/[\s/]+/)
        .some((w) => w.startsWith(q))
    ) || label.toLowerCase().startsWith(q);

  const out: Suggestion[] = [];
  for (const a of areas) {
    if (hit(a, a)) out.push({ kind: "area", value: a, label: a, group: "Area" });
  }
  for (const g of TAG_GROUPS) {
    for (const v of offerable(g, source)) {
      const label = labelOf(v);
      if (hit(label, v)) out.push({ kind: "tag", field: g.field, value: v, label, group: g.title });
    }
  }
  if (source !== "new") {
    for (const { field, value } of own) {
      const g = TAG_GROUPS.find((x) => x.field === field)!;
      const label = labelOf(value);
      if (!g.all.includes(value) && hit(label, value)) out.push({ kind: "tag", field, value, label, group: g.title });
    }
  }
  const trimmed = out.slice(0, limit);
  const typed = text.trim();
  // Only when no area this deck knows matched — otherwise "kor" would offer
  // "Use “kor” as the area" right under Koramangala.
  const knownArea = out.some((s) => s.kind === "area");
  // Nor for one of our own words this deck can't search ("cozy" on New).
  const ourWord = TAG_GROUPS.some((g) => g.all.some((v) => hit(labelOf(v), v)));
  // And only for something shaped like a place name — a few words, no commas.
  // "cheap biryani, not a bar" is a sentence for Ask, not a locality.
  const placeShaped = /^[\p{L}\p{N} .'-]+$/u.test(typed) && typed.split(/\s+/).length <= 3;
  if (typed.length >= 3 && !knownArea && !ourWord && placeShaped) {
    trimmed.push({ kind: "area", value: typed, label: `Use “${typed}” as the area`, group: "Area" });
  }
  return trimmed;
}

// ---------------------------------------------------------------------------
// The lens's filter state, and the query it becomes.
// ---------------------------------------------------------------------------

export type Lifecycle = "any" | "favorites" | "watchlist" | "visited";

export type Filters = {
  lifecycle: Lifecycle;
  area: string;
  maxBudget: number | null;
  minRating: number | null;
  openNow: boolean;
  // "Either" or "Both" per group, once someone has chosen (matchModeOf otherwise).
  match?: DecideQuery["match"];
} & Record<TagField, string[]>;

export const EMPTY_FILTERS: Filters = {
  lifecycle: "any",
  area: "",
  maxBudget: null,
  minRating: null,
  openNow: false,
  cuisines: [],
  staples: [],
  types: [],
  vibes: [],
  practical: [],
  occasions: [],
};

export function buildQuery(f: Filters): DecideQuery {
  const q: DecideQuery = { lifecycle: f.lifecycle };
  if (f.openNow) q.openNow = true;
  for (const g of TAG_GROUPS) {
    const picked = f[g.field];
    if (picked.length) q[g.field] = [...picked];
    const mode = f.match?.[g.field];
    if (mode && picked.length > 1) q.match = { ...q.match, [g.field]: mode };
  }
  if (f.area) q.area = f.area;
  if (f.maxBudget != null) q.maxBudget = f.maxBudget;
  if (f.minRating != null) q.minRating = f.minRating;
  return q;
}

export const BUDGETS = [500, 1000, 1500, 2500];
export const RATINGS = [3.5, 4, 4.5];

export const LIFECYCLES: { value: Lifecycle; label: string }[] = [
  { value: "any", label: "All" },
  { value: "favorites", label: "Favorites" },
  { value: "watchlist", label: "Watchlist" },
  { value: "visited", label: "Been" },
];

// Every pick as a removable chip, in reading order — the deck's applied row.
// `join` is the word between this pick and the one before it in its group.
export type Applied = { key: string; label: string; join?: "or" | "and"; remove: (f: Filters) => Filters };

export function appliedOf(f: Filters): Applied[] {
  const out: Applied[] = [];
  if (f.lifecycle !== "any") {
    out.push({
      key: "lifecycle",
      label: LIFECYCLES.find((l) => l.value === f.lifecycle)?.label ?? f.lifecycle,
      remove: (x) => ({ ...x, lifecycle: "any" }),
    });
  }
  if (f.area) out.push({ key: "area", label: f.area, remove: (x) => ({ ...x, area: "" }) });
  for (const g of TAG_GROUPS) {
    const join = matchModeOf(f.match, g.field) === "all" ? "and" : "or";
    for (const [i, v] of f[g.field].entries()) {
      out.push({
        ...(i ? { join } : {}),
        key: `${g.field}:${v}`,
        label: labelOf(v),
        remove: (x) => ({ ...x, [g.field]: x[g.field].filter((y) => y !== v) }),
      });
    }
  }
  if (f.maxBudget != null) {
    out.push({
      key: "maxBudget",
      label: `Under ₹${f.maxBudget.toLocaleString("en-IN")}`,
      remove: (x) => ({ ...x, maxBudget: null }),
    });
  }
  if (f.minRating != null) {
    out.push({ key: "minRating", label: `${f.minRating.toFixed(1)}+`, remove: (x) => ({ ...x, minRating: null }) });
  }
  if (f.openNow) out.push({ key: "openNow", label: "Open now", remove: (x) => ({ ...x, openNow: false }) });
  return out;
}

// What survives a switch to the New deck: only picks Swiggy can search for.
// Kept picks that New can't act on read as filters that do nothing — "Cozy"
// shown as applied over a deck it never touched. Your-places-only facts
// (lifecycle, Google hours) go too; switching back to Saved starts them fresh.
export function pruneFor(f: Filters, source: DeckSource): Filters {
  if (source !== "new") return f;
  const out: Filters = { ...f, lifecycle: "any", openNow: false };
  for (const g of TAG_GROUPS) out[g.field] = f[g.field].filter((v) => searchableOnSwiggy(g.field, v));
  return out;
}

// How many picks have a Swiggy term behind them — against the planner's cap
// (lib/swiggyTerms.ts MAX_TERMS), so the editor can say when some won't be
// searched instead of dropping them silently.
export function searchablePicks(f: Filters): number {
  return TAG_GROUPS.reduce((n, g) => n + f[g.field].filter((v) => searchableOnSwiggy(g.field, v)).length, 0);
}

const FIELD_OF: Record<TagNamespace, TagField> = {
  type: "types",
  cuisine: "cuisines",
  staple: "staples",
  occasion: "occasions",
  vibe: "vibes",
  practical: "practical",
};

// Every tag these places carry, once each.
export function tagsOn(places: Place[]): { field: TagField; value: string }[] {
  const seen = new Map<string, { field: TagField; value: string }>();
  for (const p of places) {
    for (const t of p.tags) seen.set(`${t.namespace}:${t.value}`, { field: FIELD_OF[t.namespace], value: t.value });
  }
  return [...seen.values()];
}

// "Italian or Japanese · Rooftop", for the line that says what is filtering.
export function describe(applied: Applied[]): string {
  return applied.map((a, i) => (i ? (a.join ? ` ${a.join} ` : " · ") : "") + a.label).join("");
}

export function setMatch(f: Filters, field: TagField, mode: MatchMode): Filters {
  return { ...f, match: { ...f.match, [field]: mode } };
}

export function toggleTag(f: Filters, field: TagField, value: string): Filters {
  const has = f[field].includes(value);
  return { ...f, [field]: has ? f[field].filter((v) => v !== value) : [...f[field], value] };
}

// ---------------------------------------------------------------------------
// Ask — free text, on the Saved deck only.
//
// It came off the deck (2026-10-08) because Swiggy takes one term and most of
// a sentence reached nothing. Your own places are different: rankPlaces reads
// the whole DecideQuery, so a sentence can do everything a chip can and more —
// keywords, "not a bar", "great food". So the ask is back where it can keep
// its promise. What it understood lands as chips you can see and undo; the
// rest (keywords, exclusions, rating boosts, the area's centre) rides along
// as one "your words" chip, so nothing narrows the deck invisibly.
// ---------------------------------------------------------------------------

export type AskExtras = {
  said: string;
  // The area the centre belongs to — it only counts while that area stands.
  area?: string;
  areaCenter?: { lat: number; lng: number };
} & Pick<
  DecideQuery,
  | "keywords"
  | "boostRatings"
  | "excludeTypes"
  | "excludeCuisines"
  | "excludeStaples"
  | "excludeOccasions"
  | "excludeVibes"
  | "excludePractical"
>;

// Whether the sentence joins two values of THIS group with "or": in "Italian or
// Japanese, pure veg with parking" only the cuisines are a choice.
function saysEither(said: string, field: TagField): boolean {
  return said
    .replace(/,\s*(?=or\b)/gi, " ")
    .split(/[,;]|\b(?:and|with|but)\b/i)
    .some((part) => /\b(or|either)\b/i.test(part) && (parseFallback(part)[field]?.length ?? 0) > 1);
}

// What an ask understood, as picks. A group the ask named is replaced by what
// it named ("italian" after "north indian" means italian); a group it didn't
// name keeps your picks.
export function fromAsk(f: Filters, q: DecideQuery, said: string): { filters: Filters; extras: AskExtras } {
  const filters: Filters = { ...f };
  const match = { ...f.match };
  for (const g of TAG_GROUPS) {
    const v = q[g.field];
    if (!v?.length) continue;
    filters[g.field] = [...new Set(v)];
    delete match[g.field];
    // "Pure veg or live music" means either one will do.
    if (v.length > 1 && saysEither(said, g.field)) match[g.field] = "any";
  }
  filters.match = match;
  if (q.area) filters.area = q.area;
  if (q.maxBudget != null) filters.maxBudget = q.maxBudget;
  if (q.minRating != null) filters.minRating = q.minRating;
  if (q.lifecycle && q.lifecycle !== "any") filters.lifecycle = q.lifecycle;
  if (q.openNow) filters.openNow = true;
  const extras: AskExtras = { said };
  if (q.area && q.areaCenter) {
    extras.area = q.area;
    extras.areaCenter = q.areaCenter;
  }
  for (const k of [
    "keywords",
    "boostRatings",
    "excludeTypes",
    "excludeCuisines",
    "excludeStaples",
    "excludeOccasions",
    "excludeVibes",
    "excludePractical",
  ] as const) {
    const v = q[k];
    if (v?.length) (extras as Record<string, unknown>)[k] = [...v];
  }
  return { filters, extras };
}

// The query with an ask's extras on top. The area's centre only while the
// area it was geocoded for is still the area — pick another and it goes.
export function withAsk(q: DecideQuery, x: AskExtras | null): DecideQuery {
  if (!x) return q;
  const out: DecideQuery = { ...q };
  if (x.areaCenter && x.area && q.area === x.area) out.areaCenter = x.areaCenter;
  if (x.keywords?.length) out.keywords = x.keywords;
  if (x.boostRatings?.length) out.boostRatings = x.boostRatings;
  if (x.excludeTypes?.length) out.excludeTypes = x.excludeTypes;
  if (x.excludeCuisines?.length) out.excludeCuisines = x.excludeCuisines;
  if (x.excludeStaples?.length) out.excludeStaples = x.excludeStaples;
  if (x.excludeOccasions?.length) out.excludeOccasions = x.excludeOccasions;
  if (x.excludeVibes?.length) out.excludeVibes = x.excludeVibes;
  if (x.excludePractical?.length) out.excludePractical = x.excludePractical;
  return out;
}

// Whether the extras do anything a chip doesn't already show — an ask fully
// expressed as chips needs no "your words" chip of its own.
export function askBites(x: AskExtras | null): boolean {
  if (!x) return false;
  // The area and its centre are already the area chip.
  const { said: _said, area: _area, areaCenter: _centre, ...rest } = x;
  void _said;
  void _area;
  void _centre;
  return Object.values(rest).some((v) => Array.isArray(v) && v.length > 0);
}
