"use client";

import { useEffect, useEffectEvent } from "react";
import { pushBack } from "@/lib/backStack";

// While `open`, the phone's Back calls `close` instead of leaving the app.
export function useBack(open: boolean, close: () => void) {
  const onBack = useEffectEvent(close);
  useEffect(() => {
    if (open) return pushBack(() => onBack());
  }, [open]);
}
