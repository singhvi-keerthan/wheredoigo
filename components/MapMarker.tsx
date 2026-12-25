"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useMap } from "@vis.gl/react-google-maps";

// React content pinned to a coordinate on the Google map.
//
// Built on OverlayView rather than Google's AdvancedMarker because that one
// needs a cloud map ID, and a map with an ID ignores the in-code `styles` that
// give this app its paper look (components/mapStyle.ts).
export default function MapMarker({
  lat,
  lng,
  anchor,
  zIndex,
  interactive = true,
  children,
}: {
  lat: number;
  lng: number;
  anchor: "bottom" | "center";
  zIndex: number;
  interactive?: boolean;
  children: ReactNode;
}) {
  const map = useMap();
  const el = useRef<HTMLDivElement | null>(null);
  const at = useRef({ lat, lng });
  const overlayRef = useRef<google.maps.OverlayView | null>(null);
  const [host, setHost] = useState<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!map) return;
    const node = document.createElement("div");
    el.current = node;
    node.className = "map-marker";
    node.style.position = "absolute";
    const overlay = new google.maps.OverlayView();
    overlayRef.current = overlay;
    overlay.onAdd = () => {
      overlay.getPanes()?.overlayMouseTarget.appendChild(node);
      setHost(node);
      // A tap on a pin is the pin's, not the map's (which would deselect it).
      // Drags still reach the map, so a pan can start on top of a pin.
      if (interactive) google.maps.OverlayView.preventMapHitsFrom(node);
    };
    overlay.draw = () => {
      const px = overlay.getProjection()?.fromLatLngToDivPixel(new google.maps.LatLng(at.current));
      if (!px) return;
      node.style.left = `${px.x}px`;
      node.style.top = `${px.y}px`;
    };
    overlay.onRemove = () => {
      node.remove();
      setHost(null);
    };
    overlay.setMap(map);
    return () => overlay.setMap(null);
  }, [map, interactive]);

  // Move in place. Rebuilding the overlay instead would remount its content,
  // restarting the avatar's animation on every GPS fix.
  useEffect(() => {
    at.current = { lat, lng };
    if (host) overlayRef.current?.draw();
  }, [host, lat, lng]);

  useEffect(() => {
    const node = el.current;
    if (!host || !node) return;
    node.style.zIndex = String(zIndex);
    node.style.pointerEvents = interactive ? "auto" : "none";
    node.style.transform = anchor === "bottom" ? "translate(-50%, -100%)" : "translate(-50%, -50%)";
  }, [host, anchor, zIndex, interactive]);

  return host ? createPortal(children, host) : null;
}
