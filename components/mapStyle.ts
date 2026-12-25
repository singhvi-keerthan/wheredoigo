// The paper look: land lighter than the dark shell, soft water, quiet roads,
// crisp ink labels, and Google's own places hidden so ours are the only pins.
export const MAP_BACKGROUND = "#f3f3f0";

export const MAP_STYLES: google.maps.MapTypeStyle[] = [
  { elementType: "geometry", stylers: [{ color: MAP_BACKGROUND }] },
  { elementType: "labels.icon", stylers: [{ visibility: "off" }] },
  { elementType: "labels.text.fill", stylers: [{ color: "#55565a" }] },
  { elementType: "labels.text.stroke", stylers: [{ color: "#f7f7f5" }] },
  { featureType: "administrative", elementType: "geometry.stroke", stylers: [{ color: "#e6e6e1" }] },
  { featureType: "administrative.land_parcel", stylers: [{ visibility: "off" }] },
  { featureType: "poi", stylers: [{ visibility: "off" }] },
  { featureType: "transit", stylers: [{ visibility: "off" }] },
  { featureType: "road", elementType: "geometry", stylers: [{ color: "#d4d4ce" }] },
  { featureType: "road.local", elementType: "geometry", stylers: [{ color: "#e6e6e1" }] },
  { featureType: "water", elementType: "geometry", stylers: [{ color: "#dde5e7" }] },
];
