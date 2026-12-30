import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { isValidElement, type ReactNode } from "react";
import AddPlaceSheet from "@/components/AddPlaceSheet";
import AppShell from "@/components/AppShell";
import AskSheet from "@/components/AskSheet";
import BrowseSheet from "@/components/BrowseSheet";
import CommandPalette from "@/components/CommandPalette";
import MenuSheet from "@/components/MenuSheet";
import ModeReveal from "@/components/ModeReveal";
import PhotoStrip from "@/components/PhotoStrip";
import PlaceCard from "@/components/PlaceCard";
import PlaceDetail from "@/components/PlaceDetail";
import PlaceWizard from "@/components/PlaceWizard";
import PublicShell from "@/components/PublicShell";
import PublicPlaceCard from "@/components/PublicPlaceCard";
import SignUpSheet from "@/components/SignUpSheet";
import MapView from "@/components/MapView";
import PhotoViewer from "@/components/PhotoViewer";
import SwipeMode from "@/components/SwipeMode";
import { GooglePhotoCredit, GooglePlaceInfo } from "@/components/GooglePlaceInfo";
import type { DecideQuery } from "./decide";
import type { Photo, Place } from "./types";

type Cleanup = () => void;
type Effect = () => Cleanup | void;
type Hooks = ReturnType<typeof hooks>;
let active: Hooks;

// Drive sheet event handlers and effects without mounting map, icon or cmdk internals.
function hooks() {
  let at = 0;
  const values: unknown[] = [];
  const effects: { deps?: readonly unknown[]; cleanup?: Cleanup | void }[] = [];
  let queued: Cleanup[] = [];
  const view = {
    render(component: () => ReactNode, renderChildren?: (tree: ReactNode) => void) {
      active = view;
      at = 0;
      queued = [];
      const tree = component();
      renderChildren?.(tree); // React runs child effects before parent effects.
      for (const effect of queued) effect();
      return tree;
    },
    dispose() {
      effects.forEach((e) => e?.cleanup?.());
    },
    state<T>(initial: T | (() => T)): [T, (value: T | ((prev: T) => T)) => void] {
      const i = at++;
      if (!(i in values)) values[i] = typeof initial === "function" ? (initial as () => T)() : initial;
      return [values[i] as T, (value) => {
        values[i] = typeof value === "function" ? (value as (prev: T) => T)(values[i] as T) : value;
      }];
    },
    ref<T>(current: T) {
      return this.state(() => ({ current }))[0];
    },
    effect(run: Effect, deps?: readonly unknown[]) {
      const i = at++;
      const prev = effects[i];
      if (deps && prev?.deps?.length === deps.length && deps.every((v, j) => Object.is(v, prev.deps?.[j]))) return;
      queued.push(() => {
        prev?.cleanup?.();
        effects[i] = { deps, cleanup: run() };
      });
    },
  };
  return view;
}
vi.mock("react", async (load) => ({
  ...await load<typeof import("react")>(),
  useState: <T>(init: T | (() => T)) => active.state(init),
  useRef: <T>(value: T) => active.ref(value),
  useEffect: (run: Effect, deps?: readonly unknown[]) => active.effect(run, deps),
  useLayoutEffect: (run: Effect, deps?: readonly unknown[]) => active.effect(run, deps),
  useMemo: (make: () => unknown) => make(),
  useCallback: (fn: unknown) => fn,
  useEffectEvent: (fn: (...args: unknown[]) => unknown) => {
    const ref = active.ref(fn);
    ref.current = fn;
    return (...args: unknown[]) => ref.current(...args);
  },
}));

vi.mock("react-dom", async (load) => ({
  ...await load<typeof import("react-dom")>(),
  createPortal: (children: ReactNode) => children,
}));

const io = vi.hoisted(() => ({
  suggest: vi.fn(), pick: vi.fn(),
  resolve: vi.fn(), details: vi.fn(), search: vi.fn(), saved: vi.fn(),
  saveVisit: vi.fn(), resolveAccount: vi.fn(), connect: vi.fn(),
  addMaps: vi.fn(),
  back: [] as (() => void)[],
  live: vi.fn(), owner: vi.fn(), publish: vi.fn(),
}));
vi.mock("./swiggyClient", () => ({
  swiggyDirectionsUrl: () => "https://example.test",
}));
vi.mock("./places", () => ({
  suggestPlaces: io.suggest, pickSuggestion: io.pick, newSession: () => crypto.randomUUID(),
  resolveMapsLink: io.resolve, getBasicPlace: io.details, searchPlaces: io.search, loadGoogleDetails: io.live,
}));
vi.mock("./store", () => ({
  usePlaces: io.saved, usePersistError: () => null, findDuplicate: () => null,
  usePlace: (id: string | null) => id ? io.saved().find((p: Place) => p.id === id) ?? savedPlace : null,
  saveVisit: io.saveVisit, useCustomTags: () => ({ type: [], cuisine: [], vibe: [], occasion: [], staple: [], practical: [] }),
  addMapsImport: io.addMaps, setVisitPhotoPublic: io.publish,
}));
vi.mock("./sync/client", () => ({
  ownerToken: () => "fixture", ownerHeaders: () => ({}), useSyncStatus: () => ({ connected: true }),
  resolveAccount: io.resolveAccount, connectAs: io.connect,
  RecoveryConflict: class extends Error {}, CopyDeclined: class extends Error {},
  useIsSiteOwner: io.owner,
}));
vi.mock("./bias", () => ({ searchBias: () => undefined }));
vi.mock("@/components/useSheetDrag", () => ({ useSheetDrag: () => ({}) }));
vi.mock("@/components/useDialogFocus", () => ({ useDialogFocus: () => ({ current: null }) }));
vi.mock("./backStack", () => ({
  watchBack: () => {},
  pushBack: (back: () => void) => {
    io.back.push(back);
    return () => { if (io.back.includes(back)) io.back.splice(io.back.indexOf(back), 1); };
  },
}));

function all<T extends object>(tree: ReactNode, match: (p: T, type: unknown) => boolean): T[] {
  if (Array.isArray(tree)) return tree.flatMap((n) => all(n, match));
  if (!isValidElement<T & { children?: ReactNode }>(tree)) return [];
  const { props, type } = tree;
  return [...(match(props, type) ? [props] : []), ...all(props.children, match)];
}

function words(node: ReactNode): string {
  if (Array.isArray(node)) return node.map(words).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return words(node.props.children);
  return typeof node === "string" ? node : "";
}

function click(tree: ReactNode, label: string) {
  const [button] = all<{ children: ReactNode; onClick: () => unknown; "aria-label"?: string }>(
    tree, (p, type) => type === "button" && (p["aria-label"] === label || words(p.children).trim() === label)
  );
  expect(button, label).toBeDefined();
  return button.onClick();
}

const now = "2026-12-26T18:29:00Z";
const place = { placeId: "p", name: "Cafe", address: "", googleTypes: [], lat: 12.9, lng: 77.6 };
const showAdd = (initialQuery: string) => {
  const view = hooks();
  const onClose = vi.fn();
  return { render: () => view.render(() => AddPlaceSheet({ open: true, onClose, onAdded: vi.fn(), initialQuery })), dispose: view.dispose };
};

beforeEach(() => {
  vi.resetAllMocks();
  io.back.length = 0;
  vi.useFakeTimers();
  vi.setSystemTime(new Date(now));
  const win = new EventTarget();
  const doc = new EventTarget();
  const history = { state: null, replaceState: vi.fn() };
  vi.stubGlobal("window", Object.assign(win, { setTimeout, clearTimeout, history, matchMedia: () => ({ matches: false }) }));
  vi.stubGlobal("Element", class {});
  vi.stubGlobal("history", history);
  vi.stubGlobal("document", Object.assign(doc, { visibilityState: "visible", documentElement: { dataset: {} } }));
  for (const key of ["localStorage", "sessionStorage"]) {
    const data = new Map<string, string>();
    vi.stubGlobal(key, {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => { data.set(k, v); },
      removeItem: (k: string) => { data.delete(k); },
    });
  }
  io.saved.mockReturnValue([]);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("shows Save now on every visit step and saves the current draft", async () => {
  const view = hooks();
  const onClose = vi.fn();
  const render = () => view.render(() => PlaceWizard({ placeId: "p", onClose }));
  for (let step = 0; step < 8; step++) {
    expect(words(render())).toContain("Save now");
    if (step < 7) click(render(), "Next");
  }
  await click(render(), "Save now");
  expect(io.saveVisit).toHaveBeenCalledOnce();
  expect(onClose).toHaveBeenCalledOnce();
  view.dispose();
});

it.each(["close button", "scrim", "Escape", "browser Back"])("asks before discarding a changed visit via %s", async (via) => {
  const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
  Object.assign(window, { confirm });
  const view = hooks();
  const onClose = vi.fn();
  const render = () => view.render(() => PlaceWizard({ placeId: "p", onClose }));
  click(render(), "Next");
  const [who] = all<{ onChange: (e: { target: { value: string } }) => void }>(render(), (p, t) => t === "input" && !!p.onChange);
  who.onChange({ target: { value: "A friend" } });
  const back = () => io.back.pop()?.();
  if (via === "browser Back") {
    back();
    expect(words(render())).toContain("When did you go?");
    expect(confirm).not.toHaveBeenCalled();
  }
  const close = () => {
    const tree = render();
    if (via === "browser Back") back();
    else if (via === "Escape") window.dispatchEvent(Object.assign(new Event("keydown"), { key: "Escape" }));
    else {
      const [target] = all<{ onClick: () => void; "aria-label"?: string }>(tree, (p, type) =>
        via === "scrim" ? type === "div" && !!p.onClick : type === "button" && p["aria-label"] === "Close");
      target.onClick();
    }
  };
  close();
  expect(confirm).toHaveBeenCalledWith("Discard this visit?");
  expect(onClose).not.toHaveBeenCalled();
  await Promise.resolve();
  close();
  expect(onClose).toHaveBeenCalledOnce();
  view.dispose();
});

it.each([true, false])("asks for password confirmation only for a new map (existing: %s)", async (exists) => {
  io.resolveAccount.mockResolvedValue({ exists, owner: "fixture", places: 1 });
  const view = hooks();
  const onToast = vi.fn();
  const render = () => view.render(() => SignUpSheet({ reason: "add", onClose: vi.fn(), onDone: vi.fn(), onToast }));
  const enter = (placeholder: string, value: string) => {
    const [field] = all<{ placeholder?: string; onChange: (e: { target: { value: string } }) => void }>(render(), (p) => p.placeholder === placeholder);
    expect(field).toBeDefined();
    field.onChange({ target: { value } });
  };
  enter("Phone number", "9876501234");
  enter("Password", "sample-visit-key");
  const verifyToggle = (placeholder: string) => {
    type Props = { placeholder?: string };
    let field: ((props: Props) => ReactNode) | undefined;
    const [props] = all<Props>(render(), (p, type) => {
      if (typeof type !== "function" || p.placeholder !== placeholder) return false;
      field = type as typeof field;
      return true;
    });
    const box = hooks();
    const renderBox = () => box.render(() => field!(props));
    const inputType = () => all<{ type: string }>(renderBox(), (_, type) => type === "input")[0].type;
    expect(inputType()).toBe("password");
    click(renderBox(), "Show");
    expect(inputType()).toBe("text");
    click(renderBox(), "Hide");
    expect(inputType()).toBe("password");
    box.dispose();
  };
  verifyToggle("Password");
  await click(render(), "Continue");
  const repeat = () => all<{ placeholder?: string }>(render(), (p) => p.placeholder === "Repeat password");
  expect(repeat()).toHaveLength(exists ? 0 : 1);
  if (!exists) {
    verifyToggle("Repeat password");
    enter("Repeat password", "different-visit-key");
    await click(render(), "Create my map");
    expect(io.connect).not.toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledWith("Passwords don’t match.");
    enter("Repeat password", "sample-visit-key");
    await click(render(), "Create my map");
    expect(io.connect).toHaveBeenCalledOnce();
  }
  view.dispose();
});

it("opens the matching public place card when a shared map link arrives", async () => {
  const { publicPlaceSelection } = await import("./placeSharing");
  const place = { ...savedPlace, googlePlaceId: "shared-cafe" };
  const view = hooks();
  const initialPlaceId = publicPlaceSelection([place], "shared-cafe");
  const [card] = all<{ place: Place }>(view.render(() => PublicShell({ places: [place], updatedAgo: null, initialPlaceId })),
    (_, type) => type === PublicPlaceCard);
  expect(card?.place).toBe(place);
  view.dispose();
});

it("shows the found address before adding and stops at the lookup limit", async () => {
  const { default: GoogleMapsImportSheet } = await import("@/components/GoogleMapsImportSheet");
  const view = hooks();
  const render = () => view.render(() => GoogleMapsImportSheet({ onClose: vi.fn(), onToast: vi.fn() }));
  const [files] = all<{ onChange: (e: unknown) => Promise<void> }>(render(), (_, type) => type === "input");
  await files.onChange({ target: { value: "", files: [{ text: async () => "Title,Note,URL,Tags,Comment\nCafe,Lunch,,,\nBistro,,,,\nBar,,,,\n" }] } });
  expect(io.search).not.toHaveBeenCalled();
  io.search
    .mockResolvedValueOnce({ results: [{ ...place, name: "Cafe", address: "Market Road" }] })
    .mockResolvedValueOnce({ results: [], error: "rate_limited" });
  await click(render(), "Find 3 places");
  expect(io.search).toHaveBeenCalledTimes(2);
  expect(words(render())).toContain("Market Road");
  expect(words(render())).toContain("all we can look up for now");
  const boxes = all<{ checked: boolean; type?: string }>(render(), (p) => p.type === "checkbox");
  expect(boxes.map((b) => b.checked)).toEqual([true]);
  await click(render(), "Add 1 place");
  expect(io.addMaps).toHaveBeenCalledWith([expect.objectContaining({ name: "Cafe", notes: "Lunch", address: "Market Road" })]);
  view.dispose();
});

it("uses the exact place from the file and looks a repeated place up once", async () => {
  const { default: GoogleMapsImportSheet } = await import("@/components/GoogleMapsImportSheet");
  const view = hooks();
  const render = () => view.render(() => GoogleMapsImportSheet({ onClose: vi.fn(), onToast: vi.fn() }));
  const [files] = all<{ onChange: (e: unknown) => Promise<void> }>(render(), (_, type) => type === "input");
  const list = (note: string) => ({ text: async () => `Title,Note,URL\nCafe,${note},https://maps.google.com/?q=place_id:branch2\n` });
  await files.onChange({ target: { value: "", files: [list("don't order dosa"), list("order dosa"), list("order dosa")] } });
  io.search.mockClear();
  io.details.mockResolvedValueOnce({ place: { ...place, placeId: "branch2", name: "Cafe Two", address: "Hill Road" } });
  await click(render(), "Find 1 place");
  expect(io.search).not.toHaveBeenCalled();
  await click(render(), "Add 1 place");
  expect(io.addMaps).toHaveBeenLastCalledWith([expect.objectContaining({ googlePlaceId: "branch2", address: "Hill Road", notes: "don't order dosa\norder dosa" })]);
  view.dispose();
});

it("stops the import on an exact lookup limit without searching by name", async () => {
  const { default: GoogleMapsImportSheet } = await import("@/components/GoogleMapsImportSheet");
  const view = hooks();
  const render = () => view.render(() => GoogleMapsImportSheet({ onClose: vi.fn(), onToast: vi.fn() }));
  const [files] = all<{ onChange: (e: unknown) => Promise<void> }>(render(), (_, type) => type === "input");
  const text = async () => "Title,Note,URL\nCafe,,https://maps.google.com/?q=place_id:branch2\nBistro,,\n";
  await files.onChange({ target: { value: "", files: [{ text }] } });
  io.details.mockResolvedValueOnce({ place: null, limited: true });
  await click(render(), "Find 2 places");
  expect(io.details).toHaveBeenCalledOnce();
  expect(io.search).not.toHaveBeenCalled();
  expect(words(render())).toContain("all we can look up for now");
  view.dispose();
});

it.each(["CSV", "JSON"])("uses Saved Places coordinates when %s comes first", async (first) => {
  const { default: GoogleMapsImportSheet } = await import("@/components/GoogleMapsImportSheet");
  const view = hooks();
  const render = () => view.render(() => GoogleMapsImportSheet({ onClose: vi.fn(), onToast: vi.fn() }));
  const [input] = all<{ onChange: (e: unknown) => Promise<void> }>(render(), (_, type) => type === "input");
  const link = "https://maps.google.com/?q=place_id:branch2";
  const csv = { text: async () => `Title,Note,URL\nCafe,Lunch,${link}\n` };
  const json = { text: async () => JSON.stringify({ type: "FeatureCollection", features: [{
    geometry: { type: "Point", coordinates: [77.6, 12.9] },
    properties: { Location: { "Business Name": "Cafe", Address: "Market Road" }, Note: "Coffee", "Google Maps URL": link },
  }] }) };
  await input.onChange({ target: { value: "", files: first === "CSV" ? [csv, json] : [json, csv] } });
  expect(words(render())).toContain("Market Road");
  await click(render(), "Add 1 place");
  expect(io.addMaps).toHaveBeenCalledWith([{
    name: "Cafe", googlePlaceId: "branch2", address: "Market Road", lat: 12.9, lng: 77.6,
    notes: first === "CSV" ? "Lunch\nCoffee" : "Coffee\nLunch",
  }]);
  expect(io.details).not.toHaveBeenCalled();
  expect(io.search).not.toHaveBeenCalled();
  view.dispose();
});

it("keeps each place pick with the search that produced it", async () => {
  io.suggest.mockResolvedValue({ results: [place] });
  const result = Promise.withResolvers<{ place: typeof place; partial: boolean }>();
  io.pick.mockReturnValueOnce(result.promise);
  const view = showAdd("Ca");
  view.render();
  await vi.advanceTimersByTimeAsync(350);
  const [row] = all<{ r: typeof place; onPick: () => void }>(view.render(), (p) => p.r?.placeId === "p");
  row.onPick();
  const [input] = all<{ onChange: (e: { target: { value: string } }) => void }>(view.render(), (p, type) => type === "input" && !!p.onChange);
  input.onChange({ target: { value: "Bistro" } });
  view.render();
  await vi.advanceTimersByTimeAsync(350);
  result.resolve({ place, partial: false });
  await result.promise;
  expect(words(view.render())).toContain("Add a place");
  expect(io.pick.mock.lastCall?.[1]).toBe(io.suggest.mock.calls[0][1]);
  expect(io.suggest.mock.calls[1][1]).not.toBe(io.suggest.mock.calls[0][1]);
  view.dispose();
});

it.each([true, false])("uses the exact Maps result when available (%s)", async (available) => {
  io.resolve.mockResolvedValue({ placeId: "p", name: "Cafe", lat: 12.9, lng: 77.6 });
  io.details.mockResolvedValue({ place: available ? place : null });
  const fallback = { ...place, placeId: "other" };
  io.search.mockResolvedValue({ results: [fallback] });
  const view = showAdd("https://maps.app.goo.gl/fixture");
  view.render();
  await vi.advanceTimersByTimeAsync(500);
  const [row] = all<{ r: typeof place }>(view.render(), (p) => !!p.r?.placeId);
  expect(row?.r).toBe(available ? place : fallback);
  expect(io.details).toHaveBeenCalledWith("p", expect.any(AbortSignal));
  expect(io.search).toHaveBeenCalledTimes(available ? 0 : 1);
  view.dispose();
});

it.each([
  ["https://maps.app.goo.gl/fixture", "initialQuery"],
  ["https://www.instagram.com/reel/fixture/", "initialReel"],
])("opens an Android share in the appropriate field (%s)", async (link, field) => {
  Object.assign(window, { location: new URL("https://example.test/app?shared_url=" + encodeURIComponent(link)) });
  const view = hooks();
  view.render(AppShell);
  await vi.advanceTimersByTimeAsync(1);
  const [sheet] = all<{ initialReel?: string; initialQuery?: string }>(view.render(AppShell), (_, type) => type === AddPlaceSheet);
  expect(sheet?.[field as keyof typeof sheet]).toBe(link);
  expect(sheet?.[field === "initialReel" ? "initialQuery" : "initialReel"]).toBeUndefined();
  view.dispose();
});

it("finds saved places by a substring in a visit note", () => {
  io.saved.mockReturnValue([savedPlace]);
  const view = hooks();
  const render = () => view.render(() => CommandPalette({ open: true, onClose: vi.fn(), onPick: vi.fn(), onAddNew: vi.fn() }));
  const [field] = all<{ onValueChange?: (v: string) => void }>(render(), (props) => Boolean(props.onValueChange));
  field?.onValueChange?.("AELL");
  expect(all<{ place?: Place }>(render(), (props) => props.place?.id === "p")).toHaveLength(1);
  view.dispose();
});

const savedPlace: Place = {
  id: "p", googlePlaceId: null, name: "Cafe", address: "", lat: 12.9, lng: 77.6,
  notes: "", status: "visited", tags: [], photos: [], favorite: false, neverAgain: false,
  googleRating: null, googlePriceLevel: null, myRating: null, myBudgetPerPerson: null,
  source: "search", enrichedAt: null, createdAt: now,
  visits: [{ id: "v", notes: "Paella was good.", visitedOn: "2026-12-26", whoWith: "", rating: null, createdAt: now }],
};

it.each(["map card", "Browse", "Swipe"])("Back unwinds photo, page, and card when opened from %s", (entry) => {
  Object.assign(window, { location: new URL("https://example.test/app") });
  Object.assign(document, { querySelectorAll: () => [] });
  const photo: Photo = {
    id: "photo", dataUrl: "data:image/png;base64,YQ==", source: "mine", scope: "place", visitId: null, createdAt: now,
  };
  io.saved.mockReturnValue([{ ...savedPlace, photos: [photo] }]);
  const shell = hooks();
  const page = hooks();
  const viewer = hooks();
  let pageTree: ReactNode;
  let viewing = false;
  const render = () => shell.render(AppShell, (tree) => {
    const [detail] = all<Parameters<typeof PlaceDetail>[0]>(tree, (_, type) => type === PlaceDetail);
    pageTree = page.render(() => PlaceDetail(detail), (page) => {
      const [photo] = all<Parameters<typeof PhotoViewer>[0]>(page, (_, type) => type === PhotoViewer);
      viewing = !!photo;
      if (photo) viewer.render(() => PhotoViewer(photo));
    });
  });
  const leave = vi.fn();
  io.back.push(leave);
  if (entry === "map card") {
    const [map] = all<Parameters<typeof MapView>[0]>(render(), (_, type) => type === MapView);
    map.onSelect(savedPlace.id);
    const [card] = all<Parameters<typeof PlaceCard>[0]>(render(), (_, type) => type === PlaceCard);
    card.onOpen();
  } else {
    click(render(), "Menu");
    const [menu] = all<Parameters<typeof MenuSheet>[0]>(render(), (_, type) => type === MenuSheet);
    if (entry === "Browse") {
      menu.onOpenBrowse("gallery");
      const [browse] = all<Parameters<typeof BrowseSheet>[0]>(render(), (_, type) => type === BrowseSheet);
      browse.onPick(savedPlace.id);
    } else {
      menu.onOpenSwipe();
      const [reveal] = all<Parameters<typeof ModeReveal>[0]>(render(), (_, type) => type === ModeReveal);
      reveal.onDeal();
      const [swipe] = all<Parameters<typeof SwipeMode>[0]>(render(), (_, type) => type === SwipeMode);
      swipe.onOpenSaved(savedPlace.id);
    }
  }

  render();
  const [strip] = all<Parameters<typeof PhotoStrip>[0]>(pageTree, (_, type) => type === PhotoStrip);
  strip.onOpen(0);
  render();
  expect(viewing).toBe(true);
  const back = () => {
    const top = io.back.pop();
    expect(top).toBeDefined();
    top!();
    return render();
  };
  back();
  expect(viewing).toBe(false);
  expect(pageTree).not.toBeNull();
  const card = back();
  expect(pageTree).toBeNull();
  expect(all(card, (_, type) => type === PlaceCard)).toHaveLength(1);
  expect(all(back(), (_, type) => type === PlaceCard)).toHaveLength(0);
  expect(leave).not.toHaveBeenCalled();
  back();
  expect(leave).toHaveBeenCalledOnce();
  viewer.dispose();
  page.dispose();
  shell.dispose();
});

it("sends only the typed prompt when asking about saved places", async () => {
  io.saved.mockReturnValue([savedPlace]);
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ query: { keywords: ["paella"] }, parsedBy: "model" }));
  vi.stubGlobal("fetch", fetch);
  const onApply = vi.fn();
  const view = hooks();
  const render = () => view.render(() => AskSheet({ open: true, onClose: vi.fn(), onApply }));
  render();
  await vi.advanceTimersByTimeAsync(60);
  const [field] = all<{ onChange: (e: { target: { value: string } }) => void }>(render(), (p) => !!p.onChange);
  field.onChange({ target: { value: "Find paella" } });
  await click(render(), "Show on map");
  expect(fetch).toHaveBeenCalledExactlyOnceWith("/api/decide", expect.objectContaining({ body: '{"prompt":"Find paella"}' }));
  expect(onApply).toHaveBeenCalledWith(expect.objectContaining({ keywords: ["paella"] }), expect.any(String));
  view.dispose();
});

it("shows Google's rating after picking a result and keeps the confirm form usable", async () => {
  io.suggest.mockResolvedValue({ results: [place] });
  io.pick.mockResolvedValue({ place, partial: false });
  io.live.mockResolvedValue({ details: { googleRating: 4.1 }, limited: false });
  const view = showAdd("Ca");
  view.render();
  await vi.advanceTimersByTimeAsync(350);
  const [row] = all<{ r: typeof place; onPick: () => void }>(view.render(), (p) => p.r?.placeId === "p");
  expect(io.live).not.toHaveBeenCalled();
  await row.onPick();
  view.render();
  await Promise.resolve();
  expect(words(view.render())).toContain("Google Maps");
  expect(io.live).toHaveBeenCalledExactlyOnceWith("p");
  view.dispose();
});

it("renders the Google photo credit link and the limit line", () => {
  const author = { name: "Photo author", url: "https://maps.google.com/example-author" };
  const credit = GooglePhotoCredit({ authors: [author] });
  expect(words(credit)).toContain("Google Maps");
  expect(all<{ href: string }>(credit, (_, type) => type === "a")[0].href).toBe(author.url);
  const limited = GooglePlaceInfo({ google: { details: null, photo: null, limited: true } });
  expect(words(limited)).toBe("Google Maps · Limit reached");
});

it("shows the photo publication switch only to the site owner", () => {
  const photo: Photo = {
    id: "visit-photo", dataUrl: "data:image/png;base64,YQ==", source: "mine", scope: "visit",
    visitId: "v", createdAt: now,
  };
  const view = hooks();
  const tree = view.render(() => PhotoViewer({
    placeId: "p", photos: [photo], startIndex: 0, onClose: vi.fn(),
  }));
  let renderSwitch: ((props: { photo: Photo; placeId: string }) => ReactNode) | undefined;
  all<{ photo?: Photo }>(tree, (props, type) => {
    if (props.photo === photo && typeof type === "function") renderSwitch = type as typeof renderSwitch;
    return false;
  });
  expect(renderSwitch).toBeDefined();
  io.owner.mockReturnValue(false);
  expect(renderSwitch!({ photo, placeId: "p" })).toBeNull();
  io.owner.mockReturnValue(true);
  const control = renderSwitch!({ photo, placeId: "p" });
  const [toggle] = all<{ role: string; "aria-checked": boolean; onClick: () => void }>(control, (p) => p.role === "switch");
  expect(toggle["aria-checked"]).toBe(false);
  expect(words(control)).toBe("Show on public map");
  toggle.onClick();
  expect(io.publish).toHaveBeenCalledExactlyOnceWith("p", photo.id, true);
  view.dispose();
});

it.each(["private", "public"] as const)("checks hours only on Apply and shows confirmed places on the %s map", async (surface) => {
  Object.assign(window, { location: new URL("https://example.test/app") });
  const saved = [
    { ...savedPlace, id: "open", googlePlaceId: surface + "-open", myBudgetPerPerson: 200 },
    { ...savedPlace, id: "closed", googlePlaceId: surface + "-closed", myBudgetPerPerson: 200 },
    { ...savedPlace, id: "over-budget", googlePlaceId: surface + "-expensive", myBudgetPerPerson: 400 },
  ];
  io.saved.mockReturnValue(saved);
  const fetcher = vi.fn(async (path: string) => Response.json({ openNow: path.endsWith("-open") }));
  vi.stubGlobal("fetch", fetcher);
  const view = hooks();
  const render = () => view.render(surface === "private" ? AppShell : () => PublicShell({ places: saved, updatedAgo: null }));
  const [ask] = all<{ onApply: (q: DecideQuery, said: string) => void }>(render(), (_, type) => type === AskSheet);
  expect(fetcher).not.toHaveBeenCalled();
  ask.onApply({ openNow: true, maxBudget: 300 }, "Open now");
  await vi.advanceTimersByTimeAsync(0);
  const result = render();
  const [map] = all<{ places: Place[] }>(result, (_, type) => type === MapView);
  expect(fetcher.mock.calls.map(([url]) => url.split("placeId=")[1]).sort()).toEqual([surface + "-closed", surface + "-open"]);
  expect(map.places.map(({ id }) => id)).toEqual(["open"]);
  expect(words(result)).toContain("Hours checked");
  view.dispose();
});

it("shows how many Open now checks succeeded when the rest were refused or unknown", async () => {
  Object.assign(window, { location: new URL("https://example.test/app") });
  const saved = Array.from({ length: 11 }, (_, i) => ({ ...savedPlace, id: `partial-${i}`, googlePlaceId: `partial-${i}` }));
  io.saved.mockReturnValue(saved);
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json({ openNow: true }))
    .mockResolvedValueOnce(Response.json({ openNow: null }))
    .mockImplementation(async () => Response.json({ error: "rate_limited" }, { status: 429 }));
  vi.stubGlobal("fetch", fetcher);
  const view = hooks();
  const render = () => view.render(AppShell);
  const [ask] = all<Parameters<typeof AskSheet>[0]>(render(), (_, type) => type === AskSheet);
  ask.onApply({ openNow: true }, "Open now");
  await vi.advanceTimersByTimeAsync(0);
  const result = render();
  expect(fetcher).toHaveBeenCalledTimes(10);
  expect(words(result)).toContain("Checked hours for 1 of 10 places");
  const [map] = all<Parameters<typeof MapView>[0]>(result, (_, type) => type === MapView);
  expect(map.places).toHaveLength(1);
  view.dispose();
});
