"use client";

import { useState } from "react";
import { Check, Plus } from "lucide-react";
import { fittingChips, type Tag, type TagNamespace } from "@/lib/types";
import { knownTag, labelOf } from "@/lib/filterVocab";

// One tag group: the chips that fit this kind of place, "More" for the rest, and
// an inline add. Shared by the visit form and the place page. Neutral, never a
// state or accent colour: a tag is not a state.
export default function TagChips({
  ns,
  tags,
  custom,
  compact = false,
  onToggle,
  onAdd,
}: {
  ns: TagNamespace;
  tags: Tag[];
  custom: string[];
  compact?: boolean;
  onToggle: (value: string) => void;
  onAdd: (value: string) => void;
}) {
  const on = tags.filter((t) => t.namespace === ns).map((t) => t.value);
  // Chips carried or touched since this opened stay put when switched off.
  const [kept, setKept] = useState(on);
  const [open, setOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const [val, setVal] = useState("");
  const { shown, more } = fittingChips(tags, ns, custom);
  const extra = kept.filter((v) => !shown.includes(v));
  const rest = more.filter((v) => !extra.includes(v));
  const values = [...shown, ...extra, ...(open ? rest : [])];

  const toggle = (value: string) => {
    if (!kept.includes(value)) setKept([...kept, value]);
    onToggle(value);
  };
  const commit = () => {
    const typed = val.trim();
    if (typed) {
      const known = knownTag(ns, typed);
      if (!known) onAdd(typed);
      else if (!on.includes(known)) toggle(known);
    }
    setVal("");
    setAdding(false);
  };

  const pad = compact ? "min-h-[36px] px-3 text-[12.5px]" : "min-h-[40px] px-3.5 text-[13.5px]";
  const quiet = {
    borderRadius: "var(--radius-chip)",
    border: "1px solid var(--border-strong)",
    color: "var(--text-secondary)",
  };
  return (
    <div className={`flex flex-wrap ${compact ? "gap-1.5" : "gap-2"}`}>
      {values.map((v) => {
        const lit = on.includes(v);
        return (
          <button
            key={v}
            onClick={() => toggle(v)}
            aria-pressed={lit}
            className={`press inline-flex items-center gap-1.5 font-medium transition-colors ${pad}`}
            style={{
              borderRadius: "var(--radius-chip)",
              background: lit ? "oklch(0.97 0 0)" : "rgba(255,255,255,0.07)",
              color: lit ? "oklch(0.16 0.006 260)" : "var(--text-secondary)",
            }}
          >
            {lit && <Check size={12} strokeWidth={3} />}
            {labelOf(v)}
          </button>
        );
      })}
      {rest.length > 0 && (
        <button
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
          className={`press font-semibold ${pad}`}
          style={quiet}
        >
          {open ? "Less" : "More"}
        </button>
      )}
      {adding ? (
        <input
          autoFocus
          value={val}
          onChange={(e) => setVal(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              commit();
            }
            if (e.key === "Escape") {
              e.stopPropagation();
              setVal("");
              setAdding(false);
            }
          }}
          onBlur={commit}
          aria-label="New tag"
          placeholder="new tag"
          className={`outline-none ${pad}`}
          style={{ ...quiet, width: 118, background: "rgba(255,255,255,0.07)", color: "var(--text-primary)" }}
        />
      ) : (
        <button
          onClick={() => setAdding(true)}
          className={`press inline-flex items-center gap-1 font-semibold ${pad}`}
          style={quiet}
        >
          <Plus size={12} strokeWidth={2.5} /> Add
        </button>
      )}
    </div>
  );
}
