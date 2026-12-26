import { isMapsUrl } from "./mapsLink";
import type { Place } from "./types";

export type MapsImportPlace = Pick<Place, "googlePlaceId" | "name" | "address" | "lat" | "lng" | "notes">;
export type MapsImportRow = Pick<MapsImportPlace, "name" | "notes" | "googlePlaceId"> & {
  link: string;
  position: Pick<MapsImportPlace, "lat" | "lng" | "address"> | null;
};

// Both notes, once each. Compared by whole lines: "order dosa" is not already
// said by "don't order dosa".
export const joinNotes = (a: string, b: string) =>
  !b || `\n${a}\n`.includes(`\n${b}\n`) ? a : [a, b].filter(Boolean).join("\n");

const placeId = (link: string) => {
  try {
    const url = new URL(link);
    if (!isMapsUrl(url)) return null;
    const id = url.searchParams.get("query_place_id") ?? /^place_id:(.+)$/.exec(url.searchParams.get("q") ?? "")?.[1];
    return id && /^[\w-]{1,512}$/.test(id) ? id : null;
  } catch {
    return null;
  }
};

function csvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch !== '"') field += ch;
      else if (text[i + 1] === '"') { field += '"'; i++; }
      else quoted = false;
    } else if (ch === '"' && !field) quoted = true;
    else if (ch === ",") { row.push(field); field = ""; }
    else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      rows.push([...row, field]);
      row = [];
      field = "";
    } else field += ch;
  }
  if (quoted) throw new Error("A CSV entry has an unclosed quote.");
  if (field || row.length) rows.push([...row, field]);
  return rows;
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" ? value as Record<string, unknown> : {};
const label = (value: unknown) => typeof value === "string" ? value.trim() : "";

export function parseMapsImport(text: string): MapsImportRow[] {
  const input = text.replace(/^\uFEFF/, "");
  if (input.trimStart().startsWith("{")) {
    const json = record(JSON.parse(input));
    if (json.type !== "FeatureCollection" || !Array.isArray(json.features)) throw new Error("Expected Saved Places.json.");
    return json.features.flatMap((value: unknown) => {
      const feature = record(value);
      const geometry = record(feature.geometry);
      if (geometry.type !== "Point" || !Array.isArray(geometry.coordinates)) return [];
      const [lng, lat] = geometry.coordinates;
      if (typeof lat !== "number" || typeof lng !== "number" ||
        !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return [];
      const props = record(feature.properties);
      const location = record(props.Location);
      const name = label(location["Business Name"]) || label(location.Name) || label(props.Title) || label(props.name);
      if (!name) return [];
      return [{
        name, notes: label(props.Note), googlePlaceId: placeId(label(props["Google Maps URL"])), link: label(props["Google Maps URL"]),
        position: { lat, lng, address: label(location.Address) || label(props.Address) },
      }];
    });
  }

  const [header = [], ...rows] = csvRows(input);
  const columns = header.map((column) => column.trim().toLowerCase());
  const title = columns.indexOf("title");
  const note = columns.indexOf("note");
  const url = columns.indexOf("url");
  if (title < 0 || note < 0 || url < 0) throw new Error("Expected a Google Maps list CSV.");
  return rows.flatMap((row) => {
    const name = label(row[title]);
    return name ? [{ name, notes: label(row[note]), googlePlaceId: placeId(label(row[url])), link: label(row[url]), position: null }] : [];
  });
}
