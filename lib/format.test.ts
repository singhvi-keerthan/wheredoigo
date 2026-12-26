import { describe, expect, it } from "vitest";
import { carouselIndex, localCalendarDate, relativeDate } from "./format";

describe("phone dates and photo navigation", () => {
  it("uses the calendar day on each side of local midnight", () => {
    expect(localCalendarDate(new Date(2026, 11, 13, 23, 59))).toBe("2026-12-13");
    expect(localCalendarDate(new Date(2026, 11, 14, 0, 1))).toBe("2026-12-14");
  });
  it("displays a saved visit on the selected calendar day after reload", () => {
    expect(relativeDate("2026-12-14")).toMatch(/^14 Dec 2026$/);
  });
  it("holds both gallery edges during elastic scrolling and initial layout", () => {
    expect(carouselIndex(-0.6 * 393, 393, 2)).toBe(0);
    expect(carouselIndex(1.7 * 393, 393, 2)).toBe(1);
    expect(carouselIndex(0, 0, 0)).toBe(0);
  });
});
