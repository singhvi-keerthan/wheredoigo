"use client";

import { useEffect, useRef, useState } from "react";
import { checkOpenNow, OPEN_NOW_LIMIT, OPEN_NOW_TTL_MS } from "@/lib/openNow";

type Checked = Awaited<ReturnType<typeof checkOpenNow>>;

export function useOpenNow() {
  const version = useRef(0);
  const [state, setState] = useState<{ checked: Checked | null; now: number; checking: boolean }>({
    checked: null, now: 0, checking: false,
  });
  const check = (places: Parameters<typeof checkOpenNow>[0] | null) => {
    const run = ++version.current;
    setState({ checked: null, now: Date.now(), checking: places !== null });
    if (places) void checkOpenNow(places).then((checked) => {
      if (run === version.current) setState({ checked, now: Date.now(), checking: false });
    });
  };

  useEffect(() => {
    if (!state.checked) return;
    const deadlines = state.checked.flatMap(({ hours }) => hours && hours.expiresAt > state.now ? [hours.expiresAt] : []);
    const delay = deadlines.length ? Math.min(...deadlines) - Date.now() : OPEN_NOW_TTL_MS;
    const timer = setTimeout(() => {
      setState((current) => current === state ? {
        ...state,
        checked: deadlines.length && deadlines.some((expiresAt) => expiresAt > Date.now()) ? state.checked : null,
        now: Date.now(),
      } : current);
    }, Math.max(0, delay));
    return () => clearTimeout(timer);
  }, [state]);

  let label = "Apply Open now to check hours";
  if (state.checking) label = "Checking hours…";
  else if (state.checked) {
    const total = state.checked.length;
    const confirmed = state.checked.filter(({ hours }) => hours && hours.expiresAt > state.now).length;
    if (confirmed === 0) label = "Couldn’t check hours";
    else if (confirmed < total) label = `Checked hours for ${confirmed} of ${total} places`;
    else label = total < OPEN_NOW_LIMIT ? "Hours checked" : `Checked the ${OPEN_NOW_LIMIT} best matches`;
  }
  return { check, ...state, label };
}
