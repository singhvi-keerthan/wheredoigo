import { describe, expect, it } from "vitest";
import config from "../next.config";

describe("security headers", () => {
  it("go out on every path, and leave the map its referrer and location", async () => {
    const [rule] = await config.headers!();
    const h = Object.fromEntries(rule!.headers.map((x) => [x.key, x.value]));
    expect(rule!.source).toBe("/:path*");
    expect(h["X-Content-Type-Options"]).toBe("nosniff");
    expect(h["X-Frame-Options"]).toBe("DENY");
    expect(h["Content-Security-Policy"]).toContain("frame-ancestors 'none'");
    // A default, script, image or connect policy would block Google's map.
    expect(h["Content-Security-Policy"]).not.toMatch(/(default|script|img|connect|style|font|worker)-src/);
    // The browser map key only answers to this site's origin.
    expect(h["Referrer-Policy"]).toBe("strict-origin-when-cross-origin");
    expect(h["Permissions-Policy"]).toContain("geolocation=(self)");
  });
});
