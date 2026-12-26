import { expect, it } from "vitest";
import { mergePhotoHandles, preserveStoredPhotoHandles } from "./photoMerge";
import { withoutGoogleContent } from "./placeContent";
import type { Photo } from "./types";

const photo = (publicOnMap?: boolean, publicOnMapAt?: string): Photo => ({
  id: "v", dataUrl: "", blobUrl: "https://x.test/v", source: "mine", scope: "visit", visitId: "1",
  createdAt: "2026-12-01T00:00:00Z", publicOnMap, publicOnMapAt,
});
const shown = photo(true, "2026-12-01T10:00:00.000Z");
const hidden = photo(false, "2026-12-02T10:00:00.000Z");

it("keeps a hidden visit photo hidden when an out-of-date device edits the place", () => {
  const saved = (incoming: Photo) => (preserveStoredPhotoHandles({ photos: [incoming] }, { photos: [hidden] }) as { photos: Photo[] }).photos[0];
  expect(saved(shown).publicOnMap).toBe(false);
  expect(saved(photo()).publicOnMap).toBe(false);
  expect(mergePhotoHandles([shown], [hidden])[0].publicOnMap).toBe(false);
  expect(mergePhotoHandles([hidden], [shown])[0]).toBe(hidden);
});

it("lets a newer choice publish it again", () => {
  const again = photo(true, "2026-12-03T10:00:00.000Z");
  expect(preserveStoredPhotoHandles({ photos: [again] }, { photos: [hidden] })).toEqual({ photos: [again] });
});

it("moves an old Swiggy rating to its own field only when Google never replaced it", () => {
  const old = { source: "swiggy", googleRating: 4.3, enrichedAt: null };
  expect(withoutGoogleContent(old)).toEqual({ source: "swiggy", swiggyRating: 4.3 });
  expect(withoutGoogleContent({ ...old, enrichedAt: "2026-12-01" })).toEqual({ source: "swiggy" });
  expect(withoutGoogleContent({ ...old, source: "search" })).toEqual({ source: "search" });
});
