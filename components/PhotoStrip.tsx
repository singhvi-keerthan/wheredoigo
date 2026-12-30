"use client";

import { useEffect, useRef, useState } from "react";
import { ImagePlus } from "lucide-react";
import type { Photo } from "@/lib/types";
import type { GooglePhotoAuthor } from "@/lib/google";
import { addPhoto } from "@/lib/store";
import { storedAccount } from "@/lib/libraryStorage";
import { resizeImage } from "@/lib/image";
import { GooglePhotoCredit } from "./GooglePlaceInfo";
import { INK_PILL } from "./placeChrome";

// Pick photos for a place. The phone's own picker offers the camera and the
// library. Files are resized one at a time (low peak memory); one that can't be
// read is reported, never dropped in silence.
export function useAddPhotos(placeId: string | undefined) {
  const ref = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const onChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = "";
    if (!files.length || !placeId) return;
    setBusy(true);
    setError("");
    // Resizing takes a moment. If someone signs in as another account meanwhile,
    // the rest stay out of that account.
    const account = storedAccount();
    let bad = 0;
    for (const file of files) {
      try {
        const dataUrl = await resizeImage(file);
        if (storedAccount() !== account) {
          setError("The account changed, so the remaining photos weren’t added.");
          break;
        }
        addPhoto(placeId, { dataUrl, source: "mine", scope: "place", visitId: null });
      } catch {
        bad += 1;
        setError(`${bad === 1 ? "One photo" : `${bad} photos`} couldn’t be read. Try another copy.`);
      }
    }
    setBusy(false);
  };
  return {
    pick: () => ref.current?.click(),
    busy,
    error,
    input: <input ref={ref} type="file" accept="image/*" multiple hidden onChange={onChange} />,
  };
}

export type AddPhotos = ReturnType<typeof useAddPhotos>;

// A place's photos, each at its own shape. Phones take tall photos and wide
// ones, so nothing here has one fixed frame: several photos share a height and
// keep their own widths; a single one is shown whole over a blurred copy of
// itself. With `add`, the button stays put while the photos scroll under it.
export default function PhotoStrip({
  photos,
  googleAuthors,
  size,
  onOpen,
  add,
}: {
  photos: Photo[];
  googleAuthors?: GooglePhotoAuthor[];
  size: "card" | "page";
  onOpen: (index: number) => void;
  add?: AddPhotos;
}) {
  const track = useRef<HTMLDivElement>(null);
  const mine = photos.filter((ph) => ph.source === "mine").length;
  const before = useRef(mine);
  // A photo you just added is the one you want to see.
  useEffect(() => {
    const el = track.current;
    if (mine > before.current && el) {
      const tile = el.children[mine - 1] as HTMLElement | undefined;
      // Sideways only: the page stays where you are reading.
      if (tile) el.scrollLeft = tile.offsetLeft - (el.clientWidth - tile.offsetWidth) / 2;
    }
    before.current = mine;
  }, [mine]);

  const height = size === "page" ? "h-[264px] sm:h-[340px]" : "h-[172px]";
  const one = photos.length === 1;
  const label = add?.busy ? "Adding…" : photos.length ? "Add photos" : "Add photos of this place";

  return (
    <div>
      {photos.length > 0 ? (
        <div className="relative">
          <div ref={track} className={one ? "" : "scroll-quiet -mx-5 flex gap-2 overflow-x-auto px-5"}>
            {photos.map((ph, i) => (
              <div
                key={ph.id}
                className={`relative overflow-hidden ${height} ${one ? "w-full" : `min-w-[96px] max-w-[calc(100vw-40px)] shrink-0 ${size === "page" ? "sm:max-w-[580px]" : "sm:max-w-[300px]"}`}`}
                style={{ borderRadius: "var(--radius)", background: "var(--bg-elevated)" }}
              >
                {one && <PhotoBackdrop src={ph.dataUrl} />}
                <button onClick={() => onOpen(i)} aria-label="View photo" className="relative block h-full w-full">
                  <img
                    src={ph.dataUrl}
                    alt=""
                    draggable={false}
                    className={one ? "h-full w-full object-contain" : "mx-auto h-full w-auto max-w-full object-contain"}
                  />
                </button>
                {ph.source === "google" && (
                  <p
                    className="pointer-events-none absolute inset-x-0 bottom-0 px-3 pb-1.5 pt-6 leading-tight break-words text-white [&_a]:pointer-events-auto"
                    style={{ background: "linear-gradient(0deg, rgba(0,0,0,0.65), transparent)" }}
                  >
                    <GooglePhotoCredit authors={googleAuthors} />
                  </p>
                )}
              </div>
            ))}
          </div>
          {add && (
            <button
              onClick={add.pick}
              disabled={add.busy}
              className="press absolute right-2.5 top-2.5 inline-flex h-11 items-center gap-1.5 px-3.5 text-[13px] font-semibold"
              style={{ ...INK_PILL, background: "rgba(10,11,16,0.78)", color: "#fff", backdropFilter: "blur(14px)", WebkitBackdropFilter: "blur(14px)" }}
            >
              <ImagePlus size={15} strokeWidth={2.25} /> {label}
            </button>
          )}
        </div>
      ) : add ? (
        <button
          onClick={add.pick}
          disabled={add.busy}
          className="press flex h-14 w-full items-center justify-center gap-2 text-[14px] font-semibold"
          style={{ borderRadius: "var(--radius)", border: "1px dashed var(--border-strong)", color: "var(--text-primary)" }}
        >
          <ImagePlus size={17} strokeWidth={2} /> {label}
        </button>
      ) : null}
      {add?.error && (
        <p role="alert" className="mt-1.5 text-[12.5px]" style={{ color: "var(--text-secondary)" }}>
          {add.error}
        </p>
      )}
      {add?.input}
    </div>
  );
}

// The same photo, blurred and dimmed, behind a photo that doesn't fill its space.
export function PhotoBackdrop({ src }: { src: string }) {
  return (
    <img
      src={src}
      alt=""
      aria-hidden
      decoding="async"
      draggable={false}
      className="pointer-events-none absolute inset-0 h-full w-full object-cover"
      style={{ filter: "blur(28px) brightness(0.5)", transform: "scale(1.2)" }}
    />
  );
}
