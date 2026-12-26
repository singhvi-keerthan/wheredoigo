import type { NextConfig } from "next";

// Sent on every response.
const securityHeaders = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  // Nobody may frame the app. X-Frame-Options covers browsers without CSP 2.
  { key: "X-Frame-Options", value: "DENY" },
  // Not a script or image policy: Google's map loads both from several hosts.
  {
    key: "Content-Security-Policy",
    value: "object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
  },
  // Must keep sending the origin across sites: the browser map key is
  // restricted by referrer, and "no-referrer" would blank the map.
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "geolocation=(self), camera=(self), microphone=(), payment=(), usb=()" },
];

const nextConfig: NextConfig = {
  poweredByHeader: false,
  headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
  images: {
    // Only the map Ask mascot. The public map's photos are never resized here:
    // the resized copy would be kept for hours after a photo is made private.
    localPatterns: [
      { pathname: "/decide-mascot.png", search: "" },
    ],
  },
};

export default nextConfig;
