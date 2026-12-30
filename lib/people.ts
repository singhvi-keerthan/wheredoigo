import type { Place } from "./types";

// "Pawan, cousins and Riya" is three answers to "Who was with you?".
export function splitPeople(text: string): string[] {
  return text.split(/\s*(?:[,&+]|\band\b)\s*/i).map((s) => s.trim()).filter(Boolean);
}

const key = (name: string) => name.toLowerCase().replace(/\s+/g, " ");

// Everyone typed on past visits, the most frequent first and the most recent
// first among equals, spelled the way they were last typed.
export function pastCompany(places: Place[], limit = 10): string[] {
  const seen = new Map<string, { name: string; n: number; last: string }>();
  for (const p of places) {
    for (const v of p.visits ?? []) {
      for (const name of splitPeople(v.whoWith ?? "")) {
        const had = seen.get(key(name));
        const newer = !had || v.visitedOn >= had.last;
        seen.set(key(name), {
          name: newer ? name : had.name,
          n: (had?.n ?? 0) + 1,
          last: newer ? v.visitedOn : had.last,
        });
      }
    }
  }
  return [...seen.values()]
    .sort((a, b) => b.n - a.n || b.last.localeCompare(a.last))
    .slice(0, limit)
    .map((x) => x.name);
}

export function hasPerson(text: string, name: string): boolean {
  return splitPeople(text).some((x) => key(x) === key(name));
}

export function togglePerson(text: string, name: string): string {
  const now = splitPeople(text);
  return (hasPerson(text, name) ? now.filter((x) => key(x) !== key(name)) : [...now, name]).join(", ");
}
