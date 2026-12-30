"use client";

import { Fragment, useEffect, useState } from "react";
import { ChevronDown, Clock } from "lucide-react";
import { COVER_WAIT_MS } from "@/lib/covers";
import { priceSigns, weekHours } from "@/lib/format";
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
      <p className="text-[13px]">
        {rating != null && <span style={{ color: "var(--text-primary)" }}>★ {rating.toFixed(1)}</span>}
        {rating != null && count != null && ` (${count.toLocaleString("en-IN")})`}
        {rating != null && " on "}Google Maps
        {price != null && ` · ${priceSigns(price)}`}
        {google?.limited && " · Limit reached"}
      </p>
      {hours.length > 0 && <Hours lines={hours} />}
      {details?.summary && <p className="mt-1.5 text-[14px] leading-relaxed">{details.summary}</p>}
    </div>
  );
}

// One line, not a timetable. The same hours all week say so; otherwise today's
// are on the line and the rest of the week is a tap away.
function Hours({ lines }: { lines: string[] }) {
  const { daily, today, week } = weekHours(lines, new Date().getDay());
  if (daily) return <p className="mt-1 flex items-center gap-1.5 text-[13px]"><Clock size={13} strokeWidth={2} /> {daily}</p>;
  return (
    <details className="group mt-1 text-[13px]">
      <summary className="-my-1 flex w-fit cursor-pointer list-none items-center gap-1.5 py-2 [&::-webkit-details-marker]:hidden">
        <Clock size={13} strokeWidth={2} /> {today ?? "Opening hours"}
        <ChevronDown size={14} strokeWidth={2} className="transition-transform group-open:rotate-180" />
      </summary>
      <dl className="mt-1 grid w-fit grid-cols-[auto_auto] gap-x-5 gap-y-1 pl-5">
        {week.map(({ days, hours }) => (
          <Fragment key={days}><dt>{days}</dt><dd>{hours}</dd></Fragment>
        ))}
      </dl>
    </details>
  );
}
