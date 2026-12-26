"use client";

import { useState } from "react";
import { Share2 } from "lucide-react";
import { sharePlace } from "@/lib/placeSharing";
import type { Place } from "@/lib/types";
import { INK_PILL } from "./placeChrome";

export default function SharePlaceButton({ place, publicMap }: { place: Pick<Place, "name" | "googlePlaceId">; publicMap?: boolean }) {
  const [label, setLabel] = useState("Share");
  if (!place.googlePlaceId) return null;

  const share = async () => {
    const result = await sharePlace(place, navigator, publicMap ? window.location.origin : undefined);
    setLabel(result === "copied" ? "Copied" : result === "failed" ? "Try again" : "Share");
  };
  return (
    <button type="button" onClick={share} aria-label={label === "Copied" ? "Link copied" : label}
      className="press flex h-12 shrink-0 flex-col items-center justify-center gap-0.5 px-2 text-[11px]"
      style={INK_PILL}>
      <Share2 size={17} /> <span aria-live="polite">{label}</span>
    </button>
  );
}
