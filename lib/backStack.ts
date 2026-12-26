// The phone's Back, for surfaces that open over the app without a URL of their
// own: the deck, and the sheets on top of it (Filters, Picks). Each open
// surface holds one history entry; Back closes only the topmost (Filters
// first, then the deck — his call, 2026-11-07: "Just the filters"; Picks the
// same, 2026-11-10).
//
// A surface closed any other way (its own button, Escape) gives its entry back
// with history.back(). Every entry we push records its depth, so after any
// traversal — the user's Back or one of ours, coalesced or not — the listener
// reads where history actually is and reconciles: deeper than the open
// surfaces means a give-back is still owed (step back again, close nothing);
// shallower means the user went back past surfaces (close those, topmost
// first). A count of our own traversals could drift; the depth cannot.

type Entry = { id: number; onBack: () => void };

const stack: Entry[] = [];
// History survives reloads; the open React surfaces belong to one document.
const documentId = Math.random().toString(36);
// Opened while a give-back was on its way: their history entries wait for it to
// land, or it would take the new surface's entry instead of the old one's.
let waiting: Entry[] = [];
let nextId = 1;
let installed = false;
let restoring = false;
// One give-back at a time: each landing decides whether another is owed, so
// closing several surfaces at once can't step past the page itself.
let going = false;
function stepBack() {
  if (going) return;
  going = true;
  window.history.back();
}

type Marker = { wdgDocument?: unknown; wdgDepth?: unknown };
function depthOf(state: Marker | null) {
  const depth = state?.wdgDepth;
  return typeof state?.wdgDocument === "string" && typeof depth === "number" && Number.isSafeInteger(depth) && depth > 0 ? depth : 0;
}

const isStale = (state: Marker | null) => depthOf(state) > 0 && state?.wdgDocument !== documentId;

function pushDepth(depth: number) {
  window.history.pushState({ ...window.history.state, wdgDocument: documentId, wdgDepth: depth }, "");
}

// Called when the app opens, not only with the first surface: after a reload,
// Back must already know to skip what the old page left behind.
export function watchBack() {
  if (installed || typeof window === "undefined") return;
  installed = true;
  window.addEventListener("popstate", (e) => {
    going = false;
    const stale = isStale(e.state);
    if (restoring) {
      if (stale) return stepBack();
      restoring = false;
      stack.forEach((_, i) => pushDepth(i + 1));
      return;
    }
    const depth = stale ? 0 : depthOf(e.state);
    if (depth > stack.length) return stepBack();
    while (stack.length > depth) stack.pop()?.onBack();
    if (!stale) {
      const opened = waiting;
      waiting = [];
      for (const entry of opened) {
        stack.push(entry);
        pushDepth(stack.length);
      }
    }
    // Left over from before a reload: nothing here to stop on.
    if (stale) stepBack();
  });
  if (isStale(window.history.state)) {
    restoring = true;
    stepBack();
  }
}

// Take an entry. Returns `release`, to call when the surface closes by any
// means; it is a no-op if Back already took the entry.
export function pushBack(onBack: () => void): () => void {
  watchBack();
  const id = nextId++;
  if (going && !restoring) waiting.push({ id, onBack });
  else {
    stack.push({ id, onBack });
    if (!restoring) pushDepth(stack.length);
  }
  return () => {
    waiting = waiting.filter((e) => e.id !== id);
    const i = stack.findIndex((e) => e.id === id);
    if (i === -1) return;
    stack.splice(i, 1);
    if (!restoring) stepBack();
  };
}
