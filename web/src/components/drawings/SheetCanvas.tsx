// Drawing sheet with pan / zoom and pins. PDF pages are rendered with pdf.js (loaded on first use); images directly.
// Pin positions are fractions (0–1) of the page, so they stay put at any zoom or render size.
import { useEffect, useRef, useState, type PointerEvent as RPointerEvent, type ReactNode } from 'react';
import { Maximize, Minus, Plus } from 'lucide-react';
import type { DrawingPin, PinEntityType } from '../../lib/contract-drawings';

import { L } from '../../lib/i18n';
const PIN_LETTER: Record<PinEntityType, string> = { note: 'N', snag: 'S', rfi: 'R', inspection: 'I', task: 'T', element: 'E' };

interface Props {
  url: string; isPdf: boolean; page: number; onPageCount?: (n: number) => void;
  pins: DrawingPin[]; selectedId: string | null; onSelect: (p: DrawingPin | null) => void;
  /** When set, a click on the sheet calls onPlace with the clicked position instead of panning. */
  placing: boolean; onPlace: (x: number, y: number) => void;
  overlay?: ReactNode;
}

type PdfDoc = { numPages: number; getPage: (n: number) => Promise<PdfPage>; destroy: () => Promise<void> };
type PdfPage = { getViewport: (o: { scale: number }) => { width: number; height: number }; render: (o: object) => { promise: Promise<void> } };

async function openPdf(url: string): Promise<PdfDoc> {
  const pdfjs = await import('pdfjs-dist');
  const worker = (await import('pdfjs-dist/build/pdf.worker.min.mjs?url')).default;
  pdfjs.GlobalWorkerOptions.workerSrc = worker;
  return (await pdfjs.getDocument({ url }).promise) as unknown as PdfDoc;
}

export function SheetCanvas({ url, isPdf, page, onPageCount, pins, selectedId, onSelect, placing, onPlace, overlay }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const sheet = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState({ s: 1, x: 0, y: 0 });
  const drag = useRef<{ x: number; y: number; vx: number; vy: number; moved: boolean } | null>(null);
  const pdf = useRef<{ url: string; doc: PdfDoc } | null>(null);

  const fit = (w: number, h: number) => {
    const el = box.current;
    if (!el) return;
    const s = Math.min(el.clientWidth / w, el.clientHeight / h) * 0.96;
    setView({ s, x: (el.clientWidth - w * s) / 2, y: (el.clientHeight - h * s) / 2 });
  };

  useEffect(() => {
    let cancelled = false;
    setError(null);
    if (!isPdf) return;
    (async () => {
      try {
        if (pdf.current?.url !== url) {
          await pdf.current?.doc.destroy();
          pdf.current = { url, doc: await openPdf(url) };
          onPageCount?.(pdf.current.doc.numPages);
        }
        const pg = await pdf.current.doc.getPage(Math.min(page, pdf.current.doc.numPages));
        const base = pg.getViewport({ scale: 1 });
        const scale = Math.min(3, 2400 / Math.max(base.width, base.height));
        const vp = pg.getViewport({ scale });
        const c = canvas.current;
        if (!c || cancelled) return;
        c.width = Math.round(vp.width); c.height = Math.round(vp.height);
        await pg.render({ canvas: c, canvasContext: c.getContext('2d'), viewport: vp }).promise;
        if (cancelled) return;
        setSize({ w: c.width, h: c.height });
        fit(c.width, c.height);
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- re-render only for a new file or page
  }, [url, isPdf, page]);

  useEffect(() => () => { void pdf.current?.doc.destroy(); }, []);

  const zoomAt = (factor: number, cx: number, cy: number) => setView((v) => {
    const s = Math.min(12, Math.max(0.05, v.s * factor));
    const k = s / v.s;
    return { s, x: cx - (cx - v.x) * k, y: cy - (cy - v.y) * k };
  });
  const zoomCenter = (factor: number) => {
    const el = box.current;
    if (el) zoomAt(factor, el.clientWidth / 2, el.clientHeight / 2);
  };

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      zoomAt(Math.exp(-e.deltaY * 0.0015), e.clientX - r.left, e.clientY - r.top);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  const down = (e: RPointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('.dw-pin, .dw-tools')) return;
    drag.current = { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y, moved: false };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const move = (e: RPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    const dx = e.clientX - d.x, dy = e.clientY - d.y;
    if (!d.moved && Math.hypot(dx, dy) < 5) return;
    d.moved = true;
    setView((v) => ({ ...v, x: d.vx + dx, y: d.vy + dy }));
  };
  const up = (e: RPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    drag.current = null;
    if (!d || d.moved) return;
    const r = sheet.current?.getBoundingClientRect();
    if (!r) return;
    const x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height;
    if (placing) {
      if (x >= 0 && x <= 1 && y >= 0 && y <= 1) onPlace(Number(x.toFixed(6)), Number(y.toFixed(6)));
    } else onSelect(null);
  };

  return (
    <div className={`dw-box${placing ? ' placing' : ''}`} ref={box} onPointerDown={down} onPointerMove={move} onPointerUp={up}
      role="application" aria-label={L("Drawing sheet — drag to pan, scroll to zoom")}>
      <div className="dw-stage" style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.s})` }}>
        <div className="dw-sheet" ref={sheet} style={size ? { width: size.w, height: size.h } : undefined}>
          {isPdf
            ? <canvas ref={canvas} />
            : <img src={url} alt="Drawing sheet" draggable={false}
                onLoad={(e) => { const i = e.currentTarget; setSize({ w: i.naturalWidth, h: i.naturalHeight }); fit(i.naturalWidth, i.naturalHeight); }}
                onError={() => setError('The sheet image could not be loaded')} />}
          {size && pins.map((p) => (
            <button key={p.id} type="button" className={`dw-pin t-${p.entity_type}${p.is_open ? '' : ' closed'}${p.needs_check ? ' check' : ''}${p.id === selectedId ? ' sel' : ''}`}
              style={{ left: `${p.x * 100}%`, top: `${p.y * 100}%`, transform: `translate(-50%, -100%) scale(${1 / view.s})` }}
              title={`${p.label ?? ''}${p.needs_check ? ' — position to be checked' : ''}`} aria-label={`${L("Pin:")} ${p.label ?? p.entity_type}`}
              onClick={(e) => { e.stopPropagation(); onSelect(p); }}>
              <span>{PIN_LETTER[p.entity_type]}</span>
            </button>
          ))}
        </div>
      </div>
      {!size && !error && <div className="dw-msg">{L("Loading the sheet…")}</div>}
      {error && <div className="dw-msg error">{error}</div>}
      <div className="dw-tools">
        <button type="button" className="icon-btn" aria-label={L("Zoom in")} onClick={() => zoomCenter(1.4)}><Plus size={16} /></button>
        <button type="button" className="icon-btn" aria-label={L("Zoom out")} onClick={() => zoomCenter(1 / 1.4)}><Minus size={16} /></button>
        <button type="button" className="icon-btn" aria-label={L("Fit to screen")} onClick={() => size && fit(size.w, size.h)}><Maximize size={16} /></button>
      </div>
      {overlay}
    </div>
  );
}
