"use client";

import SharePlaceButton from "./SharePlaceButton";

import { useState } from "react";
import Image from "next/image";
import { Star, Navigation, X, MapPin, MapPinOff } from "lucide-react";
import type { Place } from "@/lib/types";
import { leadPrice, leadRating, directionsUrl, photosSorted } from "@/lib/format";
import { PoweredBySwiggy } from "./PoweredBySwiggy";
import PhotoViewer from "./PhotoViewer";
import { googlePhoto, GooglePhotoCredit, GooglePlaceInfo, useGooglePlace } from "./GooglePlaceInfo";
import { useSheetDrag } from "./useSheetDrag";
import { StateDisc, StateLine, IgDot, WHITE_ACTION, INK_PILL, TAG_CHIP } from "./placeChrome";

// The share view's card — PlaceCard with every write removed, and nothing
// behind it. This is a separate component rather than a `readOnly` flag on
// PlaceCard on purpose: PlaceCard reaches straight into the store (addPhoto,
// addVisit, toggleNeverAgain, removePhoto), so a flag would mean every future
// affordance had to remember to check it, and one that forgot would let a
// stranger write to the library. This file imports no store function at all,
// which makes that class of mistake impossible instead of merely unlikely.
//
// Same information, same layout: identity, state, your score, what you spent,
// tags, photos, the reel, directions. What it drops is the tap-through — there
// is no detail sheet on /go, because the notes and the visit timeline that
// live there are the half of the record that stays private.
export default function PublicPlaceCard({ place, onClose }: { place: Place; onClose: () => void }) {
  const rating = leadRating(place);
  const price = leadPrice(place);
  const { google, ready } = useGooglePlace(place.googlePlaceId);
  const photos = photosSorted(place);
  const referencePhoto = googlePhoto(google);
  if (referencePhoto) photos.push(referencePhoto);
  const [viewerIndex, setViewerIndex] = useState<number | null>(null);
  const { sheetRef, handleProps } = useSheetDrag(onClose);

  if (!ready) return null;

  return (
    <div
      ref={sheetRef}
      className="animate-rise scroll-quiet relative max-h-[92dvh] overflow-y-auto px-5 pb-[max(1rem,env(safe-area-inset-bottom))] pt-2"
      style={{
        background: "var(--bg-raised)",
        boxShadow: "0 -6px 28px rgba(0, 0, 0, 0.2)",
        borderTopLeftRadius: "var(--radius-lg)",
        borderTopRightRadius: "var(--radius-lg)",
      }}
    >
      <div {...handleProps} className="flex cursor-grab touch-none justify-center pb-3 pt-0.5">
        <span className="h-[5px] w-10 rounded-full" style={{ background: "var(--ink-line)" }} />
      </div>
      <button
        onClick={onClose}
        aria-label="Close"
        className="press absolute right-4 top-3 z-10 grid h-8 w-8 place-items-center rounded-full"
        style={{ background: "rgba(255,255,255,0.07)", color: "var(--text-secondary)" }}
      >
        <X size={14} strokeWidth={2.25} />
      </button>

      <div className="sm:flex sm:gap-6 sm:pr-12">
        <div className="min-w-0 sm:flex-1">
          {/* a plain block here, not a button: nothing opens */}
          <div className="flex items-start gap-3.5 pr-9 sm:pr-0">
            <StateDisc place={place} size={46} />
            <div className="min-w-0 flex-1">
              <StateLine place={place} />
              <h2
                className="mt-0.5 line-clamp-2 text-[25px] leading-[1.04] tracking-[-0.005em]"
                style={{ fontFamily: "var(--font-serif)", color: "var(--text-primary)" }}
              >
                {place.name}
              </h2>
              {/* Wraps: what he paid is half the reason to send this link. */}
              <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12.5px]" style={{ fontFamily: "var(--font-mono)" }}>
                {rating.value != null && (
                  <span className="inline-flex items-center gap-1" style={{ color: "var(--star)" }}>
                    <Star size={11} strokeWidth={0} fill="currentColor" />
                    {rating.value.toFixed(1)}
                    {/* his rating, not the reader's */}
                    <span style={{ color: "var(--text-secondary)" }}>keerthan</span>
                  </span>
                )}
                {price.mine && <span style={{ color: "var(--text-primary)" }}>{price.label}</span>}
                {/* The person opening a shared link has no other way to know the
                    pin is a guess: they'd just follow Directions to a junction. */}
                {(place.area || place.approxLocation) && (
                  <span className="inline-flex items-center gap-1" style={{ color: "var(--text-secondary)" }}>
                    {place.approxLocation ? <MapPinOff size={11} strokeWidth={2} /> : <MapPin size={11} strokeWidth={2} />}
                    {place.area || "Location unknown"}
                    {place.approxLocation && place.area ? " · approx." : ""}
                  </span>
                )}
                {place.swiggyRating != null && (
                  <span style={{ color: "var(--text-secondary)" }}>Swiggy · ★ {place.swiggyRating.toFixed(1)}</span>
                )}
              </div>
            </div>
          </div>

          {place.tags.length > 0 && (
            <div className="mt-3 flex flex-wrap gap-1.5">
              {place.tags.slice(0, 8).map((t) => (
                <span key={t.namespace + t.value} className="px-2.5 py-[4px] text-[11.5px]" style={TAG_CHIP}>
                  {t.value}
                </span>
              ))}
            </div>
          )}

          {/* Swiggy credit: this card shows Swiggy MCP data */}
          {place.source === "swiggy" && <PoweredBySwiggy className="mt-3" />}
          <GooglePlaceInfo google={google} className="mt-3 hidden sm:block" />
        </div>

        {/* photos: the picture is what someone opens this for. One fills the
            width; several are a strip. View only, no add, no delete. */}
        {photos.length > 0 && (
          <div className={`mt-3.5 flex gap-2 sm:mt-0 sm:w-[340px] sm:shrink-0 ${photos.length > 1 ? "scroll-quiet -mx-5 overflow-x-auto px-5 sm:mx-0 sm:px-0" : ""}`}>
            {photos.map((ph, i) => (
              <div
                key={ph.id}
                className={`relative h-[172px] overflow-hidden ${photos.length > 1 ? "w-[230px] shrink-0" : "w-full"}`}
                style={{ borderRadius: "var(--radius)", background: "var(--bg-elevated)" }}
              >
                <button onClick={() => setViewerIndex(i)} aria-label="View photo" className="absolute inset-0">
                  <Image src={ph.dataUrl} alt="" fill unoptimized className="object-cover" />
                </button>
                {ph.source === "google" && (
                  <p
                    className="pointer-events-none absolute inset-x-0 bottom-0 truncate px-3 pb-2 pt-7 leading-tight [&_a]:pointer-events-auto"
                    style={{ color: "#fff", background: "linear-gradient(0deg, rgba(0,0,0,0.72), rgba(0,0,0,0))" }}
                  >
                    <GooglePhotoCredit authors={google?.details?.photoAuthors} />
                  </p>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      <GooglePlaceInfo google={google} className="mt-3.5 sm:hidden" />

      {/* one row: the thing to press, then the rest */}
      <div className="mt-4 flex items-center gap-2 sm:max-w-[460px]">
        <a
          href={directionsUrl(place)}
          target="_blank"
          rel="noreferrer"
          className="press flex h-12 min-w-0 flex-1 items-center justify-center gap-2 text-[14px] font-bold"
          style={WHITE_ACTION}
        >
          <Navigation size={15} strokeWidth={2.5} fill="currentColor" />
          Directions
        </a>
        {place.reelUrl && (
          <a
            href={place.reelUrl}
            target="_blank"
            rel="noreferrer"
            className="press flex h-12 shrink-0 items-center gap-2 px-4 text-[13.5px] font-semibold"
            style={INK_PILL}
          >
            <IgDot size={20} /> Watch reel
          </a>
        )}
        <SharePlaceButton key={place.id} place={place} publicMap />
      </div>

      {viewerIndex !== null && (
        <PhotoViewer googleAuthors={google?.details?.photoAuthors} photos={photos} startIndex={viewerIndex} onClose={() => setViewerIndex(null)} />
      )}
    </div>
  );
}
