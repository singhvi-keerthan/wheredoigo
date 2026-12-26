// Follow a shared Google Maps link to the URL that names the place, checking
// every hop. Redirects are read by hand rather than by fetch, so a link that
// starts on Google cannot lead this server to any other address.

const ALLOWED_HOSTS = new Set([
  "maps.app.goo.gl",
  "goo.gl",
  "maps.google.com",
  "www.google.com",
  "google.com",
  "maps.google.co.in",
  "www.google.co.in",
]);

const MAX_HOPS = 6;
const TIMEOUT_MS = 8000;

export function isMapsUrl(u: URL): boolean {
  return u.protocol === "https:" && ALLOWED_HOSTS.has(u.hostname) && !u.port && !u.username && !u.password;
}

export function isSharedMapsLink(link: string): boolean {
  try {
    const url = new URL(link);
    return isMapsUrl(url) && (url.hostname.startsWith("maps.") || /^\/maps(?:\/|$)/.test(url.pathname));
  } catch {
    return false;
  }
}

// Throws when a hop leaves the allowed hosts, on too many hops, or on timeout.
export async function expandMapsLink(start: URL): Promise<string> {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  let url = start;
  for (let hop = 0; hop < MAX_HOPS; hop++) {
    if (!isMapsUrl(url)) throw new Error("redirected off Google Maps");
    const res = await fetch(url.href, { redirect: "manual", signal });
    void res.body?.cancel().catch(() => {});
    const location = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
    if (!location) return url.href;
    url = new URL(location, url);
    // The consent page carries the real URL in ?continue=. Read it, never
    // fetch the page itself.
    if (url.hostname.startsWith("consent.google.")) {
      const next = new URL(url.searchParams.get("continue") ?? "");
      if (!isMapsUrl(next)) throw new Error("redirected off Google Maps");
      return next.href;
    }
  }
  throw new Error("too many redirects");
}
