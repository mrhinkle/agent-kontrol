"use client";

import { useEffect, useState } from "react";
import type { FleetResponse } from "@/lib/types";

// Schedule only after the previous request settles. A slow response must
// never replace a newer snapshot. Keep the last successful read on errors.
export function useFleetSnapshot<T>(url: string, interval: number) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    let next: ReturnType<typeof setTimeout>;
    let current: AbortController;
    async function load() {
      current = new AbortController();
      const timeout = setTimeout(() => current.abort(), 15_000);
      try {
        const res = await fetch(url, { cache: "no-store", signal: current.signal });
        if (!res.ok) throw new Error("HTTP " + res.status);
        const body: T = await res.json();
        if (alive) {
          setData(body);
          setError(null);
        }
      } catch {
        if (alive) setError(current.signal.aborted ? "Request timed out" : "Refresh failed");
      } finally {
        clearTimeout(timeout);
        if (alive) next = setTimeout(load, interval);
      }
    }
    load();
    return () => {
      alive = false;
      current.abort();
      clearTimeout(next);
    };
  }, [url, interval]);
  return { data, error };
}

export function useFleet() {
  return useFleetSnapshot<FleetResponse>("/api/fleet", 7000);
}
