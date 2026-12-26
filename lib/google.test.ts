import { describe, it, expect } from "vitest";
import { mapGooglePlace, FIELD_MASK_DETAIL, FIELD_MASK_SEARCH } from "./google";

describe("Google lookup fields", () => {
  it("asks for review count after selection and keeps paid details out of lookups", () => {
    expect(FIELD_MASK_DETAIL.split(",")).toContain("userRatingCount");
    expect(FIELD_MASK_SEARCH.split(",")).not.toContain("places.userRatingCount");
    expect(FIELD_MASK_SEARCH).not.toMatch(/rating|price|openingHours|photos/i);
  });

  it("maps userRatingCount, and a missing one to null rather than zero", () => {
    const base = { id: "x", displayName: { text: "Toit" }, rating: 4.5, location: { latitude: 12.9, longitude: 77.6 } };
    expect(mapGooglePlace({ ...base, userRatingCount: 12345 })?.googleReviewCount).toBe(12345);
    expect(mapGooglePlace(base)?.googleReviewCount).toBeNull();
    expect(mapGooglePlace({ ...base, userRatingCount: "12345" })?.googleReviewCount).toBeNull();
    expect(mapGooglePlace(base)?.googleRating).toBe(4.5);
  });
});

it("keeps the author's link with the display photo", () => {
  const base = { id: "x", displayName: { text: "Cafe" }, location: { latitude: 12.9, longitude: 77.6 } };
  const name = "places/x/photos/first";
  const uri = "https://maps.google.com/example-author";
  expect(mapGooglePlace({ ...base, photos: [{ name }] })?.photoName).toBeNull();
  expect(mapGooglePlace({
    ...base, photos: [{ name, authorAttributions: [{ displayName: "Photographer", uri }] }],
  })).toMatchObject({ photoName: name, photoAuthors: [{ name: "Photographer", url: uri }] });
});
