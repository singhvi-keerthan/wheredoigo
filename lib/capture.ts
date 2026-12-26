// Capture helpers. Full Google search/enrichment activates when a Places API
// key is added; until then capture = search existing + manual add + coords from
// a pasted Maps link/text (parsed locally, no API needed).

export function isUrl(text: string): boolean {
  return /^https?:\/\//i.test(text.trim());
}

export function decodeMapValue(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

const POINT = /^(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)$/;

export function mapLinkPlaceId(url: URL): string | undefined {
  return url.searchParams.get("query_place_id")?.trim() || undefined;
}

// Parse bare coordinates or individual parts of a Maps URL.
export function parseMapPosition(raw: string | URL) {
  let url: URL | undefined;
  try { url = typeof raw === "string" ? new URL(raw) : raw; } catch { /* bare text */ }
  const path = url?.pathname.split("/") ?? [];
  const place = decodeMapValue(path.find((part) => part.startsWith("data=")) ?? "");
  const camera = decodeMapValue(path.find((part) => part.startsWith("@")) ?? "");
  const params = [...(url?.searchParams ?? [])];
  const points = (keys: string[], approximate: boolean) => params
    .filter(([key]) => keys.includes(key)).map(([, value]) => ({ match: value.trim().match(POINT), approximate }));
  const candidates = [
    { match: place.match(/!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)(?:!|$)/), approximate: false },
    ...points(["q", "query"], false),
    { match: !url && typeof raw === "string" ? decodeMapValue(raw).trim().match(POINT) : null, approximate: false },
    { match: camera.match(/^@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)(?:,|$)/), approximate: true },
    ...points(["ll", "center"], true),
  ];
  for (const { match, approximate } of candidates) {
    if (!match) continue;
    const lat = Number(match[1]);
    const lng = Number(match[2]);
    if (Math.abs(lat) <= 90 && Math.abs(lng) <= 180) return { lat, lng, approximate };
  }
  return null;
}

export function parseLocation(text: string): { lat: number; lng: number } | null {
  const position = parseMapPosition(text);
  return position ? { lat: position.lat, lng: position.lng } : null;
}
