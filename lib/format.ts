import type { Photo, Place } from "./types";
import { displayState, DISPLAY_STATE_META } from "./types";

export function localCalendarDate(date = new Date()): string {
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-");
}

export function carouselIndex(left: number, width: number, count: number): number {
  return width > 0 ? Math.max(0, Math.min(count - 1, Math.round(left / width))) : 0;
}

// ₹ signs for a live Google price level (0–4).
export function priceSigns(level: number | null): string {
  if (level == null) return "—";
  return "₹".repeat(Math.max(1, Math.min(4, level)));
}

export function budgetLabel(perPerson: number | null): string | null {
  if (perPerson == null) return null;
  return `₹${perPerson.toLocaleString("en-IN")}/person`;
}

export function leadRating(p: Place): { value: number | null; mine: boolean } {
  return { value: p.myRating, mine: p.myRating != null };
}

export function leadPrice(p: Place): { label: string; mine: boolean } {
  const label = budgetLabel(p.myBudgetPerPerson);
  return { label: label ?? "—", mine: label != null };
}

export function stateMeta(p: Place) {
  return DISPLAY_STATE_META[displayState(p)];
}

export function directionsUrl(p: Place): string {
  if (p.googlePlaceId) {
    // dir (not search) so the button actually starts navigation to the place.
    return `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(
      p.name
    )}&destination_place_id=${p.googlePlaceId}`;
  }
  return `https://www.google.com/maps/dir/?api=1&destination=${p.lat},${p.lng}`;
}

export function photosSorted(p: Place): Photo[] {
  return p.photos.filter((ph) => ph.source === "mine" && ph.dataUrl);
}

export function coverPhoto(p: Place): Photo | null {
  return photosSorted(p)[0] ?? null;
}

export function relativeDate(iso: string): string {
  const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(iso) ? iso + "T12:00:00" : iso);
  return d.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });
}

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

// Google gives a week of hours as seven lines, "Monday: 7:30 AM – 8:30 PM".
// Neighbouring days with the same hours become one row.
export function weekHours(lines: string[], weekday: number) {
  const week: { from: string; to: string; hours: string }[] = [];
  let today: string | null = null;
  for (const line of lines) {
    const cut = line.indexOf(": ");
    const day = line.slice(0, Math.max(cut, 0)), hours = line.slice(cut + 2);
    if (day === DAYS[weekday]) today = `Today ${hours}`;
    const last = week.at(-1);
    if (last && last.hours === hours) last.to = day;
    else week.push({ from: day, to: day, hours });
  }
  const only = week.length === 1 && lines.length === 7 ? week[0].hours : null;
  return {
    daily: only && (only === "Open 24 hours" ? only : `${only}, every day`),
    today,
    week: week.map(({ from, to, hours }) => ({
      days: from === to ? from.slice(0, 3) : `${from.slice(0, 3)} to ${to.slice(0, 3)}`, hours,
    })),
  };
}
