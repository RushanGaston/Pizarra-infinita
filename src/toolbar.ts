/**
 * Barra de herramientas flotante: se arrastra desde el asa (⠿), se pone horizontal o vertical,
 * y se oculta dejando un botón chico para volver a mostrarla. La posición se guarda en este dispositivo.
 */
interface TbState {
  x: number;
  y: number;
  vertical: boolean;
  hidden: boolean;
}

const KEY = 'toolbar';
const M = 8; // margen con el borde de la ventana

export function initToolbar() {
  const tb = document.getElementById('toolbar')!;
  const grip = document.getElementById('tb-grip')!;
  const show = document.getElementById('tb-show')!;
  let st: TbState = { x: M, y: M, vertical: false, hidden: false };
  try {
    st = { ...st, ...JSON.parse(localStorage.getItem(KEY) || '{}') };
  } catch { /* valor corrupto: se usa el predeterminado */ }

  const clamp = () => {
    const r = tb.getBoundingClientRect();
    st.x = Math.max(M, Math.min(st.x, innerWidth - r.width - M));
    st.y = Math.max(M, Math.min(st.y, innerHeight - r.height - M));
  };
  const apply = () => {
    tb.classList.toggle('vertical', st.vertical);
    tb.hidden = st.hidden;
    show.hidden = !st.hidden;
    if (!st.hidden) clamp();
    tb.style.left = show.style.left = `${st.x}px`;
    tb.style.top = show.style.top = `${st.y}px`;
  };
  const persist = () => localStorage.setItem(KEY, JSON.stringify(st));

  let drag: { id: number; dx: number; dy: number } | null = null;
  grip.addEventListener('pointerdown', (e) => {
    drag = { id: e.pointerId, dx: e.clientX - st.x, dy: e.clientY - st.y };
    grip.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  grip.addEventListener('pointermove', (e) => {
    if (drag?.id !== e.pointerId) return;
    st.x = e.clientX - drag.dx;
    st.y = e.clientY - drag.dy;
    apply();
  });
  const end = (e: PointerEvent) => {
    if (drag?.id !== e.pointerId) return;
    drag = null;
    persist();
  };
  grip.addEventListener('pointerup', end);
  grip.addEventListener('pointercancel', end);

  document.getElementById('tb-orient')!.onclick = () => {
    st.vertical = !st.vertical;
    apply();
    persist();
  };
  document.getElementById('tb-hide')!.onclick = () => {
    st.hidden = true;
    apply();
    persist();
  };
  show.onclick = () => {
    st.hidden = false;
    apply();
    persist();
  };
  addEventListener('resize', apply);
  apply();
}

/** Ubica un panel flotante (p. ej. la lista de pizarras) al lado de la barra, del lado con más espacio. */
export function placeNearToolbar(panel: HTMLElement) {
  const r = document.getElementById('toolbar')!.getBoundingClientRect();
  const s = panel.style;
  s.left = s.right = s.top = s.bottom = '';
  if (document.getElementById('toolbar')!.classList.contains('vertical')) {
    s.top = `${Math.max(M, r.top)}px`;
    if (r.left < innerWidth / 2) s.left = `${r.right + 6}px`;
    else s.right = `${innerWidth - r.left + 6}px`;
  } else {
    s.left = `${Math.max(M, Math.min(r.left, innerWidth - 300 - M))}px`;
    if (r.top < innerHeight / 2) s.top = `${r.bottom + 6}px`;
    else s.bottom = `${innerHeight - r.top + 6}px`;
  }
}
