import { beforeEach, describe, expect, it, vi } from "vitest";

// A minimal history: entries with state, an index, and popstate fired on
// traversal. `coalesce` makes back() calls queue and land as ONE event — the
// case where a count of our own traversals used to drift.
function fakeHistory() {
  const entries: unknown[] = [null];
  let index = 0;
  let queued = 0;
  const listeners: ((e: { state: unknown }) => void)[] = [];
  const fire = () => listeners.forEach((l) => l({ state: entries[index] }));
  const history = {
    get state() {
      return entries[index];
    },
    pushState(state: unknown) {
      entries.splice(index + 1);
      entries.push(state);
      index++;
    },
    back() {
      queued++;
    },
  };
  // Lands every queued back() as one traversal, one event.
  const settle = () => {
    while (queued) {
      const n = queued;
      queued = 0;
      index = Math.max(0, index - n);
      fire();
    }
  };
  const userBack = () => {
    index = Math.max(0, index - 1);
    fire();
    settle();
  };
  return {
    history,
    settle,
    userBack,
    index: () => index,
    addEventListener: (_: string, l: (e: { state: unknown }) => void) => listeners.push(l),
  };
}

let h: ReturnType<typeof fakeHistory>;
async function fresh() {
  vi.resetModules();
  h = fakeHistory();
  vi.stubGlobal("window", { history: h.history, addEventListener: h.addEventListener });
  return await import("./backStack");
}

beforeEach(() => {
  vi.unstubAllGlobals();
});

describe("backStack", () => {
  it("opens one surface as another closes without closing the new one", async () => {
    const { pushBack } = await fresh();
    const deck = vi.fn(), card = vi.fn(), page = vi.fn();
    pushBack(deck)();
    const card$ = pushBack(card);
    pushBack(page);
    h.settle();
    expect([deck, card, page].map((f) => f.mock.calls.length)).toEqual([0, 0, 0]);
    h.userBack();
    expect([card, page].map((f) => f.mock.calls.length)).toEqual([0, 1]);
    card$();
    h.settle();
    expect(h.index()).toBe(0);
  });

  it("restores the base entry at startup", async () => {
    const { watchBack } = await fresh();
    const base = { router: "app", wdgDepth: 7 };
    h.history.pushState(base);
    h.history.pushState({ ...base, wdgDepth: 1, wdgDocument: "previous" });
    h.history.pushState({ ...base, wdgDepth: 2, wdgDocument: "previous" });
    watchBack();
    h.settle();
    expect(h.index()).toBe(1);
    expect(h.history.state).toBe(base);
  });

  it("ignores overlay depth left behind by a reloaded document", async () => {
    const { pushBack } = await fresh();
    h.history.pushState({ wdgDepth: 2, wdgDocument: "previous" });
    const close = vi.fn();
    pushBack(close);
    h.settle();
    h.userBack();
    expect(close).toHaveBeenCalledTimes(1);
    expect(h.index()).toBe(0); // no extra Back through the old entry
  });

  it("closing a form several steps deep never leaves the page", async () => {
    const { pushBack } = await fresh();
    const releases = [1, 2, 3, 4].map(() => pushBack(vi.fn()));
    h.history.back = ((real) => () => real())(h.history.back);
    releases.reverse().forEach((r) => r());
    h.settle();
    expect(h.index()).toBe(0);
  });

  it("Back closes the topmost surface only", async () => {
    const { pushBack } = await fresh();
    const deck = vi.fn();
    const filters = vi.fn();
    pushBack(deck);
    pushBack(filters);
    h.userBack();
    expect(filters).toHaveBeenCalledTimes(1);
    expect(deck).not.toHaveBeenCalled();
    h.userBack();
    expect(deck).toHaveBeenCalledTimes(1);
  });

  it("two releases landing as one traversal leave Back working (Picks → open a place)", async () => {
    const { pushBack } = await fresh();
    const releaseDeck = pushBack(vi.fn());
    const releasePicks = pushBack(vi.fn());
    releaseDeck(); // non-top first
    releasePicks();
    h.settle();
    expect(h.index()).toBe(0);

    const next = vi.fn();
    pushBack(next);
    h.userBack();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("a release still in flight when a new surface opens does not close it", async () => {
    const { pushBack } = await fresh();
    const release = pushBack(vi.fn());
    release();
    const reopened = vi.fn();
    pushBack(reopened); // before the release's traversal lands
    h.settle();
    expect(reopened).not.toHaveBeenCalled();
    h.userBack();
    expect(reopened).toHaveBeenCalledTimes(1);
  });

  it("a closed surface's release after Back took it is a no-op", async () => {
    const { pushBack } = await fresh();
    const release = pushBack(vi.fn());
    h.userBack();
    release();
    h.settle();
    expect(h.index()).toBe(0);
  });
});
