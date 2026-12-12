# Pizarra infinita

Pizarra infinita para apuntes, local-first. Es una PWA: funciona offline una vez instalada y guarda todo en el dispositivo (IndexedDB). Google Drive se usa solamente para sincronizar entre dispositivos.

## Funciones
- Lienzo infinito con paneo y zoom. Pizarras ilimitadas.
- Lápiz con presión (S Pen) y rechazo de palma: con el lápiz apoyado se ignoran los toques. Con el dedo se panea, y con dos dedos se hace zoom.
- Borrador de trazos completos. Deshacer/rehacer.
- Carga de PDFs (cada página queda como una imagen movible, rasterizada a 2 px por punto PDF) y de fotos.
- Herramienta Seleccionar: tocar un elemento o encerrar varios en un recuadro (con lápiz o mouse) para moverlos. Una imagen sola también se puede redimensionar y rotar.
- Regla: se mueve arrastrándola, se rota con dos dedos o con el círculo azul, y muestra el ángulo (con ajuste a 0°/90°). Un trazo que empieza junto a un borde largo sale recto sobre ese borde.
- Sincronización con Google Drive. La primera vez se conecta con el botón "Drive"; después es automática: al abrir la app, al volver internet, al volver a la app, unos segundos después de cada cambio y cada 30 s. El botón muestra el estado: ✓ sincronizado, ● cambios pendientes, ⊘ sin conexión, ⚠ hay que tocarlo (la sesión de Google dura ~1 h y renovarla exige un toque).
- En la primera sincronización de un dispositivo, la "Pizarra 1" vacía que la app crea sola se descarta si en Drive ya hay pizarras (solo si está vacía).
- Conflictos: si una pizarra se editó en los dos dispositivos, se fusiona por elemento. Si el mismo trazo/imagen se modificó en ambos, se conservan las dos versiones.

## Desarrollo
```bash
npm install
npm run dev      # http://localhost:5173
npm run build    # genera dist/ (sitio estático)
```

## Configurar Google Drive (una vez)
1. Entrá a https://console.cloud.google.com y creá un proyecto.
2. En "APIs y servicios", habilitá **Google Drive API**.
3. En **Google Auth Platform**, configurá la pantalla de consentimiento: usuarios *Externos*, y agregá tu cuenta como usuario de prueba.
4. En **Clientes**, creá un cliente de tipo **Aplicación web**. En *Orígenes de JavaScript autorizados* agregá la URL donde quede publicada la app (y `http://localhost:5173` si querés probar en desarrollo).
5. Copiá el ID de cliente (termina en `.apps.googleusercontent.com`) y pegalo en la app, en ☰ → "ID de cliente de Google…". Hay que hacerlo en cada dispositivo. Otra opción es definirlo en el build con `VITE_GOOGLE_CLIENT_ID`.

La app pide solo el permiso `drive.file`, así que únicamente ve los archivos que ella misma creó, dentro de la carpeta "Pizarra infinita".

## Publicación
`dist/` es un sitio estático. Necesita HTTPS para que se pueda instalar como PWA y para que funcione el service worker.
