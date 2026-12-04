"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef } from "react";

const refreshMs = 2_000;
const limitMs = 20 * 60_000;

export function AutoRefresh({ active }: { active: boolean }) {
  const router = useRouter();
  const deadline = useRef<number | undefined>(undefined);

  useEffect(() => {
    if (!active) {
      deadline.current = undefined;
      return;
    }
    const end = (deadline.current ??= performance.now() + limitMs);
    const remaining = end - performance.now();
    if (remaining <= 0) return;

    let tick: number | undefined;
    const pause = () => window.clearInterval(tick);
    const syncVisibility = () => {
      pause();
      if (!document.hidden && performance.now() < end) {
        tick = window.setInterval(() => {
          if (performance.now() < end) router.refresh();
        }, refreshMs);
      }
    };
    syncVisibility();
    document.addEventListener("visibilitychange", syncVisibility);
    const stop = window.setTimeout(pause, remaining);
    return () => {
      document.removeEventListener("visibilitychange", syncVisibility);
      pause();
      window.clearTimeout(stop);
    };
  }, [active, router]);

  return null;
}
