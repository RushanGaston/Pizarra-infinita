import Konva from 'konva';

export interface Pt {
  x: number;
  y: number;
}

/**
 * Regla en coordenadas de pantalla (no escala con el zoom), como la de OneNote.
 * - Arrastrar el cuerpo la mueve.
 * - Dos dedos sobre la regla la rotan y la mueven.
 * - El manejador circular la rota con mouse o lápiz.
 * - Los trazos que empiezan cerca de un borde largo se dibujan rectos sobre ese borde.
 */
export class Ruler {
  readonly group: Konva.Group;
  cx: number;
  cy: number;
  angle = 0; // grados
  readonly length = 720;
  readonly width = 72;
  readonly snapTol = 28; // px fuera del borde donde se activa el ajuste
  visible = false;
  private label: Konva.Text;
  private handle: Konva.Circle;

  constructor(private layer: Konva.Layer, w: number, h: number) {
    this.cx = w / 2;
    this.cy = h / 2;
    const L = this.length;
    const W = this.width;
    this.group = new Konva.Group({ visible: false, listening: false });
    this.group.add(
      new Konva.Rect({
        x: -L / 2, y: -W / 2, width: L, height: W,
        fill: 'rgba(235, 240, 248, 0.82)', stroke: '#6b7a90', strokeWidth: 1, cornerRadius: 4,
      }),
    );
    // Marcas cada 10 px, más largas cada 50 px (son de pantalla, no milímetros reales).
    for (let u = -L / 2 + 10, i = 1; u < L / 2; u += 10, i++) {
      const len = i % 10 === 0 ? 18 : i % 5 === 0 ? 12 : 7;
      this.group.add(new Konva.Line({ points: [u, -W / 2, u, -W / 2 + len], stroke: '#4a5568', strokeWidth: 1 }));
      this.group.add(new Konva.Line({ points: [u, W / 2, u, W / 2 - len], stroke: '#4a5568', strokeWidth: 1 }));
    }
    this.label = new Konva.Text({
      x: -40, y: -10, width: 80, align: 'center', fontSize: 18, fontStyle: 'bold', fill: '#2d3748', text: '0°',
    });
    this.handle = new Konva.Circle({ x: L / 2 - 22, y: 0, radius: 14, fill: '#2b6fd6', opacity: 0.85 });
    this.group.add(this.label, this.handle);
    this.layer.add(this.group);
    this.update();
  }

  setVisible(v: boolean) {
    this.visible = v;
    this.group.visible(v);
    this.layer.batchDraw();
  }

  update() {
    this.group.position({ x: this.cx, y: this.cy });
    this.group.rotation(this.angle);
    let a = Math.round(((this.angle % 360) + 360) % 360);
    if (a > 180) a = 360 - a; // ángulo respecto a la horizontal, 0–180
    this.label.text(`${a}°`);
    this.layer.batchDraw();
  }

  /** Coordenadas locales: u a lo largo de la regla, v perpendicular. */
  toLocal(p: Pt): Pt {
    const r = (-this.angle * Math.PI) / 180;
    const dx = p.x - this.cx;
    const dy = p.y - this.cy;
    return { x: dx * Math.cos(r) - dy * Math.sin(r), y: dx * Math.sin(r) + dy * Math.cos(r) };
  }

  toScreen(l: Pt): Pt {
    const r = (this.angle * Math.PI) / 180;
    return { x: this.cx + l.x * Math.cos(r) - l.y * Math.sin(r), y: this.cy + l.x * Math.sin(r) + l.y * Math.cos(r) };
  }

  hit(p: Pt): 'rotate' | 'body' | null {
    if (!this.visible) return null;
    const l = this.toLocal(p);
    if (Math.hypot(l.x - (this.length / 2 - 22), l.y) <= 20) return 'rotate';
    if (Math.abs(l.x) <= this.length / 2 && Math.abs(l.y) <= this.width / 2) return 'body';
    return null;
  }

  /**
   * Si p está cerca (por fuera) de un borde largo, devuelve una función que
   * proyecta cualquier punto de pantalla sobre ese borde, desplazado `offset` px hacia afuera.
   */
  snapper(p: Pt, offset: number): ((q: Pt) => Pt) | null {
    if (!this.visible) return null;
    const l = this.toLocal(p);
    if (Math.abs(l.x) > this.length / 2 + this.snapTol) return null;
    const half = this.width / 2;
    let edge: number | null = null;
    if (l.y < -half && l.y > -half - this.snapTol) edge = -half - offset;
    else if (l.y > half && l.y < half + this.snapTol) edge = half + offset;
    if (edge === null) return null;
    const v = edge;
    return (q: Pt) => this.toScreen({ x: this.toLocal(q).x, y: v });
  }

  /** Ajuste suave a 0°, 90°, 180° y 270° (±2°) para trazar horizontales y verticales exactas. */
  setAngle(a: number) {
    const n = ((a % 360) + 360) % 360;
    for (const t of [0, 90, 180, 270, 360]) if (Math.abs(n - t) < 2) {
      this.angle = t % 360;
      return this.update();
    }
    this.angle = n;
    this.update();
  }
}
