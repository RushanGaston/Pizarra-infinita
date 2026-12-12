import Konva from 'konva';
import { getStroke } from 'perfect-freehand';
import type { Board, ImageItem, Item, Stroke, View } from './types';
import { Ruler, type Pt } from './ruler';
import { uid } from './util';

export type Tool = 'select' | 'pen' | 'eraser' | 'pan';

type Mode =
  | { kind: 'draw'; pid: number; pts: number[]; line: Konva.Line; pen: boolean; snap: ((q: Pt) => Pt) | null; start: Pt }
  | { kind: 'erase'; pid: number; changed: boolean }
  | { kind: 'pan'; pid: number; last: Pt }
  | { kind: 'pinch'; ids: [number, number]; d0: number; m0: Pt; v0: View }
  | { kind: 'ruler'; pid: number; last: Pt }
  | { kind: 'rulerRotate'; pid: number }
  | { kind: 'rulerTwo'; ids: [number, number]; a0: number; m0: Pt; ang0: number; c0: Pt }
  | { kind: 'box'; pid: number; start: Pt; rect: Konva.Rect }
  | null;

const MIN_SCALE = 0.05;
const MAX_SCALE = 8;

function outline(s: Pick<Stroke, 'points' | 'size' | 'pen' | 'straight'>): number[] {
  const p = s.points;
  const pts: number[][] = [];
  for (let i = 0; i < p.length; i += 3) pts.push([p[i], p[i + 1], p[i + 2]]);
  return getStroke(pts, {
    size: s.size,
    thinning: s.straight ? 0 : 0.6,
    smoothing: 0.5,
    streamline: s.straight ? 0 : 0.4,
    simulatePressure: !s.pen && !s.straight,
    last: true,
  }).flat();
}

function distToSeg(px: number, py: number, ax: number, ay: number, bx: number, by: number) {
  const dx = bx - ax;
  const dy = by - ay;
  const l2 = dx * dx + dy * dy;
  let t = l2 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

export class BoardView {
  readonly stage: Konva.Stage;
  private content = new Konva.Layer();
  private imagesG = new Konva.Group();
  private strokesG = new Konva.Group();
  private overlay = new Konva.Layer();
  private tr: Konva.Transformer;
  readonly ruler: Ruler;
  board!: Board;
  view: View = { x: 0, y: 0, scale: 1 };
  tool: Tool = 'pen';
  color = '#1a1a1a';
  size = 4;
  onChange: (b: Board) => void = () => {};
  onViewChange: (v: View) => void = () => {};
  private nodes = new Map<string, Konva.Shape>();
  private pointers = new Map<number, { x: number; y: number; type: string }>();
  private mode: Mode = null;
  private undoStack: string[] = [];
  private redoStack: string[] = [];

  constructor(private el: HTMLDivElement, private loadImage: (asset: string) => Promise<CanvasImageSource | null>) {
    this.stage = new Konva.Stage({ container: el, width: el.clientWidth, height: el.clientHeight });
    this.content.add(this.imagesG, this.strokesG);
    this.tr = new Konva.Transformer({
      rotateEnabled: true,
      keepRatio: true,
      shouldOverdrawWholeArea: true,
      anchorSize: 14,
      borderStroke: '#2b6fd6',
      anchorStroke: '#2b6fd6',
      enabledAnchors: ['top-left', 'top-right', 'bottom-left', 'bottom-right'],
    });
    this.content.add(this.tr);
    this.stage.add(this.content, this.overlay);
    this.ruler = new Ruler(this.overlay, el.clientWidth, el.clientHeight);

    new ResizeObserver(() => this.stage.size({ width: el.clientWidth, height: el.clientHeight })).observe(el);

    el.addEventListener('pointerdown', (e) => this.down(e));
    el.addEventListener('pointermove', (e) => this.move(e));
    el.addEventListener('pointerup', (e) => this.up(e));
    el.addEventListener('pointercancel', (e) => this.up(e));
    el.addEventListener('wheel', (e) => this.wheel(e), { passive: false });
    el.addEventListener('contextmenu', (e) => e.preventDefault());

    // Selección por toque/clic sobre un elemento (solo con la herramienta Seleccionar).
    this.content.on('click tap', (e) => {
      if (this.tool !== 'select') return;
      const node = e.target;
      if (!this.nodes.has(node.id())) return;
      const sel = this.tr.nodes();
      const additive = (e.evt as MouseEvent).shiftKey;
      this.select(additive ? (sel.includes(node) ? sel.filter((n) => n !== node) : [...sel, node]) : [node]);
    });
    this.content.on('dragstart transformstart', () => this.pushUndo());
    this.content.on('dragend transformend', () => this.writeBack());
  }

  // ---------- Carga y renderizado ----------

  load(board: Board) {
    this.board = board;
    this.undoStack = [];
    this.redoStack = [];
    this.view = board.view ?? { x: 0, y: 0, scale: 1 };
    this.renderAll();
    this.applyView();
  }

  private renderAll() {
    this.tr.nodes([]);
    this.imagesG.destroyChildren();
    this.strokesG.destroyChildren();
    this.nodes.clear();
    for (const it of this.board.items) this.addNode(it);
    this.setDraggable();
    this.content.batchDraw();
  }

  private addNode(it: Item) {
    let node: Konva.Shape;
    if (it.type === 'stroke') {
      node = new Konva.Line({
        id: it.id, x: it.x, y: it.y, points: outline(it), closed: true, fill: it.color, perfectDrawEnabled: false,
      });
      this.strokesG.add(node);
    } else {
      const img = new Konva.Image({
        id: it.id, x: it.x, y: it.y, width: it.w, height: it.h, rotation: it.rotation, image: undefined, fill: '#e2e2e2',
      });
      this.loadImage(it.asset).then((src) => {
        if (src) {
          img.image(src);
          img.fill('');
          this.content.batchDraw();
        }
      });
      node = img;
      this.imagesG.add(node);
    }
    this.nodes.set(it.id, node);
  }

  private setDraggable() {
    const d = this.tool === 'select';
    for (const n of this.nodes.values()) n.draggable(d);
  }

  private applyView() {
    this.content.position({ x: this.view.x, y: this.view.y });
    this.content.scale({ x: this.view.scale, y: this.view.scale });
    this.content.batchDraw();
    this.board.view = { ...this.view };
    this.onViewChange(this.view);
  }

  toWorld(p: Pt): Pt {
    return { x: (p.x - this.view.x) / this.view.scale, y: (p.y - this.view.y) / this.view.scale };
  }

  private screenPt(e: PointerEvent | WheelEvent): Pt {
    const r = this.el.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  // ---------- API ----------

  setTool(t: Tool) {
    this.tool = t;
    if (t !== 'select') this.select([]);
    this.setDraggable();
  }

  centerWorld(): Pt {
    return this.toWorld({ x: this.stage.width() / 2, y: this.stage.height() / 2 });
  }

  /** Agrega imágenes (p. ej. páginas de un PDF) en columna, centradas en `at` (pantalla) o en el centro de la vista. */
  addImages(list: { asset: string; w: number; h: number }[], at?: Pt) {
    if (!list.length) return;
    this.pushUndo();
    const c = at ? this.toWorld(at) : this.centerWorld();
    let y = c.y - list[0].h / 2;
    const added: Konva.Node[] = [];
    for (const it of list) {
      const item: ImageItem = { id: uid(), type: 'image', asset: it.asset, x: c.x - it.w / 2, y, w: it.w, h: it.h, rotation: 0 };
      y += it.h + 24;
      this.board.items.push(item);
      this.addNode(item);
      added.push(this.nodes.get(item.id)!);
    }
    this.setDraggable();
    this.commit();
    if (this.tool === 'select') this.select(added);
  }

  deleteSelected() {
    const ids = new Set(this.tr.nodes().map((n) => n.id()));
    if (!ids.size) return;
    this.pushUndo();
    this.board.items = this.board.items.filter((i) => !ids.has(i.id));
    this.renderAll();
    this.commit();
  }

  /** La imagen seleccionada, si la selección es exactamente una imagen. */
  get selectedImage(): ImageItem | null {
    const sel = this.tr.nodes();
    if (sel.length !== 1) return null;
    const it = this.board.items.find((i) => i.id === sel[0].id());
    return it?.type === 'image' ? it : null;
  }

  /** Reemplaza datos de una imagen (p. ej. tras recortarla) como un paso deshacible. */
  updateImage(id: string, patch: Partial<Omit<ImageItem, 'id' | 'type'>>) {
    const it = this.board.items.find((i) => i.id === id);
    if (it?.type !== 'image') return;
    this.pushUndo();
    Object.assign(it, patch);
    this.renderAll();
    this.commit();
    const n = this.nodes.get(id);
    if (n && this.tool === 'select') this.select([n]);
  }

  get hasSelection() {
    return this.tr.nodes().length > 0;
  }

  undo() {
    const prev = this.undoStack.pop();
    if (prev === undefined) return;
    this.redoStack.push(JSON.stringify(this.board.items));
    this.board.items = JSON.parse(prev);
    this.renderAll();
    this.commit();
  }

  redo() {
    const next = this.redoStack.pop();
    if (next === undefined) return;
    this.undoStack.push(JSON.stringify(this.board.items));
    this.board.items = JSON.parse(next);
    this.renderAll();
    this.commit();
  }

  private pushUndo() {
    this.undoStack.push(JSON.stringify(this.board.items));
    if (this.undoStack.length > 100) this.undoStack.shift();
    this.redoStack = [];
  }

  private commit() {
    this.board.updatedAt = Date.now();
    this.onChange(this.board);
  }

  private select(nodes: Konva.Node[]) {
    this.tr.nodes(nodes);
    // Redimensionar/rotar solo con una imagen sola; con trazos o varios elementos, solo mover.
    const single = nodes.length === 1 && nodes[0] instanceof Konva.Image;
    this.tr.resizeEnabled(single);
    this.tr.rotateEnabled(single);
    this.content.batchDraw();
    this.el.dispatchEvent(new CustomEvent('selectionchange'));
  }

  private writeBack() {
    for (const n of this.tr.nodes()) {
      const it = this.board.items.find((i) => i.id === n.id());
      if (!it) continue;
      if (it.type === 'image') {
        const img = n as Konva.Image;
        it.w = img.width() * img.scaleX();
        it.h = img.height() * img.scaleY();
        img.size({ width: it.w, height: it.h });
        img.scale({ x: 1, y: 1 });
        it.x = img.x();
        it.y = img.y();
        it.rotation = img.rotation();
      } else {
        it.x = n.x();
        it.y = n.y();
      }
    }
    this.commit();
  }

  // ---------- Entrada ----------

  private penActive() {
    for (const p of this.pointers.values()) if (p.type === 'pen') return true;
    return false;
  }

  private down(e: PointerEvent) {
    const p = this.screenPt(e);
    // Rechazo de palma: con el lápiz apoyado se ignoran los toques.
    if (e.pointerType === 'touch' && this.penActive()) return;
    if (e.pointerType === 'mouse' && e.button !== 0 && e.button !== 1) return;
    this.pointers.set(e.pointerId, { ...p, type: e.pointerType });
    // Sobre un elemento con Seleccionar no se captura el puntero: si no, Konva no recibe el pointerup y no dispara 'click'/'tap'.
    const onItem = this.tool === 'select' && this.stage.getIntersection(p)?.getLayer() === this.content;
    if (!onItem) {
      try {
        this.el.setPointerCapture(e.pointerId);
      } catch { /* puede fallar si el puntero ya se soltó */ }
    }

    // Si llega el lápiz mientras un dedo paneaba, el lápiz tiene prioridad.
    if (e.pointerType === 'pen' && this.mode && (this.mode.kind === 'pan' || this.mode.kind === 'pinch')) this.mode = null;

    const touches = [...this.pointers.entries()].filter(([, v]) => v.type === 'touch');

    // Segundo dedo: rotar la regla si ambos están sobre ella, si no, zoom con pellizco.
    if (e.pointerType === 'touch' && touches.length === 2) {
      const [[ida, a], [idb, b]] = touches;
      const m0 = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      if (this.mode?.kind === 'ruler' || (this.ruler.hit(a) && this.ruler.hit(b))) {
        this.mode = {
          kind: 'rulerTwo', ids: [ida, idb], a0: Math.atan2(b.y - a.y, b.x - a.x), m0,
          ang0: this.ruler.angle, c0: { x: this.ruler.cx, y: this.ruler.cy },
        };
      } else {
        this.cancelDraw();
        this.mode = { kind: 'pinch', ids: [ida, idb], d0: Math.hypot(b.x - a.x, b.y - a.y), m0, v0: { ...this.view } };
      }
      return;
    }
    if (this.mode) return;

    const hit = this.ruler.hit(p);
    if (hit === 'rotate' && e.pointerType !== 'touch') return void (this.mode = { kind: 'rulerRotate', pid: e.pointerId });
    if (hit) return void (this.mode = { kind: 'ruler', pid: e.pointerId, last: p });

    if (this.tool === 'select') {
      const target = this.stage.getIntersection(p);
      if (target && target.getLayer() === this.content) return; // Konva maneja arrastre/transformación
    }

    const isTouch = e.pointerType === 'touch';
    const middle = e.pointerType === 'mouse' && e.button === 1;
    if (this.tool === 'pan' || isTouch || middle) return void (this.mode = { kind: 'pan', pid: e.pointerId, last: p });

    if (this.tool === 'pen') return this.startDraw(e, p);
    if (this.tool === 'eraser') {
      this.pushUndo();
      this.mode = { kind: 'erase', pid: e.pointerId, changed: false };
      return this.eraseAt(p);
    }
    if (this.tool === 'select') {
      const rect = new Konva.Rect({ x: p.x, y: p.y, width: 0, height: 0, fill: 'rgba(43,111,214,0.12)', stroke: '#2b6fd6', strokeWidth: 1 });
      this.overlay.add(rect);
      this.mode = { kind: 'box', pid: e.pointerId, start: p, rect };
    }
  }

  private move(e: PointerEvent) {
    const ptr = this.pointers.get(e.pointerId);
    if (!ptr) return;
    const p = this.screenPt(e);
    ptr.x = p.x;
    ptr.y = p.y;
    const m = this.mode;
    if (!m) return;

    switch (m.kind) {
      case 'draw': {
        if (m.pid !== e.pointerId) return;
        const evs = e.getCoalescedEvents?.() ?? [e];
        if (m.snap) {
          // Trazo recto: solo inicio y fin proyectados sobre el borde de la regla.
          const a = this.toWorld(m.snap(m.start));
          const b = this.toWorld(m.snap(p));
          m.pts = [a.x, a.y, 0.5, b.x, b.y, 0.5];
        } else {
          for (const ev of evs) {
            const w = this.toWorld(this.screenPt(ev));
            m.pts.push(w.x, w.y, m.pen ? ev.pressure || 0.5 : 0.5);
          }
        }
        m.line.points(outline({ points: m.pts, size: this.size, pen: m.pen, straight: !!m.snap }));
        this.content.batchDraw();
        break;
      }
      case 'erase':
        if (m.pid === e.pointerId) this.eraseAt(p);
        break;
      case 'pan':
        if (m.pid !== e.pointerId) return;
        this.view.x += p.x - m.last.x;
        this.view.y += p.y - m.last.y;
        m.last = p;
        this.applyView();
        break;
      case 'pinch': {
        const a = this.pointers.get(m.ids[0]);
        const b = this.pointers.get(m.ids[1]);
        if (!a || !b) return;
        const d = Math.hypot(b.x - a.x, b.y - a.y);
        const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        const s = Math.min(MAX_SCALE, Math.max(MIN_SCALE, (m.v0.scale * d) / m.d0));
        const wx = (m.m0.x - m.v0.x) / m.v0.scale;
        const wy = (m.m0.y - m.v0.y) / m.v0.scale;
        this.view = { x: mid.x - wx * s, y: mid.y - wy * s, scale: s };
        this.applyView();
        break;
      }
      case 'ruler':
        if (m.pid !== e.pointerId) return;
        this.ruler.cx += p.x - m.last.x;
        this.ruler.cy += p.y - m.last.y;
        m.last = p;
        this.ruler.update();
        break;
      case 'rulerRotate':
        if (m.pid !== e.pointerId) return;
        this.ruler.setAngle((Math.atan2(p.y - this.ruler.cy, p.x - this.ruler.cx) * 180) / Math.PI);
        break;
      case 'rulerTwo': {
        const a = this.pointers.get(m.ids[0]);
        const b = this.pointers.get(m.ids[1]);
        if (!a || !b) return;
        const ang = Math.atan2(b.y - a.y, b.x - a.x);
        this.ruler.cx = m.c0.x + (a.x + b.x) / 2 - m.m0.x;
        this.ruler.cy = m.c0.y + (a.y + b.y) / 2 - m.m0.y;
        this.ruler.setAngle(m.ang0 + ((ang - m.a0) * 180) / Math.PI);
        break;
      }
      case 'box': {
        if (m.pid !== e.pointerId) return;
        m.rect.position({ x: Math.min(m.start.x, p.x), y: Math.min(m.start.y, p.y) });
        m.rect.size({ width: Math.abs(p.x - m.start.x), height: Math.abs(p.y - m.start.y) });
        this.overlay.batchDraw();
        break;
      }
    }
  }

  private up(e: PointerEvent) {
    if (!this.pointers.has(e.pointerId)) return;
    this.pointers.delete(e.pointerId);
    const m = this.mode;
    if (!m) return;
    if ('ids' in m) {
      if (m.ids.includes(e.pointerId)) this.mode = null;
      return;
    }
    if (m.pid !== e.pointerId) return;
    this.mode = null;

    if (m.kind === 'draw') {
      m.line.destroy();
      if (m.pts.length < 6) {
        // Toque sin movimiento: punto.
        m.pts.push(m.pts[0] + 0.01, m.pts[1] + 0.01, m.pts[2]);
      }
      this.pushUndo();
      const s: Stroke = {
        id: uid(), type: 'stroke', points: m.pts, x: 0, y: 0, color: this.color, size: this.size, pen: m.pen,
        ...(m.snap ? { straight: true } : {}),
      };
      this.board.items.push(s);
      this.addNode(s);
      this.content.batchDraw();
      this.commit();
    } else if (m.kind === 'erase') {
      if (m.changed) this.commit();
      else this.undoStack.pop();
    } else if (m.kind === 'box') {
      const r = m.rect.getClientRect();
      m.rect.destroy();
      this.overlay.batchDraw();
      if (r.width < 4 && r.height < 4) return this.select([]);
      const sel: Konva.Node[] = [];
      for (const n of this.nodes.values()) {
        const b = n.getClientRect();
        if (b.x >= r.x && b.y >= r.y && b.x + b.width <= r.x + r.width && b.y + b.height <= r.y + r.height) sel.push(n);
      }
      this.select(sel);
    }
  }

  private startDraw(e: PointerEvent, p: Pt) {
    const pen = e.pointerType === 'pen';
    const snap = this.ruler.snapper(p, (this.size * this.view.scale) / 2);
    const start = snap ? snap(p) : p;
    const w = this.toWorld(start);
    const line = new Konva.Line({ closed: true, fill: this.color, listening: false, perfectDrawEnabled: false });
    this.strokesG.add(line);
    this.mode = { kind: 'draw', pid: e.pointerId, pts: [w.x, w.y, pen ? e.pressure || 0.5 : 0.5], line, pen, snap, start: p };
  }

  private cancelDraw() {
    if (this.mode?.kind === 'draw') {
      this.mode.line.destroy();
      this.content.batchDraw();
    }
    this.mode = null;
  }

  private eraseAt(sp: Pt) {
    const m = this.mode;
    if (m?.kind !== 'erase') return;
    const w = this.toWorld(sp);
    const r = 10 / this.view.scale;
    const remove = new Set<string>();
    for (const it of this.board.items) {
      if (it.type !== 'stroke') continue;
      const x = w.x - it.x;
      const y = w.y - it.y;
      const tol = r + it.size / 2;
      const p = it.points;
      for (let i = 0; i < p.length - 3; i += 3) {
        if (distToSeg(x, y, p[i], p[i + 1], p[i + 3], p[i + 4]) <= tol) {
          remove.add(it.id);
          break;
        }
      }
    }
    if (!remove.size) return;
    m.changed = true;
    this.board.items = this.board.items.filter((i) => !remove.has(i.id));
    for (const id of remove) {
      this.nodes.get(id)?.destroy();
      this.nodes.delete(id);
    }
    this.content.batchDraw();
  }

  private wheel(e: WheelEvent) {
    e.preventDefault();
    const p = this.screenPt(e);
    if (e.shiftKey) {
      this.view.x -= e.deltaY;
      this.view.y -= e.deltaX;
    } else {
      const s0 = this.view.scale;
      const s = Math.min(MAX_SCALE, Math.max(MIN_SCALE, s0 * Math.exp(-e.deltaY * 0.0015)));
      this.view.x = p.x - ((p.x - this.view.x) * s) / s0;
      this.view.y = p.y - ((p.y - this.view.y) * s) / s0;
      this.view.scale = s;
    }
    this.applyView();
  }
}
