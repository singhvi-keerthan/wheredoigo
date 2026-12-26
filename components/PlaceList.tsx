"use client";

import { displayState, type Place } from "@/lib/types";
import { stateMeta } from "@/lib/format";
import { MAP_BACKGROUND } from "./mapStyle";
import PlaceGlyph from "./PlaceGlyph";

// Stands in for the map when Google's can't be drawn. The app's controls are
// drawn to float over a map; with none behind them they looked adrift, so here
// the places are one connected list and the bottom controls sit in a bar.
// `data-place-list` is what turns the controls solid (app/globals.css).
export default function PlaceList({ places, onSelect }: { places: Place[]; onSelect: (id: string) => void }) {
  const sorted = [...places].sort((a, b) => a.name.localeCompare(b.name));
  return (
    <div data-place-list className="absolute inset-0 pt-[calc(5.5rem+env(safe-area-inset-top))]" style={{ background: MAP_BACKGROUND }}>
      <div className="scroll-quiet h-full overflow-y-auto pt-2">
        <div className="mx-auto max-w-[640px] pb-56">
          <p className="px-5 pb-2 text-[13px]" style={{ color: "#5b5d63" }}>
            The map isn’t available right now{sorted.length ? ", so here’s a list." : ", and there’s nothing to list here."}
          </p>
          {sorted.length > 0 && (
            <ul style={{ background: "#fff", borderBlock: "1px solid #e2e2dc" }}>
              {sorted.map((p, i) => {
                const meta = stateMeta(p);
                return (
                  <li key={p.id}>
                    <button onClick={() => onSelect(p.id)} className="flex w-full items-center gap-3 pl-5 text-left active:bg-black/5">
                      <span
                        className="grid h-9 w-9 shrink-0 place-items-center rounded-[10px] text-white"
                        style={{ background: meta.color }}
                      >
                        <PlaceGlyph place={p} size={18} strokeWidth={2} />
                      </span>
                      <span
                        className="flex min-w-0 flex-1 items-center gap-3 py-3 pr-5"
                        style={i ? { borderTop: "1px solid #ecece7" } : undefined}
                      >
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-[15.5px] font-semibold" style={{ color: "#17181b" }}>{p.name}</span>
                          {p.area && <span className="block truncate text-[13px]" style={{ color: "#5b5d63" }}>{p.area}</span>}
                        </span>
                        <span className="shrink-0 text-[12.5px]" style={{ color: "#5b5d63" }}>
                          {displayState(p) === "visited" ? "Been" : meta.label}
                        </span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
        <div
          className="pointer-events-none fixed inset-x-0 bottom-0"
          style={{
            height: "calc(118px + max(18px, env(safe-area-inset-bottom)))",
            background: "#fff",
            borderTop: "1px solid #e2e2dc",
          }}
        />
      </div>
    </div>
  );
}
