import { expect, it, vi } from "vitest";

const place = { name: "Cafe & Co", googlePlaceId: "ChIJabc", notes: "private note", id: "local-id" };

it("shares only a place name and a place-ID Google Maps link from a private map", async () => {
  const { sharePlace } = await import("./placeSharing");
  const share = vi.fn(async () => {});
  await sharePlace(place, { share });
  const data = share.mock.calls[0] as unknown as [ShareData];
  expect(data[0]).toEqual({ title: place.name, text: place.name, url: expect.any(String) });
  const url = new URL(data[0].url!);
  expect(url.origin).toBe("https://www.google.com");
  expect(url.searchParams.get("query_place_id")).toBe(place.googlePlaceId);
  expect(url.searchParams.get("query")).toBe(place.name);
});

it("copies a public map link that opens the same Google place", async () => {
  const { sharePlace, publicPlaceSelection } = await import("./placeSharing");
  const writeText = vi.fn<Clipboard["writeText"]>().mockResolvedValue(undefined);
  expect(await sharePlace(place, { clipboard: { writeText } }, "https://fixture.invalid")).toBe("copied");
  const url = new URL(writeText.mock.calls[0][0]);
  expect(url.origin).toBe("https://fixture.invalid");
  expect(url.pathname).toBe("/");
  expect(url.href).not.toContain(place.id);
  expect(publicPlaceSelection([place], url.searchParams.get("place"))).toBe(place.id);
  expect(publicPlaceSelection([place], "missing")).toBeNull();
});

it("includes the Maps link and public deep link in the phone share sheet", async () => {
  const { sharePlace } = await import("./placeSharing");
  const share = vi.fn<Navigator["share"]>().mockResolvedValue(undefined);
  expect(await sharePlace(place, { share }, "https://fixture.invalid")).toBe("shared");
  expect(share).toHaveBeenCalledWith({
    title: place.name,
    text: expect.stringContaining("query_place_id=ChIJabc"),
    url: "https://fixture.invalid/?place=ChIJabc",
  });
});
