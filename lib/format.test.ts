import { describe, expect, it } from "vitest";
import { carouselIndex, localCalendarDate, relativeDate, weekHours } from "./format";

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

describe("opening hours", () => {
  const week = (h: (day: string) => string) =>
    ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"].map((d) => `${d}: ${h(d)}`);
  it("says one line when every day is the same", () => {
    expect(weekHours(week(() => "7:30 AM – 8:30 PM"), 3).daily).toBe("7:30 AM – 8:30 PM, every day");
    expect(weekHours(week(() => "Open 24 hours"), 3).daily).toBe("Open 24 hours");
  });
  it("leads with today and joins neighbouring days otherwise", () => {
    const r = weekHours(week((d) => d === "Monday" ? "Closed" : d.startsWith("S") ? "9 AM – 11 PM" : "12 – 11 PM"), 0);
    expect(r).toEqual({ daily: null, today: "Today 9 AM – 11 PM", week: [
      { days: "Mon", hours: "Closed" }, { days: "Tue to Fri", hours: "12 – 11 PM" }, { days: "Sat to Sun", hours: "9 AM – 11 PM" },
    ] });
  });
});
