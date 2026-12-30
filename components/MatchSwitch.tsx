"use client";

// Two picks in one group: does a place need both, or will either do?
export default function MatchSwitch({
  group,
  count,
  mode,
  onPick,
}: {
  group: string;
  count: number;
  mode: "any" | "all";
  onPick: (mode: "any" | "all") => void;
}) {
  const options = [
    { mode: "any" as const, label: count > 2 ? "Any of these" : "Either" },
    { mode: "all" as const, label: count > 2 ? "All of these" : "Both" },
  ];
  return (
    <div
      role="group"
      aria-label={`${group}: how many must match`}
      className="flex"
      style={{ background: "var(--bg-elevated)", borderRadius: "var(--radius-chip)", border: "1px solid var(--border-strong)" }}
    >
      {options.map((o) => (
        <button
          key={o.mode}
          onClick={() => onPick(o.mode)}
          aria-pressed={mode === o.mode}
          className="press min-h-[34px] px-3.5 text-[12.5px] font-semibold"
          style={{
            borderRadius: "var(--radius-chip)",
            background: mode === o.mode ? "oklch(0.97 0 0)" : "transparent",
            color: mode === o.mode ? "oklch(0.16 0.006 260)" : "var(--text-secondary)",
          }}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}
