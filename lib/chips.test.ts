import { describe, expect, it } from "vitest";
import { buildDeck } from "./deck";
import { matchModeOf, narrowToAsk, type DecideQuery } from "./decide";
import { parseFallback } from "./decide-fallback";
import { facetVerdict } from "./facets";
import { EMPTY_FILTERS, appliedOf, buildQuery, describe as line, fromAsk, knownTag, setMatch, suggest, tagsOn, toggleTag } from "./filterVocab";
import { tagsFromGoogleTypes } from "./googleTags";
import { hasPerson, pastCompany, togglePerson } from "./people";
import type { SwiggyRestaurant } from "./swiggy";
import { termGroups } from "./swiggyTerms";
import { fittingChips, removedAfter, type Place, type Tag, type TagNamespace } from "./types";

const tag = (s: string): Tag => {
  const [namespace, value] = s.split(":");
  return { namespace: namespace as TagNamespace, value };
};
const mk = (id: string, tags: string[], over: Partial<Place> = {}): Place =>
  ({
    id, name: id, address: "", lat: 12.97, lng: 77.6, status: "watchlist", favorite: false, neverAgain: false,
    myRating: null, myBudgetPerPerson: null, notes: "", googlePlaceId: null, tags: tags.map(tag), photos: [], visits: [],
    source: "manual", createdAt: "", ...over,
  }) as Place;
const names = (places: Place[], q: DecideQuery) => narrowToAsk(places, q).places.map((p) => p.id).sort();
const deck = (places: Place[], query: DecideQuery) => buildDeck({ source: "saved", places, query, swiggy: [], seed: 1, seen: new Set() });

const both = mk("both", ["type:restaurant", "practical:pure-veg", "practical:parking"]);
const veg = mk("veg", ["type:restaurant", "practical:pure-veg"]);
const park = mk("park", ["type:restaurant", "practical:parking"]);
const italian = mk("italian", ["type:restaurant", "cuisine:italian"]);
const japanese = mk("japanese", ["type:restaurant", "cuisine:japanese"]);
const all = [both, veg, park, italian, japanese];

describe("either or both", () => {
  it("asks for both facts about a place, and either cuisine, until told otherwise", () => {
    expect(matchModeOf(undefined, "practical")).toBe("all");
    expect(matchModeOf(undefined, "cuisines")).toBe("any");
    expect(names(all, { practical: ["pure-veg", "parking"] })).toEqual(["both"]);
    expect(names(all, { cuisines: ["italian", "japanese"] })).toEqual(["italian", "japanese"]);
  });

  it("does what the switch says", () => {
    expect(names(all, { practical: ["pure-veg", "parking"], match: { practical: "any" } })).toEqual(["both", "park", "veg"]);
    const fused = mk("fused", ["type:restaurant", "cuisine:italian", "cuisine:japanese"]);
    expect(names([...all, fused], { cuisines: ["italian", "japanese"], match: { cuisines: "all" } })).toEqual(["fused"]);
  });

  it("decides the saved deck too, not just its order", () => {
    expect(deck(all, { practical: ["pure-veg", "parking"] }).map((c) => c.key)).toEqual(["saved:both"]);
  });

  it("says so when nothing is confirmed", () => {
    const [card] = deck([mk("plain", ["type:restaurant"])], { practical: ["parking"] });
    expect(card.reasons[0]).toBe("Not sure it has everything you picked");
  });

  it("travels from the chips to the query, and reads back", () => {
    let f = toggleTag(toggleTag(EMPTY_FILTERS, "practical", "pure-veg"), "practical", "live-music");
    expect(line(appliedOf(f))).toBe("Pure veg and Live music");
    f = setMatch(f, "practical", "any");
    expect(line(appliedOf(f))).toBe("Pure veg or Live music");
    expect(buildQuery(f).match).toEqual({ practical: "any" });
  });

  it("hears 'or' in a sentence", () => {
    const q = { practical: ["pure-veg", "live-music"] };
    expect(fromAsk(EMPTY_FILTERS, q, "pure veg or live music").filters.match).toEqual({ practical: "any" });
    expect(fromAsk(EMPTY_FILTERS, q, "pure veg with live music").filters.match).toEqual({});
  });

  it("holds Swiggy's cards to the same rule and names what it can't confirm", () => {
    const q: DecideQuery = { cuisines: ["italian", "japanese"], practical: ["pure-veg", "parking"] };
    expect(termGroups(q, ["Italian", "Japanese", "Pure Veg"])).toEqual([["Italian", "Japanese"], ["Pure Veg"], ["parking"]]);
    const row = { id: "r", name: "Row", area: "Indiranagar", cuisines: ["Italian"], rating: 4.2, matchedTerms: ["Italian", "Pure Veg"] } as unknown as SwiggyRestaurant;
    const [card] = buildDeck({ source: "new", places: [], query: q, swiggy: [row], seed: 1, seen: new Set(), terms: ["Italian", "Japanese", "Pure Veg"] });
    expect(card.reasons[0]).toBe("Parking unconfirmed");
  });
});

it("doesn't take a bar search as proof of craft beer", () => {
  const row = (id: string, over = {}) => ({ id, name: id, area: "Indiranagar", cuisines: ["Continental"], rating: 4.2, matchedTerms: ["Bar"], ...over }) as unknown as SwiggyRestaurant;
  const cards = buildDeck({
    source: "new", places: [], query: { staples: ["craft-beer"] }, seed: 1, seen: new Set(), terms: ["Bar"],
    swiggy: [row("Plain"), row("Hops", { rating: 3.9, highlights: ["Craft Beer"] })],
  });
  expect(cards.map((c) => c.reasons[0])).toEqual(["Craft beer", "Craft beer unconfirmed"]);
});

describe("the new chips", () => {
  it("never reads an old 'vegetarian' or a mixed menu as pure veg", () => {
    const old = mk("old", ["type:restaurant", "practical:vegetarian"]);
    expect(facetVerdict(old, "practical", ["veg-options"])).toBe(true);
    expect(facetVerdict(old, "practical", ["pure-veg"])).not.toBe(true);
    expect(facetVerdict(mk("m", [], { notes: "good vegetarian options" }), "practical", ["pure-veg"])).not.toBe(true);
    expect(facetVerdict(veg, "practical", ["veg-options"])).toBe(true);
    expect(tagsFromGoogleTypes(["vegetarian_restaurant"])).toContainEqual({ namespace: "practical", value: "veg-options" });
  });

  it("knows a pub is a bar, and a bar isn't always a pub", () => {
    const pub = mk("pub", ["type:pub"]);
    expect(facetVerdict(pub, "type", ["bar"])).toBe(true);
    expect(facetVerdict(mk("bar", ["type:bar"]), "type", ["pub"])).toBe(false);
    expect(tagsFromGoogleTypes(["pub"])).toContainEqual({ namespace: "type", value: "pub" });
  });

  it("puts the chips that fit first and loses none of them", () => {
    const cafe = fittingChips([tag("type:café")], "staple", ["cronut", "biryani"]);
    expect(cafe.shown.slice(0, 2)).toEqual(["coffee", "sandwich"]);
    expect(cafe.more).toEqual(expect.arrayContaining(["biryani", "cronut"]));
    expect(fittingChips([tag("type:pub")], "staple").shown).toContain("craft-beer");
    expect(fittingChips([tag("type:café"), tag("staple:sushi")], "staple").shown).toContain("sushi");
    expect(fittingChips([], "vibe").more).toEqual([]);
  });

  it("stops offering the old tags, but keeps them where they are", () => {
    expect(fittingChips([], "practical", ["open-late-night"]).shown).not.toContain("open-late-night");
    expect(fittingChips([tag("practical:vegetarian")], "practical").shown).toContain("vegetarian");
  });

  it("recognises a typed tag it already has", () => {
    expect(knownTag("practical", "Pure Veg")).toBe("pure-veg");
    expect(knownTag("staple", "craft beer")).toBe("craft-beer");
    expect(knownTag("cuisine", "burmese")).toBeUndefined();
  });

  it("finds your own tags in the filter, and never calls 'cozy' an area", () => {
    const own = tagsOn([mk("b", ["cuisine:burmese"])]);
    expect(suggest("burm", "saved", [], own)[0]).toMatchObject({ field: "cuisines", value: "burmese" });
    expect(suggest("cozy", "new", [])).toEqual([]);
  });

  it("keeps a tag you took off from coming back", () => {
    const p = mk("x", ["type:restaurant"], { googleTypes: ["bar", "restaurant"] });
    expect(facetVerdict(p, "type", ["bar"])).toBe(true);
    const removedTags = removedAfter(undefined, [tag("type:bar"), tag("type:restaurant")], p.tags);
    expect(facetVerdict({ ...p, removedTags }, "type", ["bar"])).toBe(false);
    expect(removedAfter(removedTags, p.tags, [...p.tags, tag("type:bar")])).toBeUndefined();
  });

  it("reads veg and pure veg apart without the model", () => {
    expect(parseFallback("pure veg place").practical).toEqual(["pure-veg"]);
    expect(parseFallback("something veg for the family").practical).toEqual(["veg-options"]);
  });
});

describe("Codex's cases", () => {
  it("doesn't take Jain food on request, or 'not pure veg', as a pure veg kitchen", () => {
    for (const notes of ["Serves chicken. Jain food available on request.", "Not pure veg", "Not a pure veg restaurant"]) {
      expect(facetVerdict(mk("n", ["type:restaurant"], { notes }), "practical", ["pure-veg"])).not.toBe(true);
    }
    expect(facetVerdict(mk("n", [], { notes: "Pure veg, great thali" }), "practical", ["pure-veg"])).toBe(true);
  });

  it("lets a removal win over the name and over the old Google guess", () => {
    expect(facetVerdict(mk("The Corner Bar", ["type:café"], { removedTags: ["type:bar"] }), "type", ["bar"])).toBe(false);
    const p = mk("g", ["practical:parking"], { googleTypes: ["vegetarian_restaurant"], removedTags: ["practical:vegetarian"] });
    expect(facetVerdict(p, "practical", ["veg-options"])).not.toBe(true);
    expect(facetVerdict({ ...p, notes: "Vegetarian options" }, "practical", ["veg-options"])).not.toBe(true);
  });

  it("applies a typed 'or' only to the group it joins", () => {
    const said = "italian or japanese, pure veg with parking";
    expect(fromAsk(EMPTY_FILTERS, parseFallback(said), said).filters.match).toEqual({ cuisines: "any" });
    const comma = "either pure veg, or live music";
    expect(fromAsk(EMPTY_FILTERS, parseFallback(comma), comma).filters.match).toEqual({ practical: "any" });
  });

  it("keeps two groups that share a Swiggy word apart", () => {
    expect(termGroups({ occasions: ["date"], vibes: ["romantic", "rooftop"] }, ["Romantic", "Rooftop"])).toHaveLength(2);
  });

  it("reads veg options but not pure veg, and non-veg, for what they say", () => {
    const q = parseFallback("veg options but not pure veg");
    expect([q.practical, q.excludePractical]).toEqual([["veg-options"], ["pure-veg"]]);
    expect(parseFallback("non veg biryani").excludePractical).toBeUndefined();
    expect(parseFallback("non-veg or veg options").practical).toEqual(["veg-options"]);
    expect(parseFallback("non-veg or veg options").excludePractical).toBeUndefined();
  });
});

describe("who was with you", () => {
  const visit = (whoWith: string, visitedOn: string) => ({ id: visitedOn, whoWith, visitedOn, notes: "", rating: null, createdAt: "" });
  const places = [
    mk("a", [], { visits: [visit("Asha, cousins", "2026-01-02"), visit("asha & Ben", "2026-03-01")] }),
    mk("b", [], { visits: [visit("cousins and Ben", "2026-04-01"), visit("ASHA", "2026-05-01")] }),
  ];

  it("offers each person once, most often first", () => {
    expect(pastCompany(places)).toEqual(["ASHA", "cousins", "Ben"]);
  });

  it("adds and removes a name without touching the rest", () => {
    expect(togglePerson("", "Ben")).toBe("Ben");
    expect(togglePerson("Dev, ben", "Asha")).toBe("Dev, ben, Asha");
    expect(togglePerson("Dev, ben", "Ben")).toBe("Dev");
    expect(hasPerson("Benny", "Ben")).toBe(false);
  });
});
