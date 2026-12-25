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
    // The share view's photos are served by a route, and the map Ask mascot is
    // a fixed public asset. `search: ""` pins both to query-less paths.
    localPatterns: [
      { pathname: "/api/go/photo/**", search: "" },
      { pathname: "/decide-mascot.png", search: "" },
    ],
  },
};

export default nextConfig;
