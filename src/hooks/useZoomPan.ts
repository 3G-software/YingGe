import { useCallback, useEffect, useRef, useState } from "react";

/** screen_pos (relative to container) = (x, y) + content_pos * scale */
export interface Viewport {
  scale: number;
  x: number;
  y: number;
}

interface UseZoomPanOptions {
  minScale?: number;
  maxScale?: number;
  /** Margin kept around the content by fitToContent, in CSS pixels */
  padding?: number;
  /** Multiplier used by zoomIn / zoomOut */
  zoomStep?: number;
}

/**
 * Shared zoom/pan viewport for image viewers.
 * - Trackpad pinch (ctrlKey + wheel) zooms around the cursor
 * - Two-finger scroll pans
 * Attach `containerRef` to the clipping element and position the content
 * with `translate(view.x, view.y) scale(view.scale)` (origin 0 0), or draw
 * it on a canvas using `viewRef.current`.
 */
export function useZoomPan({
  minScale = 0.05,
  maxScale = 32,
  padding = 32,
  zoomStep = 1.25,
}: UseZoomPanOptions = {}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [view, setViewState] = useState<Viewport>({ scale: 1, x: 0, y: 0 });
  // Always-current copy for event handlers that must not see stale state
  const viewRef = useRef<Viewport>(view);

  const setView = useCallback((next: Viewport | ((v: Viewport) => Viewport)) => {
    const v = typeof next === "function" ? next(viewRef.current) : next;
    viewRef.current = v;
    setViewState(v);
  }, []);

  /** Zoom by `factor`, keeping the container-relative point (sx, sy) fixed */
  const zoomAt = useCallback(
    (factor: number, sx: number, sy: number) => {
      const v = viewRef.current;
      const scale = Math.max(minScale, Math.min(maxScale, v.scale * factor));
      if (scale === v.scale) return;
      const r = scale / v.scale;
      setView({ scale, x: sx - (sx - v.x) * r, y: sy - (sy - v.y) * r });
    },
    [minScale, maxScale, setView]
  );

  const zoomAtCenter = useCallback(
    (factor: number) => {
      const rect = containerRef.current?.getBoundingClientRect();
      if (rect) zoomAt(factor, rect.width / 2, rect.height / 2);
    },
    [zoomAt]
  );

  const zoomIn = useCallback(() => zoomAtCenter(zoomStep), [zoomAtCenter, zoomStep]);
  const zoomOut = useCallback(() => zoomAtCenter(1 / zoomStep), [zoomAtCenter, zoomStep]);

  /** Scale to fit the whole content inside the container (never above 100%) and center it */
  const fitToContent = useCallback(
    (contentWidth: number, contentHeight: number) => {
      const container = containerRef.current;
      if (!container || contentWidth <= 0 || contentHeight <= 0) return;
      const { width: cw, height: ch } = container.getBoundingClientRect();
      const scale = Math.min((cw - padding) / contentWidth, (ch - padding) / contentHeight, 1);
      setView({
        scale,
        x: (cw - contentWidth * scale) / 2,
        y: (ch - contentHeight * scale) / 2,
      });
    },
    [padding, setView]
  );

  const resetView = useCallback(() => setView({ scale: 1, x: 0, y: 0 }), [setView]);

  // Listen on document so we intercept before the WebView's own page zoom
  useEffect(() => {
    const onWheel = (e: WheelEvent) => {
      const container = containerRef.current;
      if (!container || !container.contains(e.target as Node)) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.ctrlKey) {
        // Mac pinch delivers small deltaY; a multiplicative factor feels natural
        const rect = container.getBoundingClientRect();
        zoomAt(Math.pow(0.995, e.deltaY), e.clientX - rect.left, e.clientY - rect.top);
      } else {
        const v = viewRef.current;
        setView({ ...v, x: v.x - e.deltaX, y: v.y - e.deltaY });
      }
    };
    document.addEventListener("wheel", onWheel, { passive: false });
    return () => document.removeEventListener("wheel", onWheel);
  }, [zoomAt, setView]);

  return { containerRef, view, viewRef, setView, zoomAt, zoomIn, zoomOut, fitToContent, resetView };
}
