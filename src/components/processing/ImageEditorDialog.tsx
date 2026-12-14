import { useState, useRef, useEffect, useCallback } from "react";
import { X, Paintbrush, Eraser, ZoomIn, ZoomOut, RotateCcw, Save, Pipette, Wand2, Undo2, Redo2, Download, Trash2, BoxSelect, RotateCw } from "lucide-react";
import { useZoomPan } from "../../hooks/useZoomPan";
import { useTranslation } from "react-i18next";
import { getAssetFilePath, saveEditedImage, exportImage } from "../../services/tauriBridge";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { useQueryClient } from "@tanstack/react-query";
import { convertFileSrc } from "@tauri-apps/api/core";

interface ImageEditorDialogProps {
  open: boolean;
  assetId: string | null;
  onClose: () => void;
}

type Tool = "brush" | "eraser" | "eyedropper" | "wand" | "select";

// Rectangular selection: (cx, cy) is the centre in image pixels, angle in radians.
interface SelBox { cx: number; cy: number; w: number; h: number; angle: number }
type HandleDir = -1 | 0 | 1;
type SelHit = { kind: "resize"; hx: HandleDir; hy: HandleDir } | { kind: "rotate" } | { kind: "move" };
type SelDrag =
  | { kind: "create"; x0: number; y0: number }
  | { kind: "resize"; hx: HandleDir; hy: HandleDir; start: SelBox }
  | { kind: "rotate"; start: SelBox; pointerAngle: number }
  | { kind: "move"; start: SelBox; x0: number; y0: number };

const SEL_HANDLES: [HandleDir, HandleDir][] = [
  [0, -1], [0, 1], [-1, 0], [1, 0], [-1, -1], [1, -1], [-1, 1], [1, 1],
];

const ROTATE_CURSOR = `url("data:image/svg+xml,${encodeURIComponent(
  "<svg xmlns='http://www.w3.org/2000/svg' width='24' height='24' viewBox='0 0 24 24' fill='none' stroke='#3b82f6' stroke-width='2.5' stroke-linecap='round' stroke-linejoin='round'><path d='M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8'/><path d='M21 3v5h-5'/></svg>"
)}") 12 12, alias`;

/** Convert an image-space point into the selection box's own (unrotated) frame, origin at its centre */
function toLocal(px: number, py: number, sb: SelBox) {
  const dx = px - sb.cx, dy = py - sb.cy;
  const c = Math.cos(-sb.angle), s = Math.sin(-sb.angle);
  return { x: dx * c - dy * s, y: dx * s + dy * c };
}

/** Which part of the selection box is under (px, py)? `scale` is the current zoom so hit areas stay a constant size on screen. */
function hitTestSelBox(px: number, py: number, sb: SelBox, scale: number): SelHit | null {
  const r = 7 / scale;
  const rotateRadius = 24 / scale;
  const { x, y } = toLocal(px, py, sb);
  const hw = sb.w / 2, hh = sb.h / 2;

  for (const [hx, hy] of SEL_HANDLES) {
    if (Math.abs(x - hx * hw) > r || Math.abs(y - hy * hh) > r) continue;
    // Just outside a corner is the rotate zone, so a corner only resizes from inside the box
    if (hx !== 0 && hy !== 0 && (x * hx > hw || y * hy > hh)) continue;
    return { kind: "resize", hx, hy };
  }
  for (const [hx, hy] of SEL_HANDLES) {
    if (hx === 0 || hy === 0) continue;
    const outside = x * hx > hw || y * hy > hh;
    if (outside && Math.hypot(x - hx * hw, y - hy * hh) <= rotateRadius) return { kind: "rotate" };
  }
  if (Math.abs(x) <= hw && Math.abs(y) <= hh) return { kind: "move" };
  return null;
}

function selCursorFor(hit: SelHit | null, sb: SelBox): string {
  if (!hit) return "crosshair";
  if (hit.kind === "rotate") return ROTATE_CURSOR;
  if (hit.kind === "move") return "move";
  const a = Math.atan2(hit.hy, hit.hx) + sb.angle;
  const idx = ((Math.round(a / (Math.PI / 4)) % 4) + 4) % 4;
  return ["ew-resize", "nwse-resize", "ns-resize", "nesw-resize"][idx];
}

// A selection mask is stored as a flat Uint8Array (1 byte per pixel, 1 = selected)
type SelectionMask = Uint8Array;

const WAND_TOLERANCE_DEFAULT = 30;

function colorDistance(r1: number, g1: number, b1: number, r2: number, g2: number, b2: number): number {
  return Math.sqrt((r1 - r2) ** 2 + (g1 - g2) ** 2 + (b1 - b2) ** 2);
}

/** Flood-fill from (startX, startY) on imageData. Returns a mask of newly selected pixels. */
function floodFill(imageData: ImageData, startX: number, startY: number, tolerance: number): SelectionMask {
  const { width, height, data } = imageData;
  const mask = new Uint8Array(width * height);
  const idx = (x: number, y: number) => (y * width + x) * 4;
  const si = idx(startX, startY);
  const sr = data[si], sg = data[si + 1], sb = data[si + 2];

  const visited = new Uint8Array(width * height);
  const stack: number[] = [startY * width + startX];
  visited[startY * width + startX] = 1;

  while (stack.length > 0) {
    const pos = stack.pop()!;
    const x = pos % width;
    const y = Math.floor(pos / width);
    const pi = idx(x, y);
    if (colorDistance(data[pi], data[pi + 1], data[pi + 2], sr, sg, sb) <= tolerance) {
      mask[pos] = 1;
      const neighbors = [
        x > 0 ? pos - 1 : -1,
        x < width - 1 ? pos + 1 : -1,
        y > 0 ? pos - width : -1,
        y < height - 1 ? pos + width : -1,
      ];
      for (const n of neighbors) {
        if (n >= 0 && !visited[n]) {
          visited[n] = 1;
          stack.push(n);
        }
      }
    }
  }
  return mask;
}

/** Union two masks in place (a |= b) */
function unionMask(a: SelectionMask, b: SelectionMask): SelectionMask {
  const result = new Uint8Array(a.length);
  for (let i = 0; i < a.length; i++) result[i] = a[i] | b[i];
  return result;
}

export function ImageEditorDialog({ open, assetId, onClose }: ImageEditorDialogProps) {
  const { t } = useTranslation();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const overlayCanvasRef = useRef<HTMLCanvasElement>(null);
  const scaledDivRef = useRef<HTMLDivElement>(null);

  const [tool, setTool] = useState<Tool>("brush");
  const [brushColor, setBrushColor] = useState("#000000");
  const [brushSize, setBrushSize] = useState(5);
  const {
    containerRef: canvasContainerRef,
    view,
    zoomIn: handleZoomIn,
    zoomOut: handleZoomOut,
    fitToContent,
    resetView,
  } = useZoomPan();
  const zoom = view.scale;
  const [isDrawing, setIsDrawing] = useState(false);
  const [originalImage, setOriginalImage] = useState<HTMLImageElement | null>(null);
  const [processing, setProcessing] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [result, setResult] = useState<{ success: boolean; errorMessage?: string; exportPath?: string } | null>(null);
  const [cursorPos, setCursorPos] = useState<{ x: number; y: number } | null>(null);
  const [isOverCanvas, setIsOverCanvas] = useState(false);

  const [wandTolerance, setWandTolerance] = useState(WAND_TOLERANCE_DEFAULT);
  // history[0] = empty state, history[historyIdx] = current
  const selectionHistory = useRef<SelectionMask[]>([new Uint8Array(0)]);
  const historyIdx = useRef(0);
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);
  const [hasSelection, setHasSelection] = useState(false);

  // ── Rectangular selection tool state ──────────────────────────────
  const selCanvasRef = useRef<HTMLCanvasElement>(null);
  const selBoxRef = useRef<SelBox | null>(null);
  // Pixels lifted out of the main canvas once the selection is rotated/transformed; null until then
  const floatingRef = useRef<HTMLCanvasElement | null>(null);
  const selDragRef = useRef<SelDrag | null>(null);
  const [selBox, setSelBoxState] = useState<SelBox | null>(null);
  const [selCursor, setSelCursor] = useState("crosshair");
  const setSelBox = (sb: SelBox | null) => {
    selBoxRef.current = sb;
    setSelBoxState(sb);
  };

  const queryClient = useQueryClient();

  // ── Load ─────────────────────────────────────────────────────────
  useEffect(() => {
    if (open && assetId) {
      loadImage();
    }
  }, [open, assetId]);

  const loadImage = async () => {
    if (!assetId) return;
    try {
      const filePath = await getAssetFilePath(assetId);
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = () => {
        setOriginalImage(img);
        floatingRef.current = null;
        setSelBox(null);
        drawImageToCanvas(img);
        fitToContent(img.width, img.height);
        // Reset selection history sized to new image
        const empty = new Uint8Array(img.width * img.height);
        selectionHistory.current = [empty];
        historyIdx.current = 0;
        setCanUndo(false);
        setCanRedo(false);
        setHasSelection(false);
      };
      img.src = `${convertFileSrc(filePath)}?t=${Date.now()}`;
    } catch (err) {
      console.error("Failed to load image:", err);
    }
  };

  const drawImageToCanvas = (img: HTMLImageElement) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    canvas.width = img.width;
    canvas.height = img.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0);
  };

  // ── Overlay (selection) ───────────────────────────────────────────
  const redrawOverlay = useCallback(() => {
    const overlay = overlayCanvasRef.current;
    const canvas = canvasRef.current;
    if (!overlay || !canvas) return;
    overlay.width = canvas.width;
    overlay.height = canvas.height;
    const ctx = overlay.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, overlay.width, overlay.height);

    const mask = selectionHistory.current[historyIdx.current];
    if (!mask || mask.length === 0) return;

    const imgData = ctx.createImageData(canvas.width, canvas.height);
    for (let i = 0; i < mask.length; i++) {
      if (mask[i]) {
        imgData.data[i * 4] = 59;
        imgData.data[i * 4 + 1] = 130;
        imgData.data[i * 4 + 2] = 246;
        imgData.data[i * 4 + 3] = 100;
      }
    }
    ctx.putImageData(imgData, 0, 0);
  }, []);

  // ── Rectangular selection: drawing / lift / commit / rotate ───────
  const redrawSelection = () => {
    const sc = selCanvasRef.current;
    const canvas = canvasRef.current;
    if (!sc || !canvas) return;
    if (sc.width !== canvas.width || sc.height !== canvas.height) {
      sc.width = canvas.width;
      sc.height = canvas.height;
    }
    const ctx = sc.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, sc.width, sc.height);
    const sb = selBoxRef.current;
    if (!sb) return;
    const px = 1 / zoom;
    ctx.save();
    ctx.translate(sb.cx, sb.cy);
    ctx.rotate(sb.angle);
    const fl = floatingRef.current;
    if (fl) ctx.drawImage(fl, -sb.w / 2, -sb.h / 2, sb.w, sb.h);
    ctx.lineWidth = 1.5 * px;
    ctx.strokeStyle = "#3b82f6";
    ctx.setLineDash([6 * px, 4 * px]);
    ctx.strokeRect(-sb.w / 2, -sb.h / 2, sb.w, sb.h);
    ctx.setLineDash([]);
    ctx.fillStyle = "#ffffff";
    const s = 8 * px;
    for (const [hx, hy] of SEL_HANDLES) {
      ctx.fillRect(hx * sb.w / 2 - s / 2, hy * sb.h / 2 - s / 2, s, s);
      ctx.strokeRect(hx * sb.w / 2 - s / 2, hy * sb.h / 2 - s / 2, s, s);
    }
    ctx.restore();
  };

  /** Move the pixels under the selection onto a floating canvas so they can be rotated/stretched */
  const liftSelection = () => {
    const sb = selBoxRef.current;
    const canvas = canvasRef.current;
    if (!sb || !canvas || floatingRef.current) return;
    const w = Math.max(1, Math.round(sb.w));
    const h = Math.max(1, Math.round(sb.h));
    const fl = document.createElement("canvas");
    fl.width = w;
    fl.height = h;
    const fctx = fl.getContext("2d")!;
    fctx.translate(w / 2, h / 2);
    fctx.rotate(-sb.angle);
    fctx.translate(-sb.cx, -sb.cy);
    fctx.drawImage(canvas, 0, 0);
    const ctx = canvas.getContext("2d")!;
    ctx.save();
    ctx.globalCompositeOperation = "destination-out";
    ctx.translate(sb.cx, sb.cy);
    ctx.rotate(sb.angle);
    ctx.fillStyle = "#000";
    ctx.fillRect(-sb.w / 2, -sb.h / 2, sb.w, sb.h);
    ctx.restore();
    floatingRef.current = fl;
  };

  /** Paint the floating pixels back onto the main canvas at the selection's current transform */
  const commitFloating = () => {
    const fl = floatingRef.current;
    const sb = selBoxRef.current;
    const canvas = canvasRef.current;
    floatingRef.current = null;
    if (!fl || !sb || !canvas) return;
    const ctx = canvas.getContext("2d")!;
    ctx.save();
    ctx.globalCompositeOperation = "source-over";
    ctx.translate(sb.cx, sb.cy);
    ctx.rotate(sb.angle);
    ctx.drawImage(fl, -sb.w / 2, -sb.h / 2, sb.w, sb.h);
    ctx.restore();
    redrawSelection();
  };

  const clearSelBox = () => {
    commitFloating();
    selDragRef.current = null;
    setSelBox(null);
  };

  const rotateSelectionBy = (deg: number) => {
    const sb = selBoxRef.current;
    if (!sb) return;
    liftSelection();
    setSelBox({ ...sb, angle: sb.angle + (deg * Math.PI) / 180 });
  };

  /** Leaving the select tool bakes any rotated/stretched pixels back into the image */
  const switchTool = (next: Tool) => {
    if (tool === "select" && next !== "select") clearSelBox();
    setTool(next);
  };

  // Repaint the selection layer whenever the box or zoom changes
  useEffect(() => {
    redrawSelection();
  });

  // ── Canvas coordinate helper ──────────────────────────────────────
  const getCanvasPoint = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    return {
      x: (e.clientX - rect.left) * (canvas.width / rect.width),
      y: (e.clientY - rect.top) * (canvas.height / rect.height),
    };
  };

  // ── Draw (brush/eraser) ───────────────────────────────────────────
  const drawAt = (x: number, y: number) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const half = brushSize / 2;
    if (tool === "eraser") {
      ctx.globalCompositeOperation = "destination-out";
      ctx.fillStyle = "rgba(0,0,0,1)";
    } else {
      ctx.globalCompositeOperation = "source-over";
      ctx.fillStyle = brushColor;
    }
    ctx.fillRect(x - half, y - half, brushSize, brushSize);
  };

  // ── Wand click ────────────────────────────────────────────────────
  const handleWandClick = (x: number, y: number) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const ix = Math.round(x);
    const iy = Math.round(y);
    if (ix < 0 || iy < 0 || ix >= canvas.width || iy >= canvas.height) return;

    const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const newRegion = floodFill(imageData, ix, iy, wandTolerance);

    const current = selectionHistory.current[historyIdx.current];
    const combined = current.length === newRegion.length
      ? unionMask(current, newRegion)
      : newRegion;

    // Truncate forward history, push new state
    selectionHistory.current = selectionHistory.current.slice(0, historyIdx.current + 1);
    selectionHistory.current.push(combined);
    historyIdx.current++;

    setCanUndo(historyIdx.current > 0);
    setCanRedo(false);
    setHasSelection(combined.some(v => v === 1));
    redrawOverlay();
  };

  const handleWandUndo = () => {
    if (historyIdx.current <= 0) return;
    historyIdx.current--;
    const mask = selectionHistory.current[historyIdx.current];
    setCanUndo(historyIdx.current > 0);
    setCanRedo(true);
    setHasSelection(mask.some(v => v === 1));
    redrawOverlay();
  };

  const handleWandRedo = () => {
    if (historyIdx.current >= selectionHistory.current.length - 1) return;
    historyIdx.current++;
    const mask = selectionHistory.current[historyIdx.current];
    setCanUndo(true);
    setCanRedo(historyIdx.current < selectionHistory.current.length - 1);
    setHasSelection(mask.some(v => v === 1));
    redrawOverlay();
  };

  const handleInvertSelection = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const current = selectionHistory.current[historyIdx.current];
    if (!current || current.length === 0) return;
    const inverted = new Uint8Array(current.length);
    for (let i = 0; i < current.length; i++) inverted[i] = current[i] ? 0 : 1;
    selectionHistory.current = selectionHistory.current.slice(0, historyIdx.current + 1);
    selectionHistory.current.push(inverted);
    historyIdx.current++;
    setCanUndo(true);
    setCanRedo(false);
    setHasSelection(inverted.some(v => v === 1));
    redrawOverlay();
  };

  const handleClearSelection = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const empty = new Uint8Array(canvas.width * canvas.height);
    selectionHistory.current = selectionHistory.current.slice(0, historyIdx.current + 1);
    selectionHistory.current.push(empty);
    historyIdx.current++;
    setCanUndo(true);
    setCanRedo(false);
    setHasSelection(false);
    redrawOverlay();
  };

  // ── Selection tool mouse handling (bound to the container, so the rotate zone outside the image edge works) ──
  const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

  const clientToImage = (clientX: number, clientY: number) => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    return {
      x: (clientX - rect.left) * (canvas.width / rect.width),
      y: (clientY - rect.top) * (canvas.height / rect.height),
    };
  };

  const applySelDrag = (p: { x: number; y: number }, shift: boolean) => {
    const canvas = canvasRef.current;
    const drag = selDragRef.current;
    if (!canvas || !drag) return;

    if (drag.kind === "create") {
      const x1 = clamp(p.x, 0, canvas.width);
      const y1 = clamp(p.y, 0, canvas.height);
      const left = Math.round(Math.min(drag.x0, x1));
      const right = Math.round(Math.max(drag.x0, x1));
      const top = Math.round(Math.min(drag.y0, y1));
      const bottom = Math.round(Math.max(drag.y0, y1));
      setSelBox({ cx: (left + right) / 2, cy: (top + bottom) / 2, w: right - left, h: bottom - top, angle: 0 });
    } else if (drag.kind === "move") {
      const s = drag.start;
      setSelBox({
        ...s,
        cx: clamp(s.cx + Math.round(p.x - drag.x0), 0, canvas.width),
        cy: clamp(s.cy + Math.round(p.y - drag.y0), 0, canvas.height),
      });
    } else if (drag.kind === "rotate") {
      const s = drag.start;
      let angle = s.angle + Math.atan2(p.y - s.cy, p.x - s.cx) - drag.pointerAngle;
      if (shift) {
        const step = Math.PI / 12; // hold Shift to snap to 15°
        angle = Math.round(angle / step) * step;
      }
      setSelBox({ ...s, angle });
    } else {
      const s = drag.start;
      const lifted = !!floatingRef.current;
      // Before the pixels are lifted the box is axis-aligned and must stay inside the image
      const q = lifted ? p : { x: clamp(p.x, 0, canvas.width), y: clamp(p.y, 0, canvas.height) };
      const { x: lx, y: ly } = toLocal(q.x, q.y, s);
      let w = s.w, h = s.h, cxl = 0, cyl = 0;
      if (drag.hx !== 0) {
        const x0 = -drag.hx * s.w / 2;
        const edge = drag.hx * (lx - x0) < 1 ? x0 + drag.hx : lx;
        w = drag.hx * (edge - x0);
        cxl = (edge + x0) / 2;
      }
      if (drag.hy !== 0) {
        const y0 = -drag.hy * s.h / 2;
        const edge = drag.hy * (ly - y0) < 1 ? y0 + drag.hy : ly;
        h = drag.hy * (edge - y0);
        cyl = (edge + y0) / 2;
      }
      const c = Math.cos(s.angle), sn = Math.sin(s.angle);
      let next: SelBox = { cx: s.cx + cxl * c - cyl * sn, cy: s.cy + cxl * sn + cyl * c, w, h, angle: s.angle };
      if (!lifted) {
        // Keep whole-pixel edges so lifting copies exact pixels
        const left = Math.round(next.cx - next.w / 2), right = Math.max(left + 1, Math.round(next.cx + next.w / 2));
        const top = Math.round(next.cy - next.h / 2), bottom = Math.max(top + 1, Math.round(next.cy + next.h / 2));
        next = { cx: (left + right) / 2, cy: (top + bottom) / 2, w: right - left, h: bottom - top, angle: 0 };
      }
      setSelBox(next);
    }
  };

  const startSelDrag = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const canvas = canvasRef.current;
    const p = clientToImage(e.clientX, e.clientY);
    if (!canvas || !p) return;
    const sb = selBoxRef.current;
    const hit = sb ? hitTestSelBox(p.x, p.y, sb, zoom) : null;

    if (sb && hit?.kind === "rotate") {
      liftSelection();
      selDragRef.current = { kind: "rotate", start: sb, pointerAngle: Math.atan2(p.y - sb.cy, p.x - sb.cx) };
    } else if (sb && hit?.kind === "move") {
      liftSelection();
      selDragRef.current = { kind: "move", start: sb, x0: p.x, y0: p.y };
    } else if (sb && hit?.kind === "resize") {
      selDragRef.current = { kind: "resize", hx: hit.hx, hy: hit.hy, start: sb };
    } else {
      clearSelBox();
      selDragRef.current = { kind: "create", x0: clamp(p.x, 0, canvas.width), y0: clamp(p.y, 0, canvas.height) };
    }

    const onMove = (ev: MouseEvent) => {
      const pt = clientToImage(ev.clientX, ev.clientY);
      if (pt) applySelDrag(pt, ev.shiftKey);
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      const drag = selDragRef.current;
      selDragRef.current = null;
      const cur = selBoxRef.current;
      if (drag?.kind === "create" && cur && (cur.w < 2 || cur.h < 2)) setSelBox(null);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const handleSelHover = (e: React.MouseEvent<HTMLDivElement>) => {
    if (selDragRef.current) return;
    const sb = selBoxRef.current;
    const p = clientToImage(e.clientX, e.clientY);
    setSelCursor(sb && p ? selCursorFor(hitTestSelBox(p.x, p.y, sb, zoom), sb) : "crosshair");
  };

  // ── Mouse handlers ────────────────────────────────────────────────
  const handleMouseDown = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (tool === "select") return; // handled by the container
    const pt = getCanvasPoint(e);
    if (!pt) return;

    if (tool === "eyedropper") {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      const px = ctx.getImageData(Math.round(pt.x), Math.round(pt.y), 1, 1).data;
      setBrushColor(`#${px[0].toString(16).padStart(2, "0")}${px[1].toString(16).padStart(2, "0")}${px[2].toString(16).padStart(2, "0")}`);
      setTool("brush");
    } else if (tool === "wand") {
      handleWandClick(pt.x, pt.y);
    } else {
      setIsDrawing(true);
      drawAt(pt.x, pt.y);
    }
  };

  const handleMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const container = canvasContainerRef.current;
    const canvas = canvasRef.current;
    if (container && canvas) {
      const containerRect = container.getBoundingClientRect();
      const canvasRect = canvas.getBoundingClientRect();
      setCursorPos({
        x: e.clientX - containerRect.left + container.scrollLeft,
        y: e.clientY - containerRect.top + container.scrollTop,
      });
      setIsOverCanvas(
        e.clientX >= canvasRect.left && e.clientX <= canvasRect.right &&
        e.clientY >= canvasRect.top && e.clientY <= canvasRect.bottom
      );
    }
    if (isDrawing && (tool === "brush" || tool === "eraser")) {
      const pt = getCanvasPoint(e);
      if (pt) drawAt(pt.x, pt.y);
    }
  };

  const handleMouseLeave = () => {
    setIsDrawing(false);
    setCursorPos(null);
    setIsOverCanvas(false);
  };

  // ── Reset ─────────────────────────────────────────────────────────
  const handleReset = () => {
    if (originalImage) {
      floatingRef.current = null;
      setSelBox(null);
      drawImageToCanvas(originalImage);
      fitToContent(originalImage.width, originalImage.height);
      const empty = new Uint8Array(originalImage.width * originalImage.height);
      selectionHistory.current = [empty];
      historyIdx.current = 0;
      setCanUndo(false);
      setCanRedo(false);
      setHasSelection(false);
      redrawOverlay();
    }
  };

  // ── Apply selection mask to canvas (erase outside) ───────────────
  const applySelectionToCanvas = (): HTMLCanvasElement | null => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const mask = selectionHistory.current[historyIdx.current];
    if (!mask || !mask.some(v => v === 1)) return canvas;

    const offscreen = document.createElement("canvas");
    offscreen.width = canvas.width;
    offscreen.height = canvas.height;
    const ctx = offscreen.getContext("2d")!;
    ctx.drawImage(canvas, 0, 0);

    const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    for (let i = 0; i < mask.length; i++) {
      if (!mask[i]) imgData.data[i * 4 + 3] = 0;
    }
    ctx.putImageData(imgData, 0, 0);
    return offscreen;
  };

  // ── Save ──────────────────────────────────────────────────────────
  const handleSave = async () => {
    if (!assetId || !canvasRef.current) return;
    commitFloating();
    setProcessing(true);
    setResult(null);
    try {
      const canvas = hasSelection ? (applySelectionToCanvas() ?? canvasRef.current) : canvasRef.current;
      const base64 = canvas.toDataURL("image/png").replace(/^data:image\/png;base64,/, "");
      await saveEditedImage(assetId, base64);
      setResult({ success: true });
      await queryClient.invalidateQueries({ queryKey: ["assets"], refetchType: "all" });
      await queryClient.invalidateQueries({ queryKey: ["asset-detail"], refetchType: "all" });
    } catch (e) {
      setResult({ success: false, errorMessage: e instanceof Error ? e.message : String(e) });
    } finally {
      setProcessing(false);
    }
  };

  // ── Export ────────────────────────────────────────────────────────
  const handleExport = async () => {
    if (!assetId || !canvasRef.current) return;
    const folder = await openDialog({ directory: true, multiple: false, title: "选择导出文件夹" }) as string | null;
    if (!folder) return;
    commitFloating();
    setExporting(true);
    setResult(null);
    try {
      const canvas = hasSelection ? (applySelectionToCanvas() ?? canvasRef.current) : canvasRef.current;
      const base64 = canvas.toDataURL("image/png").replace(/^data:image\/png;base64,/, "");
      const path = await exportImage(assetId, folder, base64);
      setResult({ success: true, exportPath: path });
    } catch (e) {
      setResult({ success: false, errorMessage: e instanceof Error ? e.message : String(e) });
    } finally {
      setExporting(false);
    }
  };

  // ── Close ─────────────────────────────────────────────────────────
  const handleClose = () => {
    floatingRef.current = null;
    setSelBox(null);
    setResult(null);
    setOriginalImage(null);
    resetView();
    setTool("brush");
    setBrushColor("#000000");
    setBrushSize(5);
    setHasSelection(false);
    onClose();
  };

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      <div className="absolute inset-0 bg-black/50" onClick={handleClose} />
      <div className="relative rounded-lg shadow-xl w-full max-w-6xl mx-4 border border-border" style={{ backgroundColor: "var(--color-bg-secondary, #1e1e1e)", maxHeight: "90vh" }}>
        {/* Header */}
        <div className="flex items-center justify-between p-4 border-b border-border">
          <div className="flex items-center gap-2">
            <Paintbrush size={20} className="text-primary" />
            <h2 className="text-lg font-semibold">{t("imageEditor.title")}</h2>
          </div>
          <button onClick={handleClose} className="p-1 rounded hover:bg-bg-tertiary text-text-secondary">
            <X size={18} />
          </button>
        </div>

        {/* Content */}
        <div className="flex" style={{ height: "calc(90vh - 140px)" }}>
          {/* Toolbar */}
          <div className="w-64 p-4 border-r border-border overflow-y-auto flex-shrink-0">
            <div className="space-y-4">
              {/* Tool Selection */}
              <div>
                <label className="block text-sm font-medium mb-2">{t("imageEditor.tool")}</label>
                <div className="grid grid-cols-2 gap-2">
                  {([
                    { id: "select", icon: <BoxSelect size={20} />, label: "选择" },
                    { id: "brush", icon: <Paintbrush size={20} />, label: t("imageEditor.brush") },
                    { id: "eraser", icon: <Eraser size={20} />, label: t("imageEditor.eraser") },
                    { id: "eyedropper", icon: <Pipette size={20} />, label: t("imageEditor.eyedropper") },
                    { id: "wand", icon: <Wand2 size={20} />, label: "智能抠图" },
                  ] as const).map(({ id, icon, label }) => (
                    <button
                      key={id}
                      onClick={() => switchTool(id)}
                      className={`p-3 rounded-lg border flex flex-col items-center gap-1 transition-colors ${
                        tool === id ? "border-primary bg-primary/10" : "border-border hover:border-primary/50"
                      }`}
                    >
                      {icon}
                      <span className="text-xs">{label}</span>
                    </button>
                  ))}
                </div>
              </div>

              {/* Select controls */}
              {tool === "select" && (
                <div className="space-y-2">
                  <label className="block text-sm font-medium">选区旋转</label>
                  <div className="grid grid-cols-3 gap-2">
                    {[90, 180, 270].map(deg => (
                      <button
                        key={deg}
                        onClick={() => rotateSelectionBy(deg)}
                        disabled={!selBox}
                        className="p-2 rounded-lg border border-border hover:border-primary/50 transition-colors flex items-center justify-center gap-1 text-xs disabled:opacity-40 disabled:cursor-not-allowed"
                      >
                        <RotateCw size={14} />{deg}°
                      </button>
                    ))}
                  </div>
                  <button
                    onClick={clearSelBox}
                    disabled={!selBox}
                    className="w-full p-2 rounded-lg border border-border hover:border-red-500/50 transition-colors flex items-center justify-center gap-2 disabled:opacity-40 disabled:cursor-not-allowed text-sm"
                  >
                    <Trash2 size={14} />取消选区
                  </button>
                  <p className="text-xs text-text-secondary">拖拽框选区域；在区域内拖动可移动内容；拖动边或角调整大小；鼠标移到角的外侧拖动可旋转（按住 Shift 以 15° 吸附）</p>
                </div>
              )}

              {/* Wand controls */}
              {tool === "wand" && (
                <div className="space-y-2">
                  <label className="block text-sm font-medium">选区操作</label>
                  <div className="flex gap-2">
                    <button
                      onClick={handleWandUndo}
                      disabled={!canUndo}
                      title="撤销"
                      className="flex-1 p-2 rounded-lg border border-border hover:border-primary/50 transition-colors flex items-center justify-center gap-1 disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      <Undo2 size={16} /><span className="text-xs">撤销</span>
                    </button>
                    <button
                      onClick={handleWandRedo}
                      disabled={!canRedo}
                      title="重做"
                      className="flex-1 p-2 rounded-lg border border-border hover:border-primary/50 transition-colors flex items-center justify-center gap-1 disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      <Redo2 size={16} /><span className="text-xs">重做</span>
                    </button>
                  </div>
                  <button
                    onClick={handleInvertSelection}
                    className="w-full p-2 rounded-lg border border-border hover:border-primary/50 transition-colors flex items-center justify-center gap-2 text-sm"
                  >
                    <Wand2 size={14} />反选
                  </button>
                  <button
                    onClick={handleClearSelection}
                    disabled={!hasSelection}
                    className="w-full p-2 rounded-lg border border-border hover:border-red-500/50 transition-colors flex items-center justify-center gap-2 disabled:opacity-40 disabled:cursor-not-allowed text-sm"
                  >
                    <Trash2 size={14} />清除选区
                  </button>
                  {/* Tolerance slider */}
                  <div>
                    <label className="block text-xs text-text-secondary mb-1">
                      容差（关联值）：{wandTolerance}
                    </label>
                    <input
                      type="range" min="1" max="150" value={wandTolerance}
                      onChange={e => setWandTolerance(parseInt(e.target.value))}
                      className="w-full"
                    />
                    <div className="flex justify-between text-xs text-text-secondary mt-0.5">
                      <span>精确</span><span>宽松</span>
                    </div>
                  </div>
                  {hasSelection && (
                    <p className="text-xs text-text-secondary">保存时仅保留选中区域，其余变透明</p>
                  )}
                </div>
              )}

              {/* Brush Color */}
              {tool === "brush" && (
                <div>
                  <label className="block text-sm font-medium mb-2">{t("imageEditor.color")}</label>
                  <div className="flex items-center gap-3">
                    <input type="color" value={brushColor} onChange={e => setBrushColor(e.target.value)}
                      className="w-16 h-10 rounded border border-border cursor-pointer" />
                    <input type="text" value={brushColor} onChange={e => setBrushColor(e.target.value)}
                      className="flex-1 px-3 py-2 bg-bg-tertiary border border-border rounded-lg text-sm focus:outline-none focus:border-primary font-mono"
                      placeholder="#000000" />
                  </div>
                </div>
              )}

              {/* Brush Size */}
              {(tool === "brush" || tool === "eraser") && (
                <div>
                  <label className="block text-sm font-medium mb-2">
                    {t("imageEditor.brushSize")} ({brushSize}px)
                  </label>
                  <input type="range" min="1" max="300" value={brushSize}
                    onChange={e => setBrushSize(parseInt(e.target.value))} className="w-full" />
                </div>
              )}

              {/* Zoom Controls */}
              <div>
                <label className="block text-sm font-medium mb-2">
                  {t("imageEditor.zoom")} ({Math.round(zoom * 100)}%)
                </label>
                <div className="flex gap-2">
                  <button onClick={handleZoomOut}
                    className="flex-1 p-2 rounded-lg border border-border hover:border-primary/50 transition-colors flex items-center justify-center gap-1">
                    <ZoomOut size={16} /><span className="text-xs">{t("imageEditor.zoomOut")}</span>
                  </button>
                  <button onClick={handleZoomIn}
                    className="flex-1 p-2 rounded-lg border border-border hover:border-primary/50 transition-colors flex items-center justify-center gap-1">
                    <ZoomIn size={16} /><span className="text-xs">{t("imageEditor.zoomIn")}</span>
                  </button>
                </div>
              </div>

              {/* Reset */}
              <button onClick={handleReset}
                className="w-full p-2 rounded-lg border border-border hover:border-primary/50 transition-colors flex items-center justify-center gap-2">
                <RotateCcw size={16} />{t("imageEditor.reset")}
              </button>
            </div>
          </div>

          {/* Canvas Area */}
          <div
            ref={canvasContainerRef}
            className="flex-1 overflow-hidden bg-bg-tertiary/30"
            style={{ position: "relative", cursor: tool === "select" ? selCursor : undefined }}
            onMouseDown={tool === "select" ? startSelDrag : undefined}
            onMouseMove={tool === "select" ? handleSelHover : undefined}
            onMouseLeave={() => { setCursorPos(null); setIsOverCanvas(false); }}
          >
            <div
              ref={scaledDivRef}
              style={{ position: "absolute", top: 0, left: 0, transformOrigin: "0 0", transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }}
            >
              <canvas
                ref={canvasRef}
                onMouseDown={handleMouseDown}
                onMouseMove={handleMouseMove}
                onMouseUp={() => setIsDrawing(false)}
                onMouseLeave={handleMouseLeave}
                className="border border-border shadow-lg checkerboard"
                style={{
                  imageRendering: zoom > 2 ? "pixelated" : "auto",
                  cursor: tool === "select" ? "inherit" : "none",
                  display: "block",
                  // Keep squares a constant on-screen size regardless of zoom
                  "--checker-size": `${8 / zoom}px`,
                } as React.CSSProperties}
              />
              {/* Selection overlay — same size, sits on top */}
              <canvas
                ref={overlayCanvasRef}
                style={{ position: "absolute", top: 0, left: 0, pointerEvents: "none", imageRendering: zoom > 2 ? "pixelated" : "auto" }}
              />
              {/* Rectangular selection layer (floating pixels, outline, handles) */}
              <canvas
                ref={selCanvasRef}
                style={{ position: "absolute", top: 0, left: 0, pointerEvents: "none", imageRendering: zoom > 2 ? "pixelated" : "auto" }}
              />
            </div>

            {/* Custom cursor */}
            {cursorPos && isOverCanvas && tool !== "select" && (
              tool === "eyedropper" ? (
                <div style={{ position: "absolute", left: cursorPos.x, top: cursorPos.y, transform: "translate(-50%,-50%)", pointerEvents: "none" }}>
                  <Pipette size={32} color="#3b82f6" strokeWidth={2.5} />
                </div>
              ) : tool === "wand" ? (
                <div style={{
                  position: "absolute",
                  left: cursorPos.x,
                  top: cursorPos.y,
                  // Offset so the wand tip (bottom-left of icon) is the click point
                  transform: "translate(0, -100%)",
                  pointerEvents: "none",
                  lineHeight: 0,
                }}>
                  <Wand2 size={28} color="#3b82f6" strokeWidth={2} style={{ transform: "scaleX(-1)" }} />
                </div>
              ) : (
                <div style={{
                  position: "absolute", left: cursorPos.x, top: cursorPos.y,
                  width: brushSize * zoom, height: brushSize * zoom,
                  border: `2px solid ${tool === "eraser" ? "#ef4444" : brushColor}`,
                  transform: "translate(-50%,-50%)",
                  pointerEvents: "none",
                  backgroundColor: `${tool === "eraser" ? "rgba(239,68,68,0.1)" : brushColor}20`,
                }} />
              )
            )}
          </div>
        </div>

        {/* Result */}
        {result && (
          <div className="p-4 border-t border-border">
            <div className={`p-3 rounded-lg border ${result.success ? "border-green-500/50 bg-green-500/10" : "border-red-500/50 bg-red-500/10"}`}>
              <p className={`text-sm font-medium ${result.success ? "text-green-500" : "text-red-500"}`}>
                {result.success ? (result.exportPath ? "导出成功" : t("imageEditor.success")) : t("common.error")}
              </p>
              {result.exportPath && (
                <p className="text-sm text-text-secondary mt-1 break-all">已导出到: {result.exportPath}</p>
              )}
              {result.success && !result.exportPath && (
                <p className="text-sm text-text-secondary mt-1">{t("imageEditor.successMessage")}</p>
              )}
              {result.errorMessage && (
                <p className="text-sm text-red-400 mt-2 break-all">{t("common.error")}: {result.errorMessage}</p>
              )}
            </div>
          </div>
        )}

        {/* Footer */}
        <div className="flex justify-end gap-2 p-4 border-t border-border">
          <button onClick={handleClose} className="px-4 py-2 text-sm rounded-lg border border-border hover:bg-bg-tertiary transition-colors" disabled={processing || exporting}>
            {result ? t("common.close") : t("common.cancel")}
          </button>
          {!result && (
            <>
              <button
                onClick={handleExport}
                disabled={!assetId || processing || exporting}
                className="px-4 py-2 text-sm rounded-lg border border-border hover:bg-bg-tertiary transition-colors flex items-center gap-2 disabled:opacity-50"
              >
                {exporting ? (
                  <><div className="w-4 h-4 border-2 border-current border-t-transparent rounded-full animate-spin" />导出中…</>
                ) : (
                  <><Download size={16} />导出图片</>
                )}
              </button>
              <button
                onClick={handleSave}
                disabled={!assetId || processing || exporting}
                className="px-4 py-2 text-sm bg-primary text-white rounded-lg hover:bg-primary-hover transition-colors disabled:opacity-50 flex items-center gap-2"
              >
                {processing ? (
                  <><div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />{t("imageEditor.processing")}</>
                ) : (
                  <><Save size={16} />{t("imageEditor.save")}</>
                )}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
