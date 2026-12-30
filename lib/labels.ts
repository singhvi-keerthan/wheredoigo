// Human labels. The stored values stay kebab-case (they are the tag vocabulary
// on every saved place); only the chip text changes.
const LABELS: Record<string, string> = {
  "north-indian": "North Indian",
  "south-indian": "South Indian",
  "street-food": "Street food",
  "park-garden": "Park or garden",
  outdoor: "Outdoor seating",
  "fine-dining": "Fine dining",
  multicuisine: "Multi-cuisine",
  "pure-veg": "Pure veg",
  "veg-options": "Veg options",
  "live-music": "Live music",
  "vegan-options": "Vegan options",
  "reservation-needed": "Needs booking",
  "pet-friendly": "Pet friendly",
  "late-night": "Late night",
  groups: "Big groups",
  instagrammable: "Photogenic",
};

export function labelOf(value: string): string {
  if (LABELS[value]) return LABELS[value];
  const s = value.replace(/-/g, " ");
  return s.charAt(0).toUpperCase() + s.slice(1);
}
