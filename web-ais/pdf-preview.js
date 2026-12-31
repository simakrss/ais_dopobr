"use strict";
// PDF.js 6.3.289 (legacy build), served locally. No document leaves the browser.
(() => {
  let libraryPromise;
  function preload(baseUrl = document.baseURI) {
    libraryPromise ||= import(new URL("pdfjs-core.js", baseUrl).href).then(() => globalThis.pdfjsLib).catch(e => { libraryPromise = null; throw e; });
    return libraryPromise;
  }
  function mount(host, blob, {fileName = "Документ.pdf", baseUrl = document.baseURI, externalControls = false, onZoom = () => {}, onRender = () => {}, onError = () => {}} = {}) {
    let closed = false, loading = null, pdf = null, renderTask = null, sequence = 0, pageNumber = 1, zoom = 1;
    let rotation = 0;
    host.dataset.pdfState = "loading";
    const url = URL.createObjectURL(new Blob([blob], {type: "application/pdf"}));
    host.innerHTML = `<div class="pdf-preview-toolbar" role="toolbar" aria-label="Просмотр PDF">
      <button type="button" data-pdf-prev aria-label="Предыдущая страница">‹</button>
      <span data-pdf-page aria-live="polite">Загрузка…</span>
      <button type="button" data-pdf-next aria-label="Следующая страница">›</button>
      <button type="button" data-pdf-minus aria-label="Уменьшить" ${externalControls ? "hidden" : ""}>−</button>
      <button type="button" data-pdf-zoom aria-label="По ширине страницы" title="По ширине страницы · Ctrl + колесо мыши для масштаба" ${externalControls ? "hidden" : ""}>100%</button>
      <button type="button" data-pdf-plus aria-label="Увеличить" ${externalControls ? "hidden" : ""}>+</button>
      <a data-pdf-open target="_blank" rel="noopener" ${externalControls ? "hidden" : ""}>Открыть PDF ↗</a>
      <a data-pdf-download ${externalControls ? "hidden" : ""}>Скачать</a>
    </div><div class="pdf-preview-status" data-pdf-status role="status">Подготавливаем страницу…</div>
    <div class="pdf-preview-scroll" data-pdf-scroll><div class="pdf-preview-pages" data-pdf-pages></div></div>`;
    const scroll = host.querySelector("[data-pdf-scroll]");
    const pages = host.querySelector("[data-pdf-pages]");
    const status = host.querySelector("[data-pdf-status]"), label = host.querySelector("[data-pdf-page]");
    const prev = host.querySelector("[data-pdf-prev]"), next = host.querySelector("[data-pdf-next]");
    const minus = host.querySelector("[data-pdf-minus]"), plus = host.querySelector("[data-pdf-plus]");
    const reset = host.querySelector("[data-pdf-zoom]");
    host.querySelector("[data-pdf-open]").href = url;
    const download = host.querySelector("[data-pdf-download]"); download.href = url; download.download = fileName.replace(/\.(?:docx|pdf)$/i, "") + ".pdf";
    const minZoom = 0.1, maxZoom = 8, gap = 14, inset = 8;
    const sheets = [], painted = new Set();
    let pageWidth = 0, viewportWidth = 0, frame = 0, zoomTimer = 0, rendering = false, pending = false;
    let navigation = null;
    function controls() {
      prev.disabled = !pdf || pageNumber <= 1;
      next.disabled = !pdf || pageNumber >= pdf.numPages;
      minus.disabled = zoom <= minZoom;
      plus.disabled = zoom >= maxZoom;
      reset.textContent = Math.round(zoom * 100) + "%";
      if (sheets.length) label.textContent = `${pageNumber} / ${pdf.numPages}`;
    }
    controls();
    function error(message) {
      if (closed) return;
      host.dataset.pdfState = "error";
      status.hidden = false; status.textContent = message; label.textContent = "Ошибка";
      onError(message);
    }
    function sheetAt(y) {
      let low = 0, high = sheets.length - 1;
      while (low < high) {
        const mid = (low + high) >> 1;
        if (sheets[mid].bottom + gap / 2 < y) low = mid + 1; else high = mid;
      }
      return sheets[low];
    }
    function layout(x = scroll.clientWidth / 2, y = scroll.clientHeight / 2) {
      if (!sheets.length || closed) return;
      // Anchor the same point on the same page across zoom, rotation and late page measurements.
      const anchor = pageWidth && sheetAt(scroll.scrollTop + y - inset);
      const vertical = anchor && (scroll.scrollTop + y - inset - anchor.top) / anchor.height;
      const horizontal = (scroll.scrollLeft + x - Math.max(inset, (viewportWidth - pageWidth) / 2)) / (pageWidth || 1);
      viewportWidth = scroll.clientWidth;
      pageWidth = Math.max(100, viewportWidth - inset * 2) * zoom;
      pages.style.width = pageWidth + "px";
      let top = 0;
      for (const sheet of sheets) {
        sheet.top = top;
        sheet.height = pageWidth * (rotation % 180 ? 1 / sheet.aspect : sheet.aspect);
        sheet.bottom = top + sheet.height;
        sheet.node.style.top = top + "px";
        sheet.node.style.height = sheet.height + "px";
        top = sheet.bottom + gap;
      }
      pages.style.height = (top - gap) + "px";
      if (anchor) {
        scroll.scrollTop = anchor.top + vertical * anchor.height + inset - y;
        scroll.scrollLeft = horizontal * pageWidth + Math.max(inset, (viewportWidth - pageWidth) / 2) - x;
      }
      controls();
    }
    function visible() {
      const top = scroll.scrollTop - inset, height = scroll.clientHeight;
      if (navigation && Math.abs(scroll.scrollTop - navigation.top) > 1) navigation = null;
      const active = navigation?.number || (scroll.scrollTop < 1 ? 1
        : scroll.scrollTop + height >= scroll.scrollHeight - 1 ? sheets.length : sheetAt(top + height * 0.35).number);
      if (active !== pageNumber) { pageNumber = active; controls(); }
      const first = sheetAt(top - 320), last = sheetAt(top + height + 320);
      return sheets.slice(first.number - 1, last.number).sort((a, b) => Math.abs(a.number - active) - Math.abs(b.number - active));
    }
    function release(sheet) {
      if (sheet.canvas) {
        sheet.canvas.width = sheet.canvas.height = 0;
        sheet.canvas.remove();
        sheet.canvas = null;
      }
      sheet.page?.cleanup();
      sheet.page = null;
      painted.delete(sheet);
    }
    // At large zoom paint a window around the viewport. Keep each canvas bounded even on high-DPI screens.
    function region(sheet, padding) {
      const left = scroll.scrollLeft - inset, top = scroll.scrollTop - inset - sheet.top;
      return {
        x: Math.max(0, left - padding), y: Math.max(0, top - padding),
        right: Math.min(pageWidth, left + scroll.clientWidth + padding),
        bottom: Math.min(sheet.height, top + scroll.clientHeight + padding)
      };
    }
    function needsPaint(sheet) {
      if (sheet.failed) return false;
      if (!sheet.canvas || sheet.width !== pageWidth || sheet.rotation !== rotation) return true;
      const view = region(sheet, 100), crop = sheet.crop;
      return view.x < crop.x || view.y < crop.y || view.right > crop.right || view.bottom > crop.bottom;
    }
    async function paint(sheet) {
      const current = sequence;
      const page = sheet.page || await pdf.getPage(sheet.number);
      if (closed || current !== sequence) return;
      sheet.page = page;
      painted.add(sheet);
      const original = page.getViewport({scale: 1});
      const aspect = original.height / original.width;
      if (aspect !== sheet.aspect) { sheet.aspect = aspect; layout(); }
      const angle = ((page.rotate + rotation) % 360 + 360) % 360;
      const paintWidth = pageWidth;
      const scale = paintWidth / page.getViewport({scale: 1, rotation: angle}).width;
      const viewport = page.getViewport({scale, rotation: angle});
      // Keep ordinary pages whole so passing a page break never requires repainting the same page.
      const crop = pageWidth * sheet.height <= 4000000
        ? {x: 0, y: 0, right: pageWidth, bottom: sheet.height}
        : region(sheet, 480);
      const width = crop.right - crop.x, height = crop.bottom - crop.y;
      if (width <= 0 || height <= 0) return;
      const ratio = Math.min(window.devicePixelRatio || 1, 2, Math.sqrt(4000000 / (width * height)));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.floor(width * ratio));
      canvas.height = Math.max(1, Math.floor(height * ratio));
      canvas.dataset.pdfCanvas = "";
      canvas.style.width = width + "px";
      canvas.style.height = height + "px";
      canvas.style.left = crop.x + "px";
      canvas.style.top = crop.y + "px";
      renderTask = page.render({canvasContext: canvas.getContext("2d"), viewport,
        transform: [ratio, 0, 0, ratio, -crop.x * ratio, -crop.y * ratio]});
      await renderTask.promise;
      if (closed || current !== sequence) return;
      if (sheet.canvas) sheet.canvas.width = sheet.canvas.height = 0;
      sheet.node.replaceChildren(canvas);
      Object.assign(sheet, {canvas, width: paintWidth, rotation, crop});
      host.dataset.pdfState = "ready";
      status.hidden = true;
      onRender();
    }
    async function render() {
      if (closed || !sheets.length || zoomTimer) return;
      if (rendering) { pending = true; return; }
      rendering = true;
      try {
        while (!closed && !zoomTimer) {
          pending = false;
          const nearby = visible();
          for (const sheet of painted) if (!nearby.includes(sheet)) release(sheet);
          const sheet = nearby.find(needsPaint);
          if (!sheet) break;
          try { await paint(sheet); }
          catch (e) {
            if (e.name !== "RenderingCancelledException") {
              sheet.failed = true;
              error("Не удалось показать страницу. Можно открыть PDF или скачать файл.");
            }
          } finally { renderTask = null; }
        }
      } finally {
        rendering = false;
        if (pending) schedule();
      }
    }
    function schedule() {
      if (!frame && !closed) frame = requestAnimationFrame(() => { frame = 0; render(); });
    }
    function navigate(number) {
      const sheet = sheets[number - 1];
      if (!sheet || closed) return;
      scroll.scrollTop = sheet.top;
      navigation = {number, top: scroll.scrollTop};
      pageNumber = number;
      controls();
      schedule();
    }
    prev.onclick = () => navigate(pageNumber - 1);
    next.onclick = () => navigate(pageNumber + 1);
    function setView({zoom: nextZoom = zoom, rotation: nextRotation = rotation} = {}, x, y) {
      if (closed) return;
      nextZoom = Math.max(minZoom, Math.min(maxZoom, Number(nextZoom) || 1));
      nextRotation = Math.round((Number(nextRotation) || 0) / 90) * 90;
      if (zoom === nextZoom && rotation === nextRotation) return;
      const changed = zoom !== nextZoom;
      zoom = nextZoom; rotation = nextRotation;
      sequence++; renderTask?.cancel();
      navigation = null;
      layout(x, y);
      // Scale existing pixels immediately and rasterize only when the gesture pauses.
      for (const sheet of painted) {
        if (!sheet.canvas) continue;
        const factor = pageWidth / sheet.width;
        sheet.canvas.style.left = sheet.crop.x * factor + "px";
        sheet.canvas.style.top = sheet.crop.y * factor + "px";
        sheet.canvas.style.transform = "scale(" + factor + ")";
      }
      clearTimeout(zoomTimer);
      zoomTimer = setTimeout(() => { zoomTimer = 0; schedule(); }, 90);
      if (changed) onZoom(zoom);
    }
    function onWheel(event) {
      if (closed || event.defaultPrevented || !event.ctrlKey || !event.deltaY || event.altKey || event.shiftKey) return;
      event.preventDefault();
      const bounds = scroll.getBoundingClientRect();
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? scroll.clientHeight : 1;
      const delta = Math.max(-240, Math.min(240, event.deltaY * unit));
      setView({zoom: zoom * Math.exp(-delta * 0.0018)}, event.clientX - bounds.left, event.clientY - bounds.top);
    }
    scroll.addEventListener("scroll", schedule, {passive: true});
    scroll.addEventListener("wheel", onWheel, {passive: false});
    minus.onclick = () => setView({zoom: zoom / 1.25});
    plus.onclick = () => setView({zoom: zoom * 1.25});
    reset.onclick = () => setView({zoom: 1});
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(() => {
      if (closed || !sheets.length || !scroll.clientWidth) return;
      if (Math.abs(scroll.clientWidth - viewportWidth) > 1) layout();
      schedule();
    }) : null;
    observer?.observe(scroll);
    const ready = (async () => {
      const lib = await preload(baseUrl);
      if (closed) return;
      lib.GlobalWorkerOptions.workerSrc = new URL("pdfjs-worker.js", baseUrl).href;
      const data = new Uint8Array(await blob.arrayBuffer());
      if (closed) return;
      loading = lib.getDocument({data, isEvalSupported: false, useWasm: false, useSystemFonts: true});
      pdf = await loading.promise;
      if (closed) { await pdf.destroy(); return; }
      const first = await pdf.getPage(1);
      if (closed) return;
      const size = first.getViewport({scale: 1});
      const fragment = document.createDocumentFragment();
      for (let number = 1; number <= pdf.numPages; number++) {
        const node = document.createElement("div");
        node.className = "pdf-preview-sheet";
        node.setAttribute("role", "img");
        node.setAttribute("aria-label", `Страница ${number} из ${pdf.numPages}`);
        fragment.append(node);
        sheets.push({number, node, aspect: size.height / size.width});
      }
      pages.append(fragment);
      layout();
      await render();
    })().catch(() => error("Не удалось загрузить просмотр PDF. Откройте файл или скачайте его по ссылке выше."));
    return {ready, setView, destroy() {
      if (closed) return;
      closed = true; sequence++; observer?.disconnect(); renderTask?.cancel();
      cancelAnimationFrame(frame); clearTimeout(zoomTimer);
      scroll.removeEventListener("scroll", schedule);
      scroll.removeEventListener("wheel", onWheel);
      for (const sheet of painted) release(sheet);
      loading?.destroy().catch(() => {});
      // Let a user-initiated new tab/download consume its blob before releasing it.
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    }};
  }
  window.AisPdfPreview = {mount, preload};
})();
