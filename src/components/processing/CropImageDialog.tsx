import { useState, useRef, useEffect, useCallback } from "react";
import { X, Crop, RotateCcw, Save, ZoomIn, ZoomOut, Maximize2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { getAssetFilePath } from "../../services/tauriBridge";
import { useQueryClient } from "@tanstack/react-query";
import { convertFileSrc } from "@tauri-apps/api/core";
import { invoke } from "@tauri-apps/api/core";

interface CropImageDialogProps {
  open: boolean;
  assetId: string | null;
  onClose: () => void;
}

interface CropRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

// Which part of the crop box the user grabbed
type DragMode =
  | "none"
  | "draw"
  | "move"
  | "pan"
  | "resize-n"
  | "resize-s"
  | "resize-e"
  | "resize-w"
  | "resize-nw"
  | "resize-ne"
  | "resize-sw"
  | "resize-se";

// On-screen hit tolerance for edges/handles, in display pixels
const HANDLE_SCREEN_PX = 10;

const MIN_SCALE = 0.05;
const MAX_SCALE = 32;

/** Return the drag mode for an image-space point relative to a crop region */
function getDragMode(
  ix: number,
  iy: number,
  r: CropRegion,
  tol: number
): DragMode {
  const { x, y, width, height } = r;
  const h = tol;
  const onLeft = ix >= x - h && ix <= x + h;
  const onRight = ix >= x + width - h && ix <= x + width + h;
  const onTop = iy >= y - h && iy <= y + h;
  const onBottom = iy >= y + height - h && iy <= y + height + h;
  const insideH = ix > x + h && ix < x + width - h;
  const insideV = iy > y + h && iy < y + height - h;

  if (onTop && onLeft) return "resize-nw";
  if (onTop && onRight) return "resize-ne";
  if (onBottom && onLeft) return "resize-sw";
  if (onBottom && onRight) return "resize-se";
  if (onTop && insideH) return "resize-n";
  if (onBottom && insideH) return "resize-s";
  if (onLeft && insideV) return "resize-w";
  if (onRight && insideV) return "resize-e";
  if (ix >= x && ix <= x + width && iy >= y && iy <= y + height) return "move";
  return "none";
}

function modeToCursor(mode: DragMode): string {
  switch (mode) {
    case "pan": return "grab";
    case "move": return "move";
    case "resize-n": case "resize-s": return "ns-resize";
    case "resize-e": case "resize-w": return "ew-resize";
    case "resize-nw": case "resize-se": return "nwse-resize";
    case "resize-ne": case "resize-sw": return "nesw-resize";
    default: return "crosshair";
  }
}

// Viewport transform: screen position of image pixel (ix, iy) is offset + image * scale
interface Viewport {
  scale: number;
  offsetX: number;
  offsetY: number;
}

export function CropImageDialog({ open, assetId, onClose }: CropImageDialogProps) {
  const { t } = useTranslation();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const [originalImage, setOriginalImage] = useState<HTMLImageElement | null>(null);
  const [cropRegion, setCropRegion] = useState<CropRegion | null>(null);
  const [processing, setProcessing] = useState(false);
  const [result, setResult] = useState<{ success: boolean; errorMessage?: string } | null>(null);
  const queryClient = useQueryClient();

  // Viewport: screen_pos = offset + image_pos * scale
  const viewportRef = useRef<Viewport>({ scale: 1, offsetX: 0, offsetY: 0 });
  const [zoomLabel, setZoomLabel] = useState("100%");
  const [cursor, setCursor] = useState<string>("crosshair");

  const dragState = useRef<{
    active: boolean;
    mode: DragMode;
    // image-space start for crop/move/resize
    startIX: number;
    startIY: number;
    startRegion: CropRegion | null;
    // screen-space start for pan
    panStartSX: number;
    panStartSY: number;
    panStartOffsetX: number;
    panStartOffsetY: number;
  }>({
    active: false, mode: "none",
    startIX: 0, startIY: 0, startRegion: null,
    panStartSX: 0, panStartSY: 0,
    panStartOffsetX: 0, panStartOffsetY: 0,
  });

  // ── Load ──────────────────────────────────────────────────────────
  useEffect(() => {
    if (open && assetId) {
      setOriginalImage(null);
      setCropRegion(null);
      setResult(null);
      loadImage();
    }
  }, [open, assetId]);

  const loadImage = async () => {
    if (!assetId) return;
    try {
      const filePath = await getAssetFilePath(assetId);
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = () => setOriginalImage(img);
      img.src = convertFileSrc(filePath);
    } catch (err) {
      console.error("Failed to load image:", err);
    }
  };

  // ── Fit to window ─────────────────────────────────────────────────
  const fitToWindow = useCallback((img?: HTMLImageElement | null) => {
    const image = img ?? originalImage;
    const container = containerRef.current;
    if (!image || !container) return;
    const { width: cw, height: ch } = container.getBoundingClientRect();
    const pad = 32;
    const scale = Math.min((cw - pad) / image.width, (ch - pad) / image.height, 1);
    viewportRef.current = {
      scale,
      offsetX: (cw - image.width * scale) / 2,
      offsetY: (ch - image.height * scale) / 2,
    };
    setZoomLabel(`${Math.round(scale * 100)}%`);
  }, [originalImage]);

  // Fit when image first loads
  useEffect(() => {
    if (originalImage) {
      fitToWindow(originalImage);
    }
  }, [originalImage]);

  // ── Draw ──────────────────────────────────────────────────────────
  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    const img = originalImage;
    const container = containerRef.current;
    if (!canvas || !img || !container) return;

    const dpr = window.devicePixelRatio || 1;
    const { width: cw, height: ch } = container.getBoundingClientRect();
    canvas.width = Math.round(cw * dpr);
    canvas.height = Math.round(ch * dpr);
    canvas.style.width = `${cw}px`;
    canvas.style.height = `${ch}px`;

    const ctx = canvas.getContext("2d")!;
    const { scale, offsetX, offsetY } = viewportRef.current;

    // Map: screen → image: ix = (sx - offsetX) / scale
    // Map: image → screen: sx = offsetX + ix * scale
    const toS = (ix: number, iy: number) => ({
      x: (offsetX + ix * scale) * dpr,
      y: (offsetY + iy * scale) * dpr,
    });

    ctx.clearRect(0, 0, canvas.width, canvas.height);

    // Draw image
    ctx.save();
    ctx.imageSmoothingEnabled = scale < 4;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(
      img,
      Math.round((offsetX) * dpr),
      Math.round((offsetY) * dpr),
      Math.round(img.width * scale * dpr),
      Math.round(img.height * scale * dpr),
    );
    ctx.restore();

    const region = cropRegion;
    if (!region || region.width <= 0 || region.height <= 0) return;

    const { x, y, width, height } = region;
    const tl = toS(x, y);
    const br = toS(x + width, y + height);
    const rw = br.x - tl.x;
    const rh = br.y - tl.y;

    // Dim outside
    ctx.fillStyle = "rgba(0,0,0,0.5)";
    ctx.fillRect(0, 0, canvas.width, tl.y);
    ctx.fillRect(0, tl.y, tl.x, rh);
    ctx.fillRect(br.x, tl.y, canvas.width - br.x, rh);
    ctx.fillRect(0, br.y, canvas.width, canvas.height - br.y);

    // Border
    ctx.strokeStyle = "#3b82f6";
    ctx.lineWidth = 2;
    ctx.strokeRect(tl.x, tl.y, rw, rh);

    // Rule-of-thirds
    ctx.strokeStyle = "rgba(255,255,255,0.3)";
    ctx.lineWidth = 1;
    for (let i = 1; i <= 2; i++) {
      const gx = tl.x + (rw * i) / 3;
      const gy = tl.y + (rh * i) / 3;
      ctx.beginPath(); ctx.moveTo(gx, tl.y); ctx.lineTo(gx, br.y); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(tl.x, gy); ctx.lineTo(br.x, gy); ctx.stroke();
    }

    // Handles (8 points, fixed 10px on screen)
    const hs = HANDLE_SCREEN_PX * dpr;
    const handlePts: [number, number][] = [
      [x, y], [x + width / 2, y], [x + width, y],
      [x, y + height / 2],         [x + width, y + height / 2],
      [x, y + height], [x + width / 2, y + height], [x + width, y + height],
    ];
    ctx.fillStyle = "#3b82f6";
    for (const [hx, hy] of handlePts) {
      const sp = toS(hx, hy);
      ctx.fillRect(sp.x - hs / 2, sp.y - hs / 2, hs, hs);
    }
  }, [originalImage, cropRegion]);

  // Redraw when image, crop region, or zoom changes
  useEffect(() => {
    draw();
  }, [draw]);

  // ── Coordinate helpers ────────────────────────────────────────────
  // Convert screen-space (CSS pixels) to image-space
  const screenToImage = (sx: number, sy: number) => {
    const { scale, offsetX, offsetY } = viewportRef.current;
    return { ix: (sx - offsetX) / scale, iy: (sy - offsetY) / scale };
  };

  const getScreenPoint = (e: { clientX: number; clientY: number }) => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    return { sx: e.clientX - rect.left, sy: e.clientY - rect.top };
  };

  // ── Zoom helpers ──────────────────────────────────────────────────
  const applyZoom = useCallback((factor: number, originSX: number, originSY: number) => {
    const vp = viewportRef.current;
    const newScale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, vp.scale * factor));
    if (newScale === vp.scale) return;
    // Keep the point under the cursor fixed
    viewportRef.current = {
      scale: newScale,
      offsetX: originSX - (originSX - vp.offsetX) * (newScale / vp.scale),
      offsetY: originSY - (originSY - vp.offsetY) * (newScale / vp.scale),
    };
    setZoomLabel(`${Math.round(newScale * 100)}%`);
    draw();
  }, [draw]);

  const handleZoomIn = () => {
    const container = containerRef.current;
    if (!container) return;
    const { width: cw, height: ch } = container.getBoundingClientRect();
    applyZoom(1.25, cw / 2, ch / 2);
  };
  const handleZoomOut = () => {
    const container = containerRef.current;
    if (!container) return;
    const { width: cw, height: ch } = container.getBoundingClientRect();
    applyZoom(1 / 1.25, cw / 2, ch / 2);
  };
  const handleFitToWindow = () => {
    fitToWindow();
    draw();
  };

  // ── Wheel (Mac pinch = ctrlKey+wheel, two-finger scroll = plain wheel) ──
  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const sp = getScreenPoint(e);
      if (!sp) return;
      if (e.ctrlKey) {
        // Mac pinch-to-zoom
        const factor = Math.pow(0.995, e.deltaY);
        applyZoom(factor, sp.sx, sp.sy);
      } else {
        // Two-finger pan
        const vp = viewportRef.current;
        viewportRef.current = {
          ...vp,
          offsetX: vp.offsetX - e.deltaX,
          offsetY: vp.offsetY - e.deltaY,
        };
        draw();
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [applyZoom, draw]);

  // ── Drag (crop draw / move / resize / pan) ────────────────────────
  const applyDragMove = useCallback((ix: number, iy: number) => {
    const img = originalImage;
    if (!img) return;
    const { mode, startIX, startIY, startRegion } = dragState.current;
    const imgW = img.width;
    const imgH = img.height;
    const dix = ix - startIX;
    const diy = iy - startIY;
    const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

    if (mode === "pan") {
      // Pan handled in window mousemove via screen coords
      return;
    }

    if (mode === "draw") {
      const nx = Math.max(0, Math.min(startIX, ix));
      const ny = Math.max(0, Math.min(startIY, iy));
      setCropRegion({
        x: nx, y: ny,
        width: Math.min(Math.abs(ix - startIX), imgW - nx),
        height: Math.min(Math.abs(iy - startIY), imgH - ny),
      });
      return;
    }

    if (!startRegion) return;
    let { x, y, width, height } = startRegion;

    switch (mode) {
      case "move":
        x = clamp(x + dix, 0, imgW - width);
        y = clamp(y + diy, 0, imgH - height);
        break;
      case "resize-n": { const ny2 = clamp(y + diy, 0, y + height - 1); height += y - ny2; y = ny2; break; }
      case "resize-s": height = clamp(height + diy, 1, imgH - y); break;
      case "resize-w": { const nx2 = clamp(x + dix, 0, x + width - 1); width += x - nx2; x = nx2; break; }
      case "resize-e": width = clamp(width + dix, 1, imgW - x); break;
      case "resize-nw": {
        const nx2 = clamp(x + dix, 0, x + width - 1);
        const ny2 = clamp(y + diy, 0, y + height - 1);
        width += x - nx2; height += y - ny2; x = nx2; y = ny2; break;
      }
      case "resize-ne": {
        const ny2 = clamp(y + diy, 0, y + height - 1);
        width = clamp(width + dix, 1, imgW - x); height += y - ny2; y = ny2; break;
      }
      case "resize-sw": {
        const nx2 = clamp(x + dix, 0, x + width - 1);
        width += x - nx2; height = clamp(height + diy, 1, imgH - y); x = nx2; break;
      }
      case "resize-se":
        width = clamp(width + dix, 1, imgW - x);
        height = clamp(height + diy, 1, imgH - y);
        break;
    }
    setCropRegion({ x, y, width, height });
  }, [originalImage]);

  // Window-level move/up so drag works outside canvas bounds
  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      const ds = dragState.current;
      if (!ds.active) return;

      if (ds.mode === "pan") {
        const dsx = e.clientX - ds.panStartSX;
        const dsy = e.clientY - ds.panStartSY;
        viewportRef.current = {
          ...viewportRef.current,
          offsetX: ds.panStartOffsetX + dsx,
          offsetY: ds.panStartOffsetY + dsy,
        };
        draw();
        return;
      }

      const sp = getScreenPoint(e);
      if (!sp) return;
      const { ix, iy } = screenToImage(sp.sx, sp.sy);
      applyDragMove(ix, iy);
    };
    const onUp = () => { dragState.current.active = false; };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [applyDragMove, draw]);

  const handleMouseDown = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const sp = getScreenPoint(e);
    if (!sp || !originalImage) return;
    const { ix, iy } = screenToImage(sp.sx, sp.sy);
    const tol = HANDLE_SCREEN_PX / viewportRef.current.scale;

    if (e.altKey || e.button === 1) {
      // Alt+click or middle-button: pan
      dragState.current = {
        ...dragState.current,
        active: true, mode: "pan",
        panStartSX: e.clientX, panStartSY: e.clientY,
        panStartOffsetX: viewportRef.current.offsetX,
        panStartOffsetY: viewportRef.current.offsetY,
      };
      setCursor("grabbing");
      return;
    }

    const mode = cropRegion ? getDragMode(ix, iy, cropRegion, tol) : "none";
    if (mode !== "none") {
      dragState.current = { ...dragState.current, active: true, mode, startIX: ix, startIY: iy, startRegion: { ...cropRegion! } };
    } else {
      dragState.current = { ...dragState.current, active: true, mode: "draw", startIX: ix, startIY: iy, startRegion: null };
      setCropRegion({ x: ix, y: iy, width: 0, height: 0 });
    }
  };

  const handleMouseMove = useCallback((e: React.MouseEvent<HTMLCanvasElement>) => {
    if (dragState.current.active) return;
    const sp = getScreenPoint(e);
    if (!sp) return;
    const { ix, iy } = screenToImage(sp.sx, sp.sy);
    if (cropRegion) {
      const tol = HANDLE_SCREEN_PX / viewportRef.current.scale;
      setCursor(modeToCursor(getDragMode(ix, iy, cropRegion, tol)));
    } else {
      setCursor("crosshair");
    }
  }, [cropRegion]);

  const handleMouseUp = () => { dragState.current.active = false; };

  // ── Reset / Save ──────────────────────────────────────────────────
  const handleReset = () => setCropRegion(null);

  const handleSave = async () => {
    if (!assetId || !cropRegion || cropRegion.width < 1 || cropRegion.height < 1) return;
    setProcessing(true);
    setResult(null);
    try {
      await invoke("crop_image", {
        assetId,
        x: Math.round(cropRegion.x),
        y: Math.round(cropRegion.y),
        width: Math.round(cropRegion.width),
        height: Math.round(cropRegion.height),
      });
      setResult({ success: true });
      await queryClient.invalidateQueries({ queryKey: ["assets"], refetchType: "all" });
      await queryClient.invalidateQueries({ queryKey: ["asset-detail"], refetchType: "all" });
      setTimeout(onClose, 1200);
    } catch (error) {
      setResult({ success: false, errorMessage: error instanceof Error ? error.message : String(error) });
    } finally {
      setProcessing(false);
    }
  };

  if (!open) return null;

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
      <div className="bg-surface rounded-lg shadow-xl w-[90vw] h-[90vh] flex flex-col">
        {/* Header */}
        <div className="flex items-center justify-between p-4 border-b border-border bg-gray-800">
          <div className="flex items-center gap-2">
            <Crop className="w-5 h-5" />
            <h2 className="text-lg font-semibold">{t("tools.cropImage")}</h2>
          </div>
          {/* Zoom controls */}
          <div className="flex items-center gap-1">
            <button
              onClick={handleZoomOut}
              className="p-1.5 hover:bg-hover rounded transition-colors"
              title="缩小 (−)"
            >
              <ZoomOut className="w-4 h-4" />
            </button>
            <span className="text-xs text-text-secondary w-12 text-center select-none">{zoomLabel}</span>
            <button
              onClick={handleZoomIn}
              className="p-1.5 hover:bg-hover rounded transition-colors"
              title="放大 (+)"
            >
              <ZoomIn className="w-4 h-4" />
            </button>
            <button
              onClick={handleFitToWindow}
              className="p-1.5 hover:bg-hover rounded transition-colors"
              title="适应窗口"
            >
              <Maximize2 className="w-4 h-4" />
            </button>
            <div className="w-px h-5 bg-border mx-1" />
            <button onClick={onClose} className="p-1 hover:bg-hover rounded transition-colors">
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Canvas area — fills remaining space, canvas is pinned to match it */}
        <div ref={containerRef} className="relative flex-1 overflow-hidden bg-gray-900">
          {originalImage ? (
            <canvas
              ref={canvasRef}
              style={{ cursor, position: "absolute", top: 0, left: 0 }}
              onMouseDown={handleMouseDown}
              onMouseMove={handleMouseMove}
              onMouseUp={handleMouseUp}
              onMouseLeave={handleMouseUp}
            />
          ) : (
            <div className="absolute inset-0 flex items-center justify-center text-text-secondary text-sm">
              加载中…
            </div>
          )}
        </div>

        {/* Controls */}
        <div className="p-4 border-t border-border bg-gray-800">
          <div className="flex items-center justify-between">
            <div className="text-sm text-text-secondary">
              {cropRegion && cropRegion.width > 0 && cropRegion.height > 0 ? (
                <span>
                  {t("tools.cropRegion")}: {Math.round(cropRegion.width)} × {Math.round(cropRegion.height)} px
                  &nbsp;（{Math.round(cropRegion.x)}, {Math.round(cropRegion.y)}）
                </span>
              ) : (
                <span>{t("tools.selectCropRegion")}</span>
              )}
            </div>
            <div className="flex gap-2">
              <button
                onClick={handleReset}
                disabled={!cropRegion || processing}
                className="px-4 py-2 bg-surface hover:bg-hover rounded-lg transition-colors flex items-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <RotateCcw className="w-4 h-4" />
                {t("common.reset")}
              </button>
              <button
                onClick={handleSave}
                disabled={!cropRegion || cropRegion.width < 1 || cropRegion.height < 1 || processing}
                className="px-4 py-2 bg-primary text-white rounded-lg hover:bg-primary-hover transition-colors flex items-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <Save className="w-4 h-4" />
                {processing ? t("common.processing") : t("common.save")}
              </button>
            </div>
          </div>
          {result && (
            <div className={`mt-3 p-3 rounded-lg text-sm ${result.success ? "bg-green-500/10 text-green-500" : "bg-red-500/10 text-red-500"}`}>
              {result.success ? t("tools.cropSuccess") : `${t("tools.cropFailed")}: ${result.errorMessage}`}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

