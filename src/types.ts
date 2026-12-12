export interface Stroke {
  id: string;
  type: 'stroke';
  /** Puntos en coordenadas del mundo, planos: [x, y, presión, x, y, presión, ...] */
  points: number[];
  /** Desplazamiento aplicado al mover el trazo */
  x: number;
  y: number;
  color: string;
  size: number;
  /** true si la presión vino de un lápiz real */
  pen: boolean;
  /** true si es un trazo recto hecho con la regla */
  straight?: boolean;
  /** true si es un trazo de resaltador (semitransparente, ancho constante) */
  highlight?: boolean;
  /** true si está bloqueado (no se puede mover, borrar ni modificar) */
  locked?: boolean;
}

export interface ImageItem {
  id: string;
  type: 'image';
  /** Hash SHA-256 del archivo en el almacén de assets */
  asset: string;
  x: number;
  y: number;
  w: number;
  h: number;
  rotation: number;
  /** true si está bloqueada (no se puede mover, redimensionar, recortar ni borrar) */
  locked?: boolean;
}

export type Item = Stroke | ImageItem;

export interface View {
  x: number;
  y: number;
  scale: number;
}

export interface Board {
  id: string;
  name: string;
  updatedAt: number;
  deleted?: boolean;
  items: Item[];
  view?: View;
}
