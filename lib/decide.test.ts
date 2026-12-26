import { describe, it, expect } from "vitest";
import { rankPlaces, areaMatches, narrowToAsk } from "./decide";
import type { Place } from "./types";
import { toPublic } from "./public";

let n = 0;
function mk(over: Partial<Place>): Place {
  n++;
  return {
    id: `p${n}`,
    googlePlaceId: null,
    name: `Place ${n}`,
    address: "",
    lat: 12.9716,
    lng: 77.6411,
    status: "watchlist",
    favorite: false,
    neverAgain: false,
    myRating: null,
    googleRating: null,
    myBudgetPerPerson: null,
    googlePriceLevel: null,
    notes: "",
    tags: [],
    photos: [],
    visits: [],
    source: "search",
    enrichedAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

const ids = (r: ReturnType<typeof rankPlaces>) => r.map((x) => x.place.id);

describe("rankPlaces", () => {
  it("never surfaces a never_again place", () => {
    const out = rankPlaces([mk({ neverAgain: true })], {}, 1);
    expect(out).toHaveLength(0);
  });

  it("hard-drops excluded tag values", () => {
    const bar = mk({ tags: [{ namespace: "type", value: "bar" }] });
    const cafe = mk({ tags: [{ namespace: "type", value: "café" }] });
    const out = rankPlaces([bar, cafe], { excludeTypes: ["bar"] }, 1);
    expect(ids(out)).toEqual([cafe.id]);
  });

  it("uses own spend and leaves unknown spend unfiltered", () => {
    const unknown = mk({ googlePriceLevel: 4 });
    const pricey = mk({ myBudgetPerPerson: 1600, googlePriceLevel: 2 });
    const out = rankPlaces([unknown, pricey], { maxBudget: 1500 }, 1);
    expect(ids(out)).toEqual([unknown.id]);
  });

  it("prefers your logged spend over the price-level estimate", () => {
    // Level says ₹2500 but you actually spend ₹900 → passes a ₹1500 cap.
    const p = mk({ status: "visited", googlePriceLevel: 4, myBudgetPerPerson: 900 });
    const out = rankPlaces([p], { maxBudget: 1500 }, 1);
    expect(out).toHaveLength(1);
  });

  it("drops places beyond ~4km of the asked area and keeps close ones", () => {
    const inArea = mk({ lat: 12.9716, lng: 77.6411 });
    const outArea = mk({ lat: 13.1, lng: 77.75 }); // ~18km away
    const query = { area: "indiranagar", areaCenter: { lat: 12.9719, lng: 77.6412 } };
    const out = rankPlaces([inArea, outArea], query, 1);
    expect(ids(out)).toEqual([inArea.id]);
  });

  it("gates the area by NAME when no centroid was geocoded", () => {
    const here = mk({ area: "Jayanagar 4th Block" }); // nests inside the ask
    const there = mk({ area: "Whitefield" });
    const unknown = mk({}); // no area on it at all → not known to be in one
    const out = rankPlaces([here, there, unknown], { area: "Jayanagar" }, 1);
    expect(ids(out)).toEqual([here.id]);
  });

  it("lets a geocoded centroid override the name gate", () => {
    // The place's own locality string says something else entirely; the
    // centroid is the stronger signal and is what should decide.
    const p = mk({ area: "Domlur", lat: 12.9716, lng: 77.6411 });
    const out = rankPlaces([p], { area: "indiranagar", areaCenter: { lat: 12.9719, lng: 77.6412 } }, 1);
    expect(ids(out)).toEqual([p.id]);
  });

  it("applies the rating floor off your rating once visited", () => {
    // Google says 3.2, you went and scored it 4.6 → clears a 4.0+ ask.
    const yours = mk({ status: "visited", googleRating: 3.2, myRating: 4.6 });
    const theirs = mk({ googleRating: 5 });
    const out = rankPlaces([yours, theirs], { minRating: 4 }, 1);
    expect(ids(out)).toEqual([yours.id]);
  });

  it("drops unrated places under a rating floor", () => {
    // Not known to clear the bar is not the same as clearing it.
    const out = rankPlaces([mk({ googleRating: null })], { minRating: 4 }, 1);
    expect(out).toHaveLength(0);
  });

  it("gates lifecycle (watchlist only)", () => {
    const seen = mk({ status: "visited" });
    const fresh = mk({ status: "watchlist" });
    const out = rankPlaces([seen, fresh], { lifecycle: "watchlist" }, 1);
    expect(ids(out)).toEqual([fresh.id]);
  });

  it("ranks a note keyword match above an otherwise identical place", () => {
    const noted = mk({ notes: "saw on insta, the pizza looked unreal" });
    const plain = mk({});
    // keyword +15 beats the ±8 variety noise at any seed
    for (const seed of [1, 2, 3, 99]) {
      const out = rankPlaces([plain, noted], { keywords: ["pizza"] }, seed);
      expect(out[0].place.id).toBe(noted.id);
    }
  });

  it("uses the same Ask signals for place and visit notes", () => {
    const visit = { id: "v1", visitedOn: "2026-01-01", notes: "", whoWith: "", rating: null, createdAt: "2026-01-01" };
    const words = "Lovely rooftop and paella. The barbecue was great.";
    const plain = mk({ visits: [visit] });
    const fromPlace = { ...plain, notes: words };
    const fromVisit = { ...plain, visits: [{ ...visit, notes: words }, visit] };
    const query = { vibes: ["rooftop"], keywords: ["paella", "bar"] };
    const rank = (p: Place) => rankPlaces([p], query, 1)[0];
    expect(rank(fromVisit).score).toBe(rank(fromPlace).score);
    expect(rank(fromVisit).reasons).toEqual(rank(fromPlace).reasons);
    expect(rank(fromVisit).score).toBeGreaterThan(rank(plain).score);
    expect(rank({ ...fromVisit, notes: words }).score).toBe(rank(fromVisit).score);
    expect(narrowToAsk([plain, fromVisit], query, 1).places).toEqual([fromVisit]);
    expect(toPublic(fromVisit).visits).toEqual([]);
  });

  it("orders the same at every seed when the variety term is zero", () => {
    // Three places a fraction of a star apart — inside the default ±8 noise,
    // so the seed decides between them on the map. The swipe deck asks for
    // none of that and gets rating order, every time.
    const a = mk({ myRating: 4.5 });
    const b = mk({ myRating: 4.3 });
    const c = mk({ myRating: 4.4 });
    const at = (seed: number) => ids(rankPlaces([a, b, c], {}, seed, { varietyWeight: 0 }));
    expect(at(1)).toEqual([a.id, c.id, b.id]);
    for (const seed of [2, 3, 99]) expect(at(seed)).toEqual(at(1));
  });

  it("does not read the Google review count", () => {
    // Captured on the record for a later confidence rule; ranking is blind to
    // it until that rule exists, so eight reviews and eight thousand tie.
    const few = mk({ googleRating: 4.4, googleReviewCount: 8 });
    const many = mk({ googleRating: 4.4, googleReviewCount: 8000 });
    const out = rankPlaces([few, many], {}, 1, { varietyWeight: 0 });
    expect(out[0].score).toBe(out[1].score);
  });
});

// Localities arrive spelled three different ways — Google's "Indira Nagar",
// Swiggy's "Indiranagar", and whatever you actually type — so the match has to
// survive spacing and a wrong letter without merging genuinely different places.
describe("areaMatches", () => {
  it.each([
    ["Indira Nagar", "Indiranagar", "spacing only"],
    ["Indira Nagar", "Indra Nagar", "spacing and a dropped letter"],
    ["Indiranagar", "Indranagar", "dropped letter"],
    ["Jayanagar", "Jaya Nagar", "spacing"],
    ["Jayanagar", "Jaynagar", "dropped letter"],
    ["Jayanagar 4th Block", "Jayanagar", "nesting"],
    ["Indiranagar 1st Stage", "Indranagar", "nesting plus a misspelling"],
    ["Koramangala", "Coramangala", "wrong first letter"],
    ["Malleshwaram", "Malleswaram", "dropped letter mid-word"],
    ["Whitefield", "Whitfield", "dropped letter"],
    ["Bellandur", "Bellandhur", "extra letter"],
    ["Rajajinagar", "Rajaji Nagar", "spacing"],
    ["Basavanagudi", "Basavangudi", "dropped letter"],
    ["Marathahalli", "Marathalli", "dropped syllable"],
    ["HSR Layout", "H.S.R. Layout", "punctuation"],
    ["hsr layout", "HSR LAYOUT", "case"],
  ])("matches %s / %s (%s)", (a, b) => {
    expect(areaMatches(a, b)).toBe(true);
    expect(areaMatches(b, a)).toBe(true); // symmetric, whichever side asks
  });

  // The failure that matters more than a miss: quietly folding two real
  // neighbourhoods into one. The pairs below are all genuinely distinct.
  it.each([
    ["HSR", "HAL"],
    ["HSR Layout", "HBR Layout"],
    ["RT Nagar", "RR Nagar"],
    ["JP Nagar", "Jayanagar"],
    ["Banashankari", "Banaswadi"],
    ["Koramangala", "Jayanagar"],
    ["Frazer Town", "Cooke Town"],
    ["Hebbal", "Domlur"],
    ["Indiranagar", "Ulsoor"],
  ])("keeps %s and %s apart", (a, b) => {
    expect(areaMatches(a, b)).toBe(false);
    expect(areaMatches(b, a)).toBe(false);
  });

  it("needs both sides", () => {
    expect(areaMatches(undefined, "Indiranagar")).toBe(false);
    expect(areaMatches("", "Indiranagar")).toBe(false);
    expect(areaMatches("Indiranagar", "")).toBe(false);
    expect(areaMatches("Indiranagar", "   ")).toBe(false);
    expect(areaMatches("!!!", "Indiranagar")).toBe(false); // normalises to empty
  });
});

describe("open now", () => {
  it("ignores legacy weekly hours when current hours have not been checked", () => {
    const always = [{ open: { day: 0, hour: 0, minute: 0 } }];
    const open = mk({ id: "open", openingPeriods: always });
    const unknown = mk({ id: "unknown", openingPeriods: undefined });
    expect(ids(rankPlaces([open, unknown], { openNow: true }, 1))).toEqual([]);
  });
});
