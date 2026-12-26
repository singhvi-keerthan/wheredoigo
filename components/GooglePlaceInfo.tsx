"use client";

import { useEffect, useState } from "react";
import { COVER_WAIT_MS } from "@/lib/covers";
import { priceSigns } from "@/lib/format";
import type { GooglePhotoAuthor } from "@/lib/google";
import { loadGooglePlace, type OpenedGooglePlace } from "@/lib/places";
import type { Photo } from "@/lib/types";

// Wait, then show: a card or page opens once Google's photo and details are in
// hand, so nothing arrives under it and moves it. The wait is bounded, and an
// answer that comes after it is left for the next opening.
export function useGooglePlace(id: string | null | undefined) {
  const [settled, setSettled] = useState<{ id: string; result?: OpenedGooglePlace } | null>(null);
  useEffect(() => {
    if (!id) return;
    let waiting = true;
    const settle = (result?: OpenedGooglePlace) => {
      if (!waiting) return;
      waiting = false;
      clearTimeout(timer);
      setSettled({ id, result });
    };
    const timer = setTimeout(settle, COVER_WAIT_MS);
    void loadGooglePlace(id).then(settle);
    // Moving to another place forgets this one, so coming back waits again.
    return () => { waiting = false; clearTimeout(timer); setSettled(null); };
  }, [id]);
  const current = settled?.id === id ? settled : null;
  return { google: current?.result, ready: !id || !!current };
}

export function googlePhoto(google: OpenedGooglePlace | undefined): Photo | null {
  if (!google?.photo || !google.details?.photoName) return null;
  return {
    id: google.details.photoName, source: "google", scope: "place",
    visitId: null, createdAt: "", dataUrl: google.photo,
  };
}

export function GooglePhotoCredit({ authors }: { authors: GooglePhotoAuthor[] | undefined }) {
  return (
    <span className="text-[11px]">
      Google Maps
      {authors?.map((author) => (
        <span key={author.url + author.name}>
          {" · "}<a href={author.url} target="_blank" rel="noreferrer" className="underline">{author.name}</a>
        </span>
      ))}
    </span>
  );
}

export function GooglePlaceInfo({ google, className = "" }: { google: OpenedGooglePlace | undefined; className?: string }) {
  const details = google?.details;
  const rating = details?.googleRating;
  const count = details?.googleReviewCount;
  const price = details?.googlePriceLevel;
  const hours = details?.hoursText ?? [];
  if (!google?.limited && !details?.summary && !hours.length && rating == null && price == null) return null;

  return (
    <div className={className} style={{ color: "var(--text-secondary)" }}>
      <p className="text-[12px]" style={{ fontFamily: "var(--font-mono)" }}>
        Google Maps
        {rating != null && ` · ★ ${rating.toFixed(1)}`}
        {rating != null && count != null && ` (${count.toLocaleString("en-IN")})`}
        {price != null && ` · ${priceSigns(price)}`}
        {google?.limited && " · Limit reached"}
      </p>
      {details?.summary && <p className="mt-1.5 text-[14px] leading-relaxed">{details.summary}</p>}
      {hours.length > 0 && (
        <ul className="mt-1.5 text-[12px]" style={{ fontFamily: "var(--font-mono)" }}>
          {hours.map((line) => <li key={line}>{line}</li>)}
        </ul>
      )}
    </div>
  );
}
