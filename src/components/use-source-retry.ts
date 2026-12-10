import { useCallback, useEffect, useRef } from "react";
import { router, useFocusEffect } from "expo-router";
import { useSourceSessionRevision } from "../lib/app-state";
import type { SourceId } from "../lib/provider-info";

// Keep the original operation on its screen. Retry once only after a successful
// verification and return; backing out or leaving the screen never replays it.
export function useSourceRetry(retry: () => void, source?: SourceId | (() => SourceId)) {
  const sourceSessionRevision = useSourceSessionRevision();
  const operation = useRef(retry);
  const pending = useRef<number | null>(null);
  useEffect(() => { operation.current = retry; });
  useFocusEffect(useCallback(() => {
    const before = pending.current;
    pending.current = null;
    if (before !== null && sourceSessionRevision > before) operation.current();
  }, [sourceSessionRevision]));
  return () => {
    if (pending.current !== null) return;
    pending.current = sourceSessionRevision;
    const provider = typeof source === "function" ? source() : source;
    router.push(provider ? {pathname:"/verify-source",params:{source:provider}} : "/verify-source");
  };
}
