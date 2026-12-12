import Konva from 'konva';
import { getStroke } from 'perfect-freehand';
import type { Board, ImageItem, Item, Stroke, View } from './types';
import { Ruler, type Pt } from './ruler';
import { uid } from './util';
import { cutStroke, distToSeg, inPolygon, strokeBox, type Box } from './geom';

export type Tool = 'select' | 'lasso' | 'pen' | 'highlighter' | 'eraser' | 'eraserPartial' | 'pan';

/** Opacidad de los trazos de resaltador (se combinan en modo "multiplicar" para no tapar la tinta). */
const HL_OPACITY = 0.45;
/** Radio del borrador, en px de pantalla. */
const ERASER_R = 10;
/** Distancia (px de pantalla) a la que se activan las guías de alineación. */
const SNAP_PX = 6;

type Mode =
  | { kind: 'draw'; pid: number; pts: number[]; line: Konva.Line; pen: boolean; snap: ((q: Pt) => Pt) | null; start: Pt }
  | { kind: 'erase'; pid: number; changed: boolean; partial: boolean; last: Pt; cursor: Konva.Circle | null }
  | { kind: 'pan'; pid: number; last: Pt }
  | { kind: 'pinch'; ids: [number, number]; d0: number; m0: Pt; v0: View }
  | { kind: 'ruler'; pid: number; last: Pt }
  | { kind: 'rulerRotate'; pid: number }
  | { kind: 'rulerTwo'; ids: [number, number]; a0: number; m0: Pt; ang0: number; c0: Pt }
  | { kind: 'box'; pid: number; start: Pt; rect: Konva.Rect }
  | { kind: 'lasso'; pid: number; pts: number[]; line: Konva.Line }
  | null;

/** Caja de referencia para las guías; `img` indica si es una imagen (las únicas que cuentan para el espaciado). */
interface Ref extends Box {
  img: boolean;
}

/** Estado del arrastre de una selección, para las guías de alineación y espaciado. */
interface DragSnap {
  start: Map<Konva.Node, Pt>;
  box: Box;
  others: Ref[];
  memo: { dx: number; dy: number; sx: number; sy: number } | null;
}

/** Par de cajas cuyo hueco se marca como "igual"; null = el elemento que se está moviendo. */
type Pair = [Box | null, Box | null];
/** Corrección por espaciado equidistante en un eje. */
interface SpaceSnap {
  d: number;
  pairs: Pair[];
}

const MIN_SCALE = 0.05;
const MAX_SCALE = 8;

function outline(s: Pick<Stroke, 'points' | 'size' | 'pen' | 'straight' | 'highlight'>): number[] {
  const p = s.points;
  const pts: number[][] = [];
  for (let i = 0; i < p.length; i += 3) pts.push([p[i], p[i + 1], p[i + 2]]);
  const even = s.straight || s.highlight; // ancho constante
  return getStroke(pts, {
    size: s.size,
    thinning: even ? 0 : 0.6,
    smoothing: 0.5,
    streamline: s.straight ? 0 : 0.4,
    simulatePressure: !s.pen && !even,
    last: true,
  }).flat();
}

function strokeStyle(s: Pick<Stroke, 'color' | 'highlight'>) {
  return s.highlight
    ? { fill: s.color, opacity: HL_OPACITY, globalCompositeOperation: 'multiply' as const }
    : { fill: s.color, opacity: 1, globalCompositeOperation: 'source-over' as const };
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
  private lastRestyle = 0;
  private dragSnap: DragSnap | null = null;
  private cancelingGesture = false;
  private guides = new Konva.Group({ listening: false });
  /** Toque en curso con el dedo (o clic con ✋) que puede terminar seleccionando una imagen. */
  private tap: { pid: number; id: string | null; p: Pt; t: number } | null = null;
  /** Último toque sobre una imagen, para detectar el doble toque. */
  private lastTap: { id: string; t: number } | null = null;
  /** true si la selección actual está bloqueada. */
  private selLocked = false;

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
    this.overlay.add(this.guides);
    this.ruler = new Ruler(this.overlay, el.clientWidth, el.clientHeight);

    new ResizeObserver(() => this.stage.size({ width: el.clientWidth, height: el.clientHeight })).observe(el);

    // En fase de captura (antes que Konva): decide si el dedo puede arrastrar/redimensionar la selección.
    el.addEventListener('pointerdown', (e) => this.gate(e), true);
    el.addEventListener('pointerdown', (e) => this.down(e));
    el.addEventListener('pointermove', (e) => this.move(e));
    el.addEventListener('pointerup', (e) => this.up(e));
    el.addEventListener('pointercancel', (e) => this.up(e));
    el.addEventListener('wheel', (e) => this.wheel(e), { passive: false });
    el.addEventListener('contextmenu', (e) => e.preventDefault());

    // Selección por toque/clic sobre un elemento (solo con las herramientas de selección).
    this.content.on('click tap', (e) => {
      if (!this.selecting) return;
      const node = e.target;
      if (!this.nodes.has(node.id())) return;
      const sel = this.tr.nodes();
      const additive = (e.evt as MouseEvent).shiftKey;
      this.select(additive ? (sel.includes(node) ? sel.filter((n) => n !== node) : [...sel, node]) : [node]);
    });
    // Doble clic/toque sobre una imagen (herramientas de selección): recorte rectangular.
    this.content.on('dblclick dbltap', (e) => {
      if (!this.selecting) return;
      const node = e.target;
      if (node instanceof Konva.Image && this.nodes.get(node.id()) === node) this.imageDouble(node);
    });
    // El Transformer emite transformstart/transformend sin propagarlos a la capa: hay que escucharlos en él.
    this.tr.on('transformstart', () => this.pushUndo());
    this.tr.on('transformend', () => {
      if (this.cancelingGesture) return;
      this.writeBack();
    });
    // Varios nodos disparan dragstart/dragend; se toma el primero y el último.
    this.content.on('dragstart', (e) => {
      // Con dos dedos apoyados es zoom, no arrastre: se anula el arrastre que Konva haya empezado.
      if (this.mode?.kind === 'pinch' || this.mode?.kind === 'rulerTwo') return this.cancelGesture();
      if (this.dragSnap) return;
      this.pushUndo();
      this.startDragSnap(e.target);
    });
    this.content.on('dragend', () => {
      if (!this.dragSnap || [...this.dragSnap.start.keys()].some((n) => n.isDragging())) return;
      const moved = [...this.dragSnap.start.keys()];
      this.endDragSnap();
      this.writeBack(moved);
    });
  }

  // ---------- Carga y renderizado ----------

  /** true mientras el usuario está dibujando, moviendo o transformando algo. */
  get busy(): boolean {
    return this.pointers.size > 0 || this.mode !== null || Konva.isDragging() || this.tr.isTransforming();
  }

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
        id: it.id, x: it.x, y: it.y, points: outline(it), closed: true, perfectDrawEnabled: false, ...strokeStyle(it),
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

  private get selecting() {
    return this.tool === 'select' || this.tool === 'lasso';
  }

  private item(id: string): Item | undefined {
    return this.board.items.find((i) => i.id === id);
  }

  private isLocked(id: string): boolean {
    return !!this.item(id)?.locked;
  }

  private setDraggable() {
    const d = this.selecting;
    for (const [id, n] of this.nodes) n.draggable(d && !this.isLocked(id));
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
    if (!this.selecting) this.select([]);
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
    if (this.selecting) this.select(added);
  }

  deleteSelected() {
    const ids = new Set(this.tr.nodes().map((n) => n.id()).filter((id) => !this.isLocked(id)));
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
    const it = this.item(sel[0].id());
    return it?.type === 'image' && !it.locked ? it : null;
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
    if (n && this.selecting) this.select([n]);
  }

  get hasSelection() {
    return this.tr.nodes().length > 0;
  }

  /** Trazos seleccionados. */
  get selectedStrokes(): Stroke[] {
    const ids = new Set(this.tr.nodes().map((n) => n.id()));
    if (!ids.size) return [];
    return this.board.items.filter((i): i is Stroke => i.type === 'stroke' && !i.locked && ids.has(i.id));
  }

  /** true si hay selección y está toda bloqueada. */
  get selectionLocked(): boolean {
    const sel = this.tr.nodes();
    return sel.length > 0 && sel.every((n) => this.isLocked(n.id()));
  }

  /** Bloquea la selección (o la desbloquea, si ya está toda bloqueada). */
  toggleLockSelected() {
    const sel = this.tr.nodes();
    if (!sel.length) return;
    const lock = !this.selectionLocked;
    this.pushUndo();
    for (const n of sel) {
      const it = this.item(n.id());
      if (!it) continue;
      if (lock) it.locked = true;
      else delete it.locked;
    }
    this.setDraggable();
    this.select(sel);
    this.commit();
  }

  /** Copia (independiente del tablero) de los elementos seleccionados, en orden de dibujo. */
  copySelection(): Item[] {
    const ids = new Set(this.tr.nodes().map((n) => n.id()));
    return this.board.items.filter((i) => ids.has(i.id)).map((i) => structuredClone(i));
  }

  /**
   * Pega elementos copiados con ids nuevos y sin bloqueo. Si el original está a la vista, la copia
   * se corre `n` pasos en diagonal; si no, se centra en la vista. Devuelve los nodos pegados.
   */
  pasteItems(items: Item[], n: number): Konva.Node[] {
    if (!items.length) return [];
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const it of items) {
      const b = it.type === 'stroke' ? strokeBox(it) : { x: it.x, y: it.y, width: it.w, height: it.h };
      x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y);
      x1 = Math.max(x1, b.x + b.width); y1 = Math.max(y1, b.y + b.height);
    }
    const tl = this.toWorld({ x: 0, y: 0 });
    const br = this.toWorld({ x: this.stage.width(), y: this.stage.height() });
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
    let dx: number, dy: number;
    if (cx > tl.x && cx < br.x && cy > tl.y && cy < br.y) {
      dx = dy = (24 * n) / this.view.scale;
    } else {
      const c = this.centerWorld();
      dx = c.x - cx;
      dy = c.y - cy;
    }
    this.pushUndo();
    const added: Konva.Node[] = [];
    for (const src of items) {
      const it = { ...structuredClone(src), id: uid(), x: src.x + dx, y: src.y + dy };
      delete it.locked;
      this.board.items.push(it);
      this.addNode(it);
      added.push(this.nodes.get(it.id)!);
    }
    this.setDraggable();
    this.content.batchDraw();
    this.commit();
    return added;
  }

  /** Selecciona nodos (p. ej. lo recién pegado). */
  selectNodes(nodes: Konva.Node[]) {
    if (this.selecting) this.select(nodes);
  }

  /** Cambia color y/o grosor de los trazos seleccionados. Cambios seguidos (p. ej. arrastrar el grosor) son un solo paso de deshacer. */
  restyleSelected(patch: { color?: string; size?: number }) {
    const strokes = this.selectedStrokes;
    if (!strokes.length) return;
    const now = Date.now();
    if (now - this.lastRestyle > 800) this.pushUndo();
    this.lastRestyle = now;
    for (const s of strokes) {
      if (patch.color) s.color = patch.color;
      if (patch.size) s.size = patch.size;
      const node = this.nodes.get(s.id) as Konva.Line;
      node.setAttrs({ points: outline(s), ...strokeStyle(s) });
    }
    this.tr.forceUpdate();
    this.content.batchDraw();
    this.commit();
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
    // Si la selección mezcla bloqueados y no bloqueados, se dejan afuera los bloqueados
    // (p. ej. un lazo sobre apuntes escritos encima de un PDF bloqueado toma solo los apuntes).
    const free = nodes.filter((n) => !this.isLocked(n.id()));
    if (free.length) nodes = free;
    const locked = nodes.length > 0 && !free.length;
    this.selLocked = locked;
    this.tr.nodes(nodes);
    // Redimensionar/rotar solo con una imagen sola; con trazos o varios elementos, solo mover.
    const single = !locked && nodes.length === 1 && nodes[0] instanceof Konva.Image;
    this.tr.resizeEnabled(single);
    this.tr.rotateEnabled(single);
    // Bloqueado: marco gris punteado y sin arrastre desde el marco.
    this.tr.listening(!locked);
    this.tr.borderStroke(locked ? '#888' : '#2b6fd6');
    this.tr.borderDash(locked ? [6, 4] : []);
    this.content.batchDraw();
    this.el.dispatchEvent(new CustomEvent('selectionchange'));
  }

  /**
   * Anula un arrastre o una transformación en curso (p. ej. si se apoya un segundo dedo para hacer zoom):
   * los elementos vuelven a lo que dice el modelo y se descarta el paso de deshacer que se había apilado.
   */
  private cancelGesture() {
    const dragging = [...this.nodes.values()].filter((n) => n.isDragging());
    const transforming = this.tr.isTransforming();
    if (!dragging.length && !transforming) return;
    this.cancelingGesture = true;
    try {
      if (dragging.length && this.dragSnap) this.undoStack.pop(); // el de dragstart
      if (transforming) this.undoStack.pop(); // el de transformstart
      this.endDragSnap();
      for (const n of dragging) n.stopDrag();
      if (this.tr.isDragging()) this.tr.stopDrag();
      if (transforming) this.tr.stopTransform();
      for (const n of [...dragging, ...this.tr.nodes()]) {
        const it = this.board.items.find((i) => i.id === n.id());
        if (!it) continue;
        n.position({ x: it.x, y: it.y });
        if (it.type === 'image') n.setAttrs({ width: it.w, height: it.h, rotation: it.rotation, scaleX: 1, scaleY: 1 });
      }
      this.tr.forceUpdate();
      this.content.batchDraw();
    } finally {
      this.cancelingGesture = false;
    }
  }

  private writeBack(nodes: Konva.Node[] = this.tr.nodes()) {
    for (const n of nodes) {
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
    const quick = this.quick(e);
    const onSel = quick && this.onSelection(p);
    // Sobre un elemento con Seleccionar no se captura el puntero: si no, Konva no recibe el pointerup y no dispara 'click'/'tap'.
    const onItem = onSel || (this.selecting && this.stage.getIntersection(p)?.getLayer() === this.content);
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
        this.tap = null;
        this.cancelDraw();
        this.cancelGesture();
        this.mode = { kind: 'pinch', ids: [ida, idb], d0: Math.hypot(b.x - a.x, b.y - a.y), m0, v0: { ...this.view } };
      }
      return;
    }
    if (this.mode) return;

    const hit = this.ruler.hit(p);
    if (hit === 'rotate' && e.pointerType !== 'touch') return void (this.mode = { kind: 'rulerRotate', pid: e.pointerId });
    if (hit) return void (this.mode = { kind: 'ruler', pid: e.pointerId, last: p });

    if (quick) {
      this.tap = { pid: e.pointerId, id: this.imageAt(p)?.id() ?? null, p, t: Date.now() };
      if (onSel) return; // Konva mueve o redimensiona la imagen seleccionada
    }

    if (this.selecting) {
      const target = this.stage.getIntersection(p);
      if (target && target.getLayer() === this.content) return; // Konva maneja arrastre/transformación
    }

    const isTouch = e.pointerType === 'touch';
    const middle = e.pointerType === 'mouse' && e.button === 1;
    if (this.tool === 'pan' || isTouch || middle) return void (this.mode = { kind: 'pan', pid: e.pointerId, last: p });

    if (this.tool === 'pen' || this.tool === 'highlighter') return this.startDraw(e, p);
    if (this.tool === 'eraser' || this.tool === 'eraserPartial') {
      this.pushUndo();
      const partial = this.tool === 'eraserPartial';
      const cursor = partial
        ? new Konva.Circle({ x: p.x, y: p.y, radius: ERASER_R, stroke: '#888', strokeWidth: 1, dash: [3, 3], listening: false })
        : null;
      if (cursor) this.overlay.add(cursor);
      this.mode = { kind: 'erase', pid: e.pointerId, changed: false, partial, last: this.toWorld(p), cursor };
      return this.eraseAt(p);
    }
    if (this.tool === 'lasso') {
      const line = new Konva.Line({
        points: [p.x, p.y], closed: true, fill: 'rgba(43,111,214,0.10)', stroke: '#2b6fd6', strokeWidth: 1, dash: [6, 4], listening: false,
      });
      this.overlay.add(line);
      this.mode = { kind: 'lasso', pid: e.pointerId, pts: [p.x, p.y], line };
      return;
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
        m.line.points(outline({ points: m.pts, size: this.size, pen: m.pen, straight: !!m.snap, highlight: this.tool === 'highlighter' }));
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
      case 'lasso': {
        if (m.pid !== e.pointerId) return;
        const lx = m.pts[m.pts.length - 2], ly = m.pts[m.pts.length - 1];
        if (Math.hypot(p.x - lx, p.y - ly) < 3) return;
        m.pts.push(p.x, p.y);
        m.line.points(m.pts);
        this.overlay.batchDraw();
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
    const tap = this.tap?.pid === e.pointerId ? this.tap : null;
    if (tap) {
      this.tap = null;
      const p = this.screenPt(e);
      if (e.type === 'pointerup' && Date.now() - tap.t < 400 && Math.hypot(p.x - tap.p.x, p.y - tap.p.y) < 10) this.quickTap(tap.id);
    }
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
        ...(this.tool === 'highlighter' ? { highlight: true } : {}),
      };
      this.board.items.push(s);
      this.addNode(s);
      this.content.batchDraw();
      this.commit();
    } else if (m.kind === 'erase') {
      m.cursor?.destroy();
      this.overlay.batchDraw();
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
    } else if (m.kind === 'lasso') {
      m.line.destroy();
      this.overlay.batchDraw();
      this.select(this.lassoHits(m.pts));
    }
  }

  /** Toque con el dedo (o clic con ✋) en una herramienta que no es de selección. */
  private quick(e: PointerEvent): boolean {
    if (this.selecting) return false;
    if (e.pointerType === 'touch') return !this.penActive();
    return e.pointerType === 'mouse' && e.button === 0 && this.tool === 'pan';
  }

  /** Antes que Konva: el dedo puede arrastrar/redimensionar la selección; el lápiz no (escribe encima). */
  private gate(e: PointerEvent) {
    if (this.selecting || !this.tr.nodes().length) return;
    const q = this.quick(e);
    this.tr.listening(q && !this.selLocked);
    for (const n of this.tr.nodes()) n.draggable(q && !this.isLocked(n.id()));
  }

  /** true si el punto (pantalla) cae sobre la selección actual o sus manijas. */
  private onSelection(p: Pt): boolean {
    const sel = this.tr.nodes();
    if (!sel.length) return false;
    for (let s: Konva.Node | null = this.stage.getIntersection(p); s; s = s.getParent()) {
      if (s === this.tr || sel.includes(s)) return true;
    }
    return false;
  }

  /** Imagen de más arriba bajo el punto (pantalla), aunque tenga trazos encima. */
  private imageAt(p: Pt): Konva.Image | null {
    const imgs = this.imagesG.getChildren();
    for (let i = imgs.length - 1; i >= 0; i--) {
      const n = imgs[i] as Konva.Image;
      const q = n.getAbsoluteTransform().copy().invert().point(p);
      if (q.x >= 0 && q.y >= 0 && q.x <= n.width() * n.scaleX() && q.y <= n.height() * n.scaleY()) return n;
    }
    return null;
  }

  /** Toque: selecciona la imagen tocada (dos toques seguidos: recorte), o suelta la selección si se tocó afuera. */
  private quickTap(id: string | null) {
    const n = id ? this.nodes.get(id) : null;
    const now = Date.now();
    if (n instanceof Konva.Image && this.lastTap?.id === n.id() && now - this.lastTap.t < 450) {
      this.lastTap = null;
      this.imageDouble(n);
    } else if (n) {
      this.select([n]);
      this.lastTap = { id: n.id(), t: now };
    } else {
      this.lastTap = null;
      if (this.tr.nodes().length) this.select([]);
    }
  }

  /** Doble toque/clic sobre una imagen: la selecciona y avisa para abrir el recorte rectangular. */
  private imageDouble(img: Konva.Image) {
    this.select([img]);
    if (!this.isLocked(img.id())) this.el.dispatchEvent(new CustomEvent('imagedouble'));
  }

  /** Elementos dentro del lazo (polígono en px de pantalla). */
  private lassoHits(poly: number[]): Konva.Node[] {
    if (poly.length < 6) return [];
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < poly.length; i += 2) {
      x0 = Math.min(x0, poly[i]); x1 = Math.max(x1, poly[i]);
      y0 = Math.min(y0, poly[i + 1]); y1 = Math.max(y1, poly[i + 1]);
    }
    if (x1 - x0 < 4 && y1 - y0 < 4) return [];
    const { x: vx, y: vy, scale: k } = this.view;
    const sel: Konva.Node[] = [];
    for (const it of this.board.items) {
      const node = this.nodes.get(it.id);
      if (!node) continue;
      const b = node.getClientRect();
      if (b.x > x1 || b.x + b.width < x0 || b.y > y1 || b.y + b.height < y0) continue;
      if (it.type === 'image') {
        // Imagen: sus cuatro esquinas dentro del lazo.
        const t = node.getAbsoluteTransform();
        const corners = [t.point({ x: 0, y: 0 }), t.point({ x: it.w, y: 0 }), t.point({ x: it.w, y: it.h }), t.point({ x: 0, y: it.h })];
        if (corners.every((c) => inPolygon(c.x, c.y, poly))) sel.push(node);
      } else {
        // Trazo: al menos el 90 % de sus puntos dentro del lazo (tolera un lazo algo impreciso).
        const p = it.points;
        let inside = 0;
        for (let i = 0; i < p.length; i += 3) if (inPolygon((p[i] + it.x) * k + vx, (p[i + 1] + it.y) * k + vy, poly)) inside++;
        if (inside >= 0.9 * (p.length / 3)) sel.push(node);
      }
    }
    return sel;
  }

  // ---------- Guías de alineación ----------

  private startDragSnap(target: Konva.Node) {
    const sel = this.tr.nodes();
    const moving = sel.includes(target) ? sel : [target];
    const start = new Map<Konva.Node, Pt>();
    let box: Box | null = null;
    for (const n of moving) {
      start.set(n, n.getAbsolutePosition());
      box = box ? union(box, n.getClientRect()) : n.getClientRect();
    }
    if (!box) return;
    // Referencias: imágenes y trazos medianos/grandes visibles (no la letra manuscrita chica).
    const W = this.stage.width(), H = this.stage.height();
    const others: Ref[] = [];
    for (const n of this.nodes.values()) {
      if (start.has(n)) continue;
      const r = n.getClientRect();
      if (r.x > W || r.y > H || r.x + r.width < 0 || r.y + r.height < 0) continue;
      const img = n instanceof Konva.Image;
      if (img || Math.max(r.width, r.height) >= 30) others.push({ ...r, img });
    }
    const snap: DragSnap = { start, box, others, memo: null };
    this.dragSnap = snap;
    for (const n of moving) {
      n.dragBoundFunc((pos) => {
        const s0 = snap.start.get(n)!;
        const d = this.snapDelta(pos.x - s0.x, pos.y - s0.y);
        return { x: s0.x + d.x, y: s0.y + d.y };
      });
    }
  }

  /** Recibe el desplazamiento crudo del arrastre y devuelve el corregido para alinear con otros elementos. */
  private snapDelta(dx: number, dy: number): Pt {
    const s = this.dragSnap!;
    if (s.memo && s.memo.dx === dx && s.memo.dy === dy) return { x: s.memo.sx, y: s.memo.sy };
    const b = { x: s.box.x + dx, y: s.box.y + dy, width: s.box.width, height: s.box.height };
    const xs = [b.x, b.x + b.width / 2, b.x + b.width];
    const ys = [b.y, b.y + b.height / 2, b.y + b.height];
    let bestX: { d: number; v: number; o: Box } | null = null;
    let bestY: { d: number; v: number; o: Box } | null = null;
    for (const o of s.others) {
      const oxs = [o.x, o.x + o.width / 2, o.x + o.width];
      const oys = [o.y, o.y + o.height / 2, o.y + o.height];
      for (const a of xs) for (const v of oxs) {
        const d = v - a;
        if (Math.abs(d) <= SNAP_PX && (!bestX || Math.abs(d) < Math.abs(bestX.d))) bestX = { d, v, o };
      }
      for (const a of ys) for (const v of oys) {
        const d = v - a;
        if (Math.abs(d) <= SNAP_PX && (!bestY || Math.abs(d) < Math.abs(bestY.d))) bestY = { d, v, o };
      }
    }
    // Espaciado equidistante entre imágenes: gana sobre la alineación si queda más cerca.
    let spX = this.spacing(b, 'x');
    let spY = this.spacing(b, 'y');
    if (spX && bestX && Math.abs(bestX.d) < Math.abs(spX.d)) spX = null;
    if (spX) bestX = null;
    if (spY && bestY && Math.abs(bestY.d) < Math.abs(spY.d)) spY = null;
    if (spY) bestY = null;
    const sx = dx + (spX?.d ?? bestX?.d ?? 0);
    const sy = dy + (spY?.d ?? bestY?.d ?? 0);
    s.memo = { dx, dy, sx, sy };

    // Dibuja las líneas punteadas sobre la posición ya corregida.
    this.guides.destroyChildren();
    const fb = { x: s.box.x + sx, y: s.box.y + sy, width: s.box.width, height: s.box.height };
    const style = { stroke: '#e0368c', strokeWidth: 1, dash: [6, 4], listening: false };
    if (bestX) {
      const y0 = Math.min(fb.y, bestX.o.y) - 12, y1 = Math.max(fb.y + fb.height, bestX.o.y + bestX.o.height) + 12;
      this.guides.add(new Konva.Line({ points: [bestX.v, y0, bestX.v, y1], ...style }));
    }
    if (bestY) {
      const x0 = Math.min(fb.x, bestY.o.x) - 12, x1 = Math.max(fb.x + fb.width, bestY.o.x + bestY.o.width) + 12;
      this.guides.add(new Konva.Line({ points: [x0, bestY.v, x1, bestY.v], ...style }));
    }
    if (spX) this.drawGaps(spX.pairs, fb, 'x');
    if (spY) this.drawGaps(spY.pairs, fb, 'y');
    this.overlay.batchDraw();
    return { x: sx, y: sy };
  }

  /**
   * Busca un desplazamiento en el eje dado que deje al elemento movido a la misma distancia de una
   * imagen vecina que la que ya hay entre otras dos imágenes de la misma fila/columna, o centrado
   * entre dos imágenes. Solo cuentan imágenes que se superponen con el movido en el otro eje.
   */
  private spacing(b: Box, axis: 'x' | 'y'): SpaceSnap | null {
    const X = axis === 'x';
    const lo = (o: Box) => (X ? o.x : o.y);
    const len = (o: Box) => (X ? o.width : o.height);
    const hi = (o: Box) => lo(o) + len(o);
    const clo = (o: Box) => (X ? o.y : o.x);
    const chi = (o: Box) => clo(o) + (X ? o.height : o.width);
    const refs = this.dragSnap!.others
      .filter((o) => o.img && clo(o) < chi(b) && chi(o) > clo(b))
      .sort((p, q) => lo(p) - lo(q));
    if (!refs.length) return null;
    // Huecos entre imágenes vecinas (sin superponerse en este eje).
    const gaps: { g: number; pair: Pair }[] = [];
    for (let i = 0; i + 1 < refs.length; i++) {
      const g = lo(refs[i + 1]) - hi(refs[i]);
      if (g > 0 && refs.every((o) => hi(o) <= hi(refs[i]) || lo(o) >= lo(refs[i + 1]))) gaps.push({ g, pair: [refs[i], refs[i + 1]] });
    }
    // Intervalo libre de otras imágenes.
    const free = (a: number, c: number) => refs.every((o) => hi(o) <= a + 0.5 || lo(o) >= c - 0.5);
    const pos = lo(b), size = len(b);
    let best: SpaceSnap | null = null;
    const offer = (target: number, pairs: Pair[]) => {
      const d = target - pos;
      if (Math.abs(d) <= SNAP_PX && (!best || Math.abs(d) < Math.abs(best.d))) best = { d, pairs };
    };
    for (const r of refs) {
      for (const { g, pair } of gaps) {
        // A continuación de r (después o antes), con el mismo hueco g.
        if (free(hi(r), hi(r) + g + size)) offer(hi(r) + g, [pair, [r, null]]);
        if (free(lo(r) - g - size, lo(r))) offer(lo(r) - g - size, [pair, [null, r]]);
      }
    }
    // Centrado entre dos imágenes vecinas.
    for (const { g, pair } of gaps) {
      if (g > size) offer(hi(pair[0]!) + (g - size) / 2, [[pair[0], null], [null, pair[1]]]);
    }
    return best;
  }

  /** Dibuja los huecos iguales como segmentos con topes. `fb`: caja final del elemento movido. */
  private drawGaps(pairs: Pair[], fb: Box, axis: 'x' | 'y') {
    const style = { stroke: '#e0368c', strokeWidth: 1, listening: false };
    for (const [p, q] of pairs) {
      const a = p ?? fb, c = q ?? fb;
      if (axis === 'x') {
        const x0 = a.x + a.width, x1 = c.x;
        const y = (Math.max(a.y, c.y) + Math.min(a.y + a.height, c.y + c.height)) / 2;
        this.guides.add(new Konva.Line({ points: [x0, y, x1, y], ...style }));
        this.guides.add(new Konva.Line({ points: [x0, y - 5, x0, y + 5], ...style }));
        this.guides.add(new Konva.Line({ points: [x1, y - 5, x1, y + 5], ...style }));
      } else {
        const y0 = a.y + a.height, y1 = c.y;
        const x = (Math.max(a.x, c.x) + Math.min(a.x + a.width, c.x + c.width)) / 2;
        this.guides.add(new Konva.Line({ points: [x, y0, x, y1], ...style }));
        this.guides.add(new Konva.Line({ points: [x - 5, y0, x + 5, y0], ...style }));
        this.guides.add(new Konva.Line({ points: [x - 5, y1, x + 5, y1], ...style }));
      }
    }
  }

  private endDragSnap() {
    if (!this.dragSnap) return;
    for (const n of this.dragSnap.start.keys()) n.dragBoundFunc(undefined as never);
    this.dragSnap = null;
    this.guides.destroyChildren();
    this.overlay.batchDraw();
  }

  private startDraw(e: PointerEvent, p: Pt) {
    const pen = e.pointerType === 'pen';
    const snap = this.ruler.snapper(p, (this.size * this.view.scale) / 2);
    const start = snap ? snap(p) : p;
    const w = this.toWorld(start);
    const line = new Konva.Line({
      closed: true, listening: false, perfectDrawEnabled: false,
      ...strokeStyle({ color: this.color, highlight: this.tool === 'highlighter' }),
    });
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
    const r = ERASER_R / this.view.scale;
    if (m.cursor) {
      m.cursor.position(sp);
      this.overlay.batchDraw();
    }
    if (m.partial) {
      // Borrado parcial: el trazo se parte en los pedazos que quedan fuera del borrador.
      const a = m.last;
      m.last = w;
      const items = this.board.items;
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        if (it.type !== 'stroke' || it.locked) continue;
        const pieces = cutStroke(it, a, w, r, uid);
        if (!pieces) continue;
        m.changed = true;
        const old = this.nodes.get(it.id)!;
        const z = old.zIndex();
        old.destroy();
        this.nodes.delete(it.id);
        items.splice(i, 1, ...pieces);
        pieces.forEach((pc, k) => {
          this.addNode(pc);
          this.nodes.get(pc.id)!.zIndex(z + k);
        });
        i += pieces.length - 1;
      }
      if (m.changed) this.content.batchDraw();
      return;
    }
    const remove = new Set<string>();
    for (const it of this.board.items) {
      if (it.type !== 'stroke' || it.locked) continue;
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

function union(a: Box, b: Box): Box {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, width: Math.max(a.x + a.width, b.x + b.width) - x, height: Math.max(a.y + a.height, b.y + b.height) - y };
}
