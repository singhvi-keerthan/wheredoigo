"use client";

import { carouselIndex } from "@/lib/format";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ImagePlus, X, Trash2 } from "lucide-react";
import type { Photo } from "@/lib/types";
import { relativeDate } from "@/lib/format";
import { canPublishVisitPhoto } from "@/lib/placeContent";
import { setVisitPhotoPublic } from "@/lib/store";
import { useIsSiteOwner } from "@/lib/sync/client";
import type { GooglePhotoAuthor } from "@/lib/google";
import { GooglePhotoCredit } from "./GooglePlaceInfo";
import { useBack } from "./useBack";
import { useDialogFocus } from "./useDialogFocus";
import { INK_PILL, litPill } from "./placeChrome";
import { PhotoBackdrop, type AddPhotos } from "./PhotoStrip";

// Full-screen photo view — the swipe card's language, not a bare lightbox.
// The photo is whole, whatever its shape, over a blurred copy of itself
// so a wide one never floats in black, with the place's name in serif at the foot and
// the count in mono. Swipe between photos with native scroll-snap; the thin
// segments at the top say where you are, as they do on the card. Delete lives
// here, and only here, as a quiet glass circle.
export default function PhotoViewer({
  name,
  placeId,
  googleAuthors,
  photos,
  startIndex,
  onClose,
  onDelete,
  add,
}: {
  // The place the photo belongs to; the share view passes none and the foot
  // shows only the count.
  name?: string;
  placeId?: string;
  googleAuthors?: GooglePhotoAuthor[];
  photos: Photo[];
  startIndex: number;
  onClose: () => void;
  // Optional: the share view (/go) shows the same carousel with no way to
  // delete, so the button is absent rather than inert.
  onDelete?: (photoId: string) => void;
  add?: AddPhotos;
}) {
  const trackRef = useRef<HTMLDivElement>(null);
  const dialogRef = useDialogFocus<HTMLDivElement>();
  const [index, setIndex] = useState(() => Math.min(startIndex, Math.max(0, photos.length - 1)));

  // Land on the tapped photo instantly — no animated scroll on open.
  useEffect(() => {
    const el = trackRef.current;
    if (el) el.scrollLeft = index * el.clientWidth;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Photos added from here: show the newest of yours.
  const mine = photos.filter((ph) => ph.source === "mine").length;
  const before = useRef(mine);
  useEffect(() => {
    const el = trackRef.current;
    if (mine > before.current && el) el.scrollLeft = (mine - 1) * el.clientWidth;
    before.current = mine;
  }, [mine]);

  // A delete shrinks the array out from under the current scroll position —
  // clamp back onto the nearest surviving photo, or close once none are left.
  useEffect(() => {
    if (photos.length === 0) {
      onClose();
      return;
    }
    setIndex((i) => {
      const clamped = Math.min(i, photos.length - 1);
      const el = trackRef.current;
      if (clamped !== i && el) el.scrollLeft = clamped * el.clientWidth;
      return clamped;
    });
  }, [photos.length, onClose]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
      const el = trackRef.current;
      if (!step || !el) return;
      e.preventDefault();
      el.scrollLeft = (carouselIndex(el.scrollLeft, el.clientWidth, el.children.length) + step) * el.clientWidth;
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  useBack(photos.length > 0, onClose);

  if (photos.length === 0) return null;
  const current = photos[Math.max(0, Math.min(index, photos.length - 1))];

  // Portal to <body> — a `fixed` element still gets scoped to the nearest
  // transformed/filtered ancestor's box instead of the real viewport, and
  // this is opened from deep inside animated, draggable sheets.
  return createPortal(
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={name ? `Photos of ${name}` : "Photos"}
      tabIndex={-1}
      className="mode-in fixed inset-0 z-[70] outline-none"
      style={{ background: "var(--deck-bg)" }}
    >
      <div
        ref={trackRef}
        onScroll={(e) => {
          // Clamped both ways: iOS reports a negative scrollLeft while
          // rubber-banding past the first photo, which made this -1 and
          // `current` undefined — a crash on render.
          const el = e.currentTarget;
          if (!el.clientWidth) return;
          setIndex(carouselIndex(el.scrollLeft, el.clientWidth, photos.length));
        }}
        className="scroll-quiet flex h-full w-full snap-x snap-mandatory overflow-x-auto"
      >
        {photos.map((ph, i) => (
          <div key={ph.id} className="relative grid h-full w-full shrink-0 snap-center grid-cols-[minmax(0,1fr)] grid-rows-[minmax(0,1fr)] place-items-center overflow-hidden sm:px-20 sm:py-20" onClick={onClose}>
            {/* Only this photo and its neighbours are decoded: ten at once is
                too much memory for an older phone. */}
            {Math.abs(i - index) <= 1 && (
              <>
                <PhotoBackdrop src={ph.dataUrl} />
                <img
                  src={ph.dataUrl}
                  alt=""
                  draggable={false}
                  className="relative max-h-full max-w-full object-contain"
                  onClick={(e) => e.stopPropagation()}
                />
              </>
            )}
          </div>
        ))}
      </div>

      {/* top: close · where you are · delete */}
      <div className="pointer-events-none fixed inset-x-0 top-0 flex items-center gap-4 px-4 pt-[max(0.9rem,env(safe-area-inset-top))]">
        <button
          onClick={onClose}
          aria-label="Close"
          className="press pointer-events-auto grid h-11 w-11 shrink-0 place-items-center rounded-full"
          style={GLASS_CIRCLE}
        >
          <X size={16} strokeWidth={2.25} />
        </button>
        <div className="flex flex-1 gap-1.5">
          {photos.length > 1 &&
            photos.map((ph, i) => (
              <span
                key={ph.id}
                className="h-[3px] flex-1 rounded-full"
                style={{
                  background: i === index ? "rgba(255,255,255,0.95)" : "rgba(255,255,255,0.28)",
                  transition: "background 0.2s ease",
                }}
              />
            ))}
        </div>
        {onDelete && current.source === "mine" ? (
          <button
            onClick={() => { if (window.confirm("Delete this photo? This can’t be undone.")) onDelete(current.id); }}
            aria-label="Delete photo"
            className="press pointer-events-auto grid h-11 w-11 shrink-0 place-items-center rounded-full"
            style={GLASS_CIRCLE}
          >
            <Trash2 size={16} strokeWidth={2.25} />
          </button>
        ) : (
          <span className="h-11 w-11 shrink-0" />
        )}
      </div>

      {/* foot: whose photo this is */}
      <div
        className="pointer-events-none fixed inset-x-0 bottom-0 px-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] pt-16"
        style={{ background: "linear-gradient(0deg, rgba(6,7,10,0.84), rgba(6,7,10,0))" }}
      >
        {add?.error && <p role="alert" className="mb-2 text-[13px]" style={{ color: "#fff" }}>{add.error}</p>}
        <div className="flex items-end gap-3">
          <div className="min-w-0 flex-1">
            {name && (
              <p className="text-[24px] leading-[1.05] tracking-[-0.005em]" style={{ fontFamily: "var(--font-serif)", color: "#fff" }}>
                {name}
              </p>
            )}
            <p className="mt-1 text-[12px]" style={{ fontFamily: "var(--font-mono)", color: "rgba(255,255,255,0.62)" }}>
              {photos.length > 1 ? `${index + 1} of ${photos.length} · ` : ""}
              {current.source === "google" ? (
                <span className="pointer-events-auto"><GooglePhotoCredit authors={googleAuthors} /></span>
              ) : relativeDate(current.createdAt)}
            </p>
            {placeId && canPublishVisitPhoto(current) && <VisitPhotoSwitch placeId={placeId} photo={current} />}
          </div>
          {add && (
            <button
              type="button"
              onClick={add.pick}
              disabled={add.busy}
              className="press pointer-events-auto inline-flex shrink-0 h-11 items-center gap-1.5 px-3.5 text-[13px] font-semibold"
              style={{ ...INK_PILL, color: "#fff" }}
            >
              <ImagePlus size={15} strokeWidth={2.25} /> {add.busy ? "Adding…" : "Add photos"}
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}

function VisitPhotoSwitch({ placeId, photo }: { placeId: string; photo: Photo }) {
  const isOwner = useIsSiteOwner();
  if (!isOwner) return null;
  const checked = photo.publicOnMap === true;
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => setVisitPhotoPublic(placeId, photo.id, !checked)}
      className="press pointer-events-auto mt-2 px-3 py-1.5 text-[12px]"
      style={checked ? litPill("var(--accent)") : INK_PILL}
    >
      Show on public map
    </button>
  );
}

const GLASS_CIRCLE = {
  background: "rgba(10,11,16,0.55)",
  color: "#fff",
  backdropFilter: "blur(14px)",
  WebkitBackdropFilter: "blur(14px)",
} as const;
