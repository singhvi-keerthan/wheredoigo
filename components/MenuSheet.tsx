"use client";

import { useEffect, useRef } from "react";
import Link from "next/link";
import { X, Images, Store, UtensilsCrossed, MapPinned, Pizza, Download, Upload, ChevronRight, Compass, Layers, LifeBuoy } from "lucide-react";
import { usePlaces, downloadBackup, photosNotHere } from "@/lib/store";
import type { TagNamespace } from "@/lib/types";
import type { BrowseMode } from "./BrowseSheet";
import { useSheetDrag } from "./useSheetDrag";
import SyncSection from "./SyncSection";
import { PoweredBySwiggy } from "./PoweredBySwiggy";
import { restoreBackup, useIsSiteOwner, useSyncStatus } from "@/lib/sync/client";
import SwiggyReconnect from "./SwiggyReconnect";

// The menu — one hub over the map. Top half is Browse (five lenses on the same
// library the map can't give you at a glance); bottom is the v1 backup story.
export default function MenuSheet({
  onClose,
  onOpenBrowse,
  onOpenSwipe,
  onOpenMapsImport,
  onSignIn,
  onToast,
}: {
  onClose: () => void;
  onOpenBrowse: (mode: BrowseMode) => void;
  onOpenSwipe: () => void;
  onOpenMapsImport: () => void;
  onSignIn: () => void;
  onToast: (msg: string) => void;
}) {
  const places = usePlaces();
  const fileRef = useRef<HTMLInputElement>(null);
  const owner = useIsSiteOwner();
  const { sheetRef, handleProps } = useSheetDrag(onClose);
  // Escape closes, like every other sheet in the app. It was reachable only by
  // tapping the scrim — which is a mouse/thumb affordance, not a keyboard one,
  // and a scrim is not a control. Same shape PhotoViewer and BrowseSheet use.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const photoCount = places.reduce((n, p) => n + p.photos.filter((ph) => ph.dataUrl).length, 0);
  const notHere = photosNotHere(places);
  const distinct = (ns: TagNamespace) =>
    new Set(places.flatMap((p) => p.tags.filter((t) => t.namespace === ns).map((t) => t.value))).size;
  const areaCount = new Set(places.map((p) => p.area?.trim()).filter(Boolean)).size;

  const tiles: { mode: BrowseMode; icon: React.ReactNode; label: string; count: number }[] = [
    { mode: "gallery", icon: <Images size={20} strokeWidth={2} />, label: "Gallery", count: photoCount },
    { mode: "type", icon: <Store size={19} strokeWidth={2} />, label: "Types", count: distinct("type") },
    { mode: "cuisine", icon: <UtensilsCrossed size={19} strokeWidth={2} />, label: "Cuisines", count: distinct("cuisine") },
    { mode: "staple", icon: <Pizza size={19} strokeWidth={2} />, label: "Staples", count: distinct("staple") },
    { mode: "area", icon: <MapPinned size={19} strokeWidth={2} />, label: "Areas", count: areaCount },
  ];

  const { connected } = useSyncStatus();
  const doExport = () => {
    const { places, missing } = downloadBackup();
    onToast(missing
      ? `Exported ${places} places, without ${missing} ${missing === 1 ? "photo" : "photos"}`
      : `Exported ${places} places`);
    onClose();
  };

  const doImport = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (!window.confirm(
      connected
        ? "This replaces the map on this device with the backup, and Sync then adds back anything newer from your account. Changes that haven’t synced yet will be lost. Continue?"
        : "Importing replaces everything currently on your map. Continue?"
    )) return;
    try {
      const count = await restoreBackup(await file.text());
      onToast(`Imported ${count} places`);
      onClose();
    } catch (err) {
      window.alert((err as Error).message);
    }
  };

  return (
    <div className="fixed inset-0 z-50" style={{ background: "rgba(10,8,12,0.64)" }} onClick={onClose}>
      <div
        ref={sheetRef}
        // Capped and scrollable, which it never was. Bottom-anchored with no
        // ceiling, a sheet taller than the viewport grows UPWARD off the top of
        // the screen: the "Menu" heading and its close button were sliced in
        // half above the first pixel, with no way to scroll to them. It took
        // Safari's bottom chrome plus a fifth Browse tile to become visible,
        // and the Recommendations row added here would have made it worse.
        // Every other sheet in the app already does this — AddPlaceSheet
        // (94dvh), PlaceDetail (92dvh), AskSheet (82vh); this one was the
        // exception, not a new idea. dvh, not vh, so the cap tracks Safari's
        // bar collapsing rather than measuring a viewport the phone isn't
        // showing.
        className="scroll-quiet absolute inset-x-0 bottom-0 max-h-[92dvh] overflow-y-auto overscroll-contain px-5 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-2"
        style={{
          background: "var(--bg-raised)",
          borderTopLeftRadius: "var(--radius-lg)",
          borderTopRightRadius: "var(--radius-lg)",
          boxShadow: "var(--shadow-sheet)",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div {...handleProps} className="mx-auto mb-3 flex cursor-grab touch-none justify-center pt-0.5">
          <div className="h-[4px] w-10 rounded-full" style={{ background: "var(--ink-line)" }} />
        </div>
        <div className="flex items-center justify-between pb-3">
          <h1
            className="text-[22px] font-medium leading-none tracking-[-0.01em]"
            style={{ fontFamily: "var(--font-display)", color: "var(--text-primary)" }}
          >
            Menu
          </h1>
          <button
            onClick={onClose}
            aria-label="Close"
            className="press grid h-7 w-7 place-items-center rounded-full"
            style={{ background: "var(--bg-elevated)", color: "var(--text-tertiary)" }}
          >
            <X size={14} strokeWidth={2.25} />
          </button>
        </div>

        {/* The other way of looking at the same library. The wordmark's
            double-tap is the fast path, but a gesture is invisible once its
            hint has faded — desktop especially never finds it — so the mode
            door also lives here, where anyone lost goes looking, and the row
            says the gesture out loud for next time. Its twin sits in the
            deck's lens panel. */}
        <p className="mb-2 text-[11px] font-bold uppercase tracking-[0.08em]" style={{ color: "var(--text-tertiary)" }}>
          Mode
        </p>
        <button
          onClick={onOpenSwipe}
          className="press mb-5 flex w-full items-center gap-3 rounded-[var(--radius)] px-3.5 py-3 text-left"
          style={{ background: "var(--bg-elevated)", border: "1px solid var(--ink-line)" }}
        >
          <Layers size={18} style={{ color: "var(--text-secondary)" }} />
          <span className="min-w-0 flex-1">
            <span className="block text-[15px] font-semibold" style={{ color: "var(--text-primary)" }}>
              Open swipe mode
            </span>
            <span className="block text-[12.5px]" style={{ color: "var(--text-tertiary)" }}>
              One place at a time — or{" "}
              <span className="pointer-fine:hidden">double-tap</span>
              <span className="pointer-coarse:hidden">double-click</span> the name
            </span>
          </span>
          <ChevronRight size={17} style={{ color: "var(--text-tertiary)" }} />
        </button>

        {/* The way back to the map they arrived from.
            Until now this was a one-way door: the share view offered "Your map"
            and the app offered nothing in return, so anyone who followed that
            link was stranded on their own empty map with no route back to the
            recommendations they came for. It sits first because that is what a
            newcomer opens this sheet looking for, and it names whose map it is
            — which is the entire distinction between the two screens. */}
        <p className="mb-2 text-[11px] font-bold uppercase tracking-[0.08em]" style={{ color: "var(--text-tertiary)" }}>
          Recommendations
        </p>
        {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- a full load on purpose: the two screens hold different libraries */}
        <a
          href="/"
          className="press mb-5 flex w-full items-center gap-3 rounded-[var(--radius)] px-3.5 py-3 text-left no-underline"
          style={{ background: "var(--bg-elevated)", border: "1px solid var(--ink-line)" }}
        >
          <Compass size={18} style={{ color: "var(--text-secondary)" }} />
          <span className="min-w-0 flex-1">
            <span className="block text-[15px] font-semibold" style={{ color: "var(--text-primary)" }}>
              Keerthan’s map
            </span>
            <span className="block text-[12.5px]" style={{ color: "var(--text-tertiary)" }}>
              Been, rated, and the ones he’d skip
            </span>
          </span>
          <ChevronRight size={17} style={{ color: "var(--text-tertiary)" }} />
        </a>

        {/* browse — four lenses */}
        <p className="mb-2 text-[11px] font-bold uppercase tracking-[0.08em]" style={{ color: "var(--text-tertiary)" }}>
          Browse
        </p>
        <div className="grid grid-cols-2 gap-2.5">
          {tiles.map((t) => (
            <button
              key={t.mode}
              onClick={() => onOpenBrowse(t.mode)}
              className="press group flex items-center gap-3 rounded-[var(--radius)] px-3.5 py-3.5 text-left"
              style={{ background: "var(--bg-elevated)", border: "1px solid var(--ink-line)" }}
            >
              <span
                className="grid h-10 w-10 shrink-0 place-items-center rounded-[13px] border border-[var(--ink-line)] bg-[var(--bg-raised)] text-[var(--text-secondary)] transition-colors group-hover:border-transparent group-hover:bg-[oklch(0.97_0_0)] group-hover:text-[oklch(0.16_0.006_260)] group-active:border-transparent group-active:bg-[oklch(0.97_0_0)] group-active:text-[oklch(0.16_0.006_260)]"
              >
                {t.icon}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-[15px] font-semibold tracking-[-0.01em]" style={{ color: "var(--text-primary)" }}>
                  {t.label}
                </span>
                <span className="block font-[family-name:var(--font-mono)] text-[11.5px]" style={{ color: "var(--text-tertiary)" }}>
                  {t.count}
                </span>
              </span>
            </button>
          ))}
        </div>

        {/* Your Swiggy connection — the token behind New lasts days, and this
            is where the owner renews it without waiting for the deck to fail.
            Owner-only: it is his consent, and any other device is refused. */}
        {owner && (
          <>
            <p className="mb-2 mt-5 text-[11px] font-bold uppercase tracking-[0.08em]" style={{ color: "var(--text-tertiary)" }}>
              Swiggy
            </p>
            <SwiggyReconnect />
          </>
        )}

        {/* sync — records follow you across devices */}
        <p className="mb-2 mt-5 text-[11px] font-bold uppercase tracking-[0.08em]" style={{ color: "var(--text-tertiary)" }}>
          Sync
        </p>
        <SyncSection onToast={onToast} onSignIn={onSignIn} />

        {/* backup — the v1 insurance policy */}
        <p className="mb-2 mt-5 text-[11px] font-bold uppercase tracking-[0.08em]" style={{ color: "var(--text-tertiary)" }}>
          Backup
        </p>
        <div className="flex flex-col gap-2.5">
          <button
            onClick={doExport}
            className="press flex w-full items-center gap-3 rounded-[var(--radius)] px-3.5 py-3 text-left"
            style={{ background: "var(--bg-elevated)", border: "1px solid var(--ink-line)" }}
          >
            <Download size={18} style={{ color: "var(--text-secondary)" }} />
            <span className="min-w-0 flex-1">
              <span className="block text-[15px] font-semibold" style={{ color: "var(--text-primary)" }}>
                Export backup
              </span>
              <span className="block text-[12.5px]" style={{ color: "var(--text-tertiary)" }}>
                {notHere
                  ? `${notHere} ${notHere === 1 ? "photo isn’t" : "photos aren’t"} on this device yet and would be left out. Sync first`
                  : "Everything — places, visits, photos — as one file"}
              </span>
            </span>
            <ChevronRight size={17} style={{ color: "var(--text-tertiary)" }} />
          </button>
          <button
            onClick={() => fileRef.current?.click()}
            className="press flex w-full items-center gap-3 rounded-[var(--radius)] px-3.5 py-3 text-left"
            style={{ background: "var(--bg-elevated)", border: "1px solid var(--ink-line)" }}
          >
            <Upload size={18} style={{ color: "var(--text-secondary)" }} />
            <span className="min-w-0 flex-1">
              <span className="block text-[15px] font-semibold" style={{ color: "var(--text-primary)" }}>
                Import backup
              </span>
              <span className="block text-[12.5px]" style={{ color: "var(--text-tertiary)" }}>
                Replaces the current library with a backup file
              </span>
            </span>
            <ChevronRight size={17} style={{ color: "var(--text-tertiary)" }} />
          </button>

          <button
            id="maps-import"
            onClick={onOpenMapsImport}
            className="press flex w-full items-center gap-3 rounded-[var(--radius)] px-3.5 py-3 text-left"
            style={{ background: "var(--bg-elevated)", border: "1px solid var(--ink-line)" }}
          >
            <MapPinned size={18} style={{ color: "var(--text-secondary)" }} />
            <span className="flex-1 text-[15px] font-semibold" style={{ color: "var(--text-primary)" }}>Import from Google Maps</span>
            <ChevronRight size={17} style={{ color: "var(--text-tertiary)" }} />
          </button>

          {/* Recovery has to be reachable from IN HERE, and the reason is iOS.
              It shipped as a typed URL on the theory that a screen for a bad day
              should not take a row on a good one. That theory only works in a
              browser. A home-screen web clip runs in standalone display mode
              with no address bar, so from the installed app the URL cannot be
              typed at all — and the phone is exactly where someone is standing
              when they need this.

              Worse than unreachable: reachable and WRONG. iOS gives a web clip
              its own storage container, separate from Safari's — the isolation
              behind every "my PWA won't stay logged in" complaint. The scan
              reads localStorage and IndexedDB, so run from Safari it reads a
              different, near-empty container and truthfully reports finding
              nothing. A false negative on the one question being asked, dressed
              in the honest empty state. It has to run where the data lives.

              A Link, not an <a>: same-origin and inside the manifest's "/"
              scope, so it navigates within the installed app instead of kicking
              the person out to Safari — which would land them right back in the
              wrong container. */}
          <Link
            href="/app/recover"
            className="press flex w-full items-center gap-3 rounded-[var(--radius)] px-3.5 py-3 text-left no-underline"
            style={{ background: "var(--bg-elevated)", border: "1px solid var(--ink-line)" }}
          >
            <LifeBuoy size={18} style={{ color: "var(--text-secondary)" }} />
            <span className="min-w-0 flex-1">
              <span className="block text-[15px] font-semibold" style={{ color: "var(--text-primary)" }}>
                Find missing places
              </span>
              <span className="block text-[12.5px]" style={{ color: "var(--text-tertiary)" }}>
                Looks for places this device still has but isn’t showing
              </span>
            </span>
            <ChevronRight size={17} style={{ color: "var(--text-tertiary)" }} />
          </Link>
        </div>

        {/* Dining attribution — the source gets a visible credit (Google's own sits on
            the map itself). This is the standing app-level notation; the
            per-surface ones live on the cards and sheets that show MCP data. */}
        <div className="mt-4 flex flex-wrap items-baseline gap-x-1.5 px-1">
          <span className="text-[11px]" style={{ color: "var(--text-tertiary)" }}>
            Dining discovery —
          </span>
          <PoweredBySwiggy />
        </div>
        <a
          href="/privacy"
          className="mt-1 inline-flex min-h-[36px] items-center px-1 text-[13px] underline"
          style={{ color: "var(--text-secondary)" }}
        >
          Privacy
        </a>

        <input ref={fileRef} type="file" accept="application/json,.json" hidden onChange={doImport} />
      </div>
    </div>
  );
}
