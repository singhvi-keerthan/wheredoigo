type ShareablePlace = { name: string; googlePlaceId: string | null };
type ShareTarget = { share?: Navigator["share"]; clipboard?: Pick<Clipboard, "writeText"> };

export function publicPlaceSelection(
  places: (ShareablePlace & { id: string })[],
  googlePlaceId: string | null,
): string | null {
  return googlePlaceId ? places.find((place) => place.googlePlaceId === googlePlaceId)?.id ?? null : null;
}

export async function sharePlace(
  place: ShareablePlace,
  target: ShareTarget,
  publicOrigin?: string,
): Promise<"shared" | "copied" | "cancelled" | "failed"> {
  if (!place.googlePlaceId) return "failed";
  const params = new URLSearchParams({ api: "1", query: place.name, query_place_id: place.googlePlaceId });
  const maps = `https://www.google.com/maps/search/?${params}`;
  const publicUrl = publicOrigin ? new URL(`/?${new URLSearchParams({ place: place.googlePlaceId })}`, publicOrigin).href : null;
  const url = publicUrl ?? maps;
  if (target.share) {
    try {
      await target.share({ title: place.name, text: publicUrl ? `${place.name}\n${maps}` : place.name, url });
      return "shared";
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") return "cancelled";
    }
  }
  try {
    if (!target.clipboard) return "failed";
    await target.clipboard.writeText(url);
    return "copied";
  } catch {
    return "failed";
  }
}
