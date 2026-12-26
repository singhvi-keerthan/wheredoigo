import { describe, it, expect } from "vitest";
import { parseLocation, parseMapPosition, isUrl } from "./capture";

describe("parseLocation", () => {
  it("parses @lat,lng from a full Maps URL", () => {
    expect(
      parseLocation("https://www.google.com/maps/place/Toit/@12.9784,77.6408,17z")
    ).toEqual({ lat: 12.9784, lng: 77.6408 });
  });

  it("parses q= / ll= query params", () => {
    expect(parseLocation("https://maps.google.com/?q=12.9716,77.6411")).toEqual({
      lat: 12.9716,
      lng: 77.6411,
    });
  });

  it("parses bare coordinates", () => {
    expect(parseLocation("12.9716, 77.6411")).toEqual({ lat: 12.9716, lng: 77.6411 });
  });

  it("returns null for text without coordinates", () => {
    expect(parseLocation("https://maps.app.goo.gl/AbCdEf")).toBeNull();
    expect(parseLocation("toit indiranagar")).toBeNull();
  });
});

describe("isUrl", () => {
  it("detects http(s) URLs only", () => {
    expect(isUrl("https://maps.app.goo.gl/x")).toBe(true);
    expect(isUrl("12.97, 77.64")).toBe(false);
  });
});

describe("Maps pin accuracy", () => {
  it("prefers the venue over the camera, even for integer coordinates", () => {
    expect(parseMapPosition("https://maps.google.com/@12.9,77.4,12z/data=!3d13!4d77"))
      .toEqual({ lat: 13, lng: 77, approximate: false });
  });
  it("keeps the camera warning if the venue coordinates are invalid", () => {
    expect(parseMapPosition("https://maps.google.com/@12.9,77.4,12z/data=!3d190!4d77"))
      .toEqual({ lat: 12.9, lng: 77.4, approximate: true });
    expect(parseMapPosition("https://maps.google.com/?ll=12,77")?.approximate).toBe(true);
    expect(parseMapPosition("12, 77")?.approximate).toBe(false);
  });
});

it("reads an exact point whose comma Google encoded", () => {
  expect(parseMapPosition("https://www.google.com/maps/search/?api=1&query=12.9%2C77.6")).toEqual({ lat: 12.9, lng: 77.6, approximate: false });
  expect(parseMapPosition("100% great")).toBeNull();
});

it("keeps Maps link search terms intact", () => {
  expect(parseMapPosition("https://www.google.com/maps/search/?api=1&query=Toit%26q%3D13%2C78")).toBeNull();
  expect(parseMapPosition("https://www.google.com/maps/search/?query=Cafe%40-13%2C78")).toBeNull();
});
