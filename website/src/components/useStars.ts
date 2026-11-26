import { useEffect, useState } from "react";

const CACHE_TTL = 1000 * 60 * 15;

type StarState =
  | { kind: "loading" | "unavailable" }
  | { kind: "live" | "cached"; count: number };

function validCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function useStarCount(repo: string): StarState {
  const [state, setState] = useState<StarState>({ kind: "loading" });

  useEffect(() => {
    const key = `chorux.stars:${repo.toLowerCase()}`;
    const controller = new AbortController();
    let cached: { count: number; at: number } | undefined;

    try {
      const data = JSON.parse(localStorage.getItem(key) ?? "null");
      if (validCount(data?.count) && Number.isFinite(data.at)) cached = data;
    } catch {
      // Browser storage is optional.
    }

    if (cached && Date.now() - cached.at < CACHE_TTL) {
      setState({ kind: "cached", count: cached.count });
      return;
    }

    if (cached) setState({ kind: "cached", count: cached.count });
    const timeout = setTimeout(() => controller.abort(), 5000);
    let active = true;

    fetch(`https://api.github.com/repos/${repo}`, {
      signal: controller.signal,
      headers: { Accept: "application/vnd.github+json" },
    })
      .then(async (response) => {
        if (!response.ok) throw new Error(`GitHub API: ${response.status}`);
        const { stargazers_count: count, full_name: name } = await response.json();
        if (!validCount(count) || name?.toLowerCase() !== repo.toLowerCase()) throw new Error("Invalid repository data");
        if (!active) return;
        setState({ kind: "live", count });
        try {
          localStorage.setItem(key, JSON.stringify({ count, at: Date.now() }));
        } catch {
          // The live value still renders without storage.
        }
      })
      .catch(() => {
        if (active && !cached) setState({ kind: "unavailable" });
      })
      .finally(() => clearTimeout(timeout));

    return () => {
      active = false;
      clearTimeout(timeout);
      controller.abort();
    };
  }, [repo]);

  return state;
}
