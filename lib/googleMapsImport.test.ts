import { expect, it } from "vitest";

it("reads Takeout CSV titles and notes, including quoted commas and newlines", async () => {
  const { parseMapsImport } = await import("./googleMapsImport");
  const csv = '\uFEFFTitle,Note,URL,Tags,Comment\r\n"Cafe, Inc.","Try the ""house"" special\non Sundays",https://maps.google.com/?q=place_id:abc,fish,skip\r\n';
  expect(parseMapsImport(csv)).toEqual([{
    name: "Cafe, Inc.", notes: 'Try the "house" special\non Sundays', googlePlaceId: "abc", link: "https://maps.google.com/?q=place_id:abc", position: null,
  }]);
});

it("reads the name, notes and longitude-first coordinates from Saved Places", async () => {
  const { parseMapsImport } = await import("./googleMapsImport");
  const feature = (name: string, coordinates: number[]) => ({
    type: "Feature", geometry: { type: "Point", coordinates },
    properties: { Location: { "Business Name": name, Address: "Market Road" }, Note: "Try lunch" },
  });
  expect(parseMapsImport(JSON.stringify({
    type: "FeatureCollection", features: [feature("Cafe", [77.6, 12.9]), feature("Invalid", [120, 120])],
  }))).toEqual([{
    name: "Cafe", notes: "Try lunch", googlePlaceId: null, link: "", position: { lat: 12.9, lng: 77.6, address: "Market Road" },
  }]);
});
