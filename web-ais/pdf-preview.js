"use strict";
// PDF.js 6.3.289 (legacy build), served locally. No document leaves the browser.
(() => {
  let libraryPromise;
  function preload(baseUrl = document.baseURI) {
    libraryPromise ||= import(new URL("pdfjs-core.js", baseUrl).href).then(() => globalThis.pdfjsLib).catch(e => { libraryPromise = null; throw e; });
    return libraryPromise;
  }
  function mount(host, blob, {fileName = "Документ.pdf", baseUrl = document.baseURI, externalControls = false, onRender = () => {}, onError = () => {}} = {}) {
    let closed = false, loading = null, pdf = null, renderTask = null, sequence = 0, pageNumber = 1, zoom = 1;
    let rotation = 0;
    let running = false, rerender = false;
    let pageScrollEdge = null, wheelDistance = 0, wheelDirection = 0, lastWheelAt = 0, wheelReadyAt = 0;
    host.dataset.pdfState = "loading";
    const url = URL.createObjectURL(new Blob([blob], {type: "application/pdf"}));
    host.innerHTML = `<div class="pdf-preview-toolbar" role="toolbar" aria-label="Просмотр PDF">
      <button type="button" data-pdf-prev aria-label="Предыдущая страница">‹</button>
      <span data-pdf-page aria-live="polite">Загрузка…</span>
      <button type="button" data-pdf-next aria-label="Следующая страница">›</button>
      <button type="button" data-pdf-minus aria-label="Уменьшить" ${externalControls ? "hidden" : ""}>−</button>
      <button type="button" data-pdf-plus aria-label="Увеличить" ${externalControls ? "hidden" : ""}>+</button>
      <a data-pdf-open target="_blank" rel="noopener" ${externalControls ? "hidden" : ""}>Открыть PDF ↗</a>
      <a data-pdf-download ${externalControls ? "hidden" : ""}>Скачать</a>
    </div><div class="pdf-preview-status" data-pdf-status role="status">Подготавливаем страницу…</div>
    <div class="pdf-preview-scroll" data-pdf-scroll><canvas data-pdf-canvas role="img" aria-label="Страница документа"></canvas></div>`;
    let canvas = host.querySelector("[data-pdf-canvas]");
    const scroll = host.querySelector("[data-pdf-scroll]");
    const status = host.querySelector("[data-pdf-status]"), label = host.querySelector("[data-pdf-page]");
    const prev = host.querySelector("[data-pdf-prev]"), next = host.querySelector("[data-pdf-next]");
    host.querySelector("[data-pdf-open]").href = url;
    const download = host.querySelector("[data-pdf-download]"); download.href = url; download.download = fileName.replace(/\.(?:docx|pdf)$/i, "") + ".pdf";
    function controls() { prev.disabled = !pdf || pageNumber <= 1; next.disabled = !pdf || pageNumber >= pdf.numPages; }
    function resetWheel() { wheelDistance = 0; wheelDirection = 0; lastWheelAt = 0; }
    controls();
    function error(message) {
      if (closed) return;
      host.dataset.pdfState = "error";
      status.hidden = false; status.textContent = message; label.textContent = "Ошибка";
      onError(message);
    }
    let wheelTurn = false;
    async function slidePage(nextCanvas, backwards, current) {
      // Stack the painted pages just for the turn. Keep a full viewport for short pages.
      const offset = scroll.scrollTop;
      const first = backwards ? nextCanvas : canvas;
      const second = backwards ? canvas : nextCanvas;
      const gap = 14;
      const stride = Math.max(scroll.clientHeight, parseFloat(first.style.height) + gap);
      first.style.marginBottom = (stride - parseFloat(first.style.height)) + "px";
      second.style.marginBottom = Math.max(0, scroll.clientHeight - parseFloat(second.style.height)) + "px";
      scroll.style.overflowAnchor = "none";
      if (backwards) scroll.prepend(nextCanvas); else scroll.append(nextCanvas);
      const start = backwards ? stride : offset;
      const end = backwards ? Math.max(0, first.offsetHeight + 16 - scroll.clientHeight) : stride;
      scroll.scrollTop = start;
      const began = performance.now();
      while (!closed && current === sequence) {
        const now = await new Promise(requestAnimationFrame);
        const t = Math.min(1, Math.max(0, (now - began) / 230));
        scroll.scrollTop = start + (end - start) * t * t * (3 - 2 * t);
        if (t >= 1) break;
      }
      first.style.marginBottom = second.style.marginBottom = "";
      scroll.style.overflowAnchor = "";
      if (closed || current !== sequence) {
        nextCanvas.remove();
        nextCanvas.width = nextCanvas.height = 0;
        scroll.scrollTop = offset;
        return;
      }
      canvas.remove();
      canvas.width = canvas.height = 0;
      canvas = nextCanvas;
    }
    async function render() {
      if (closed || !pdf) return;
      resetWheel();
      if (running) { rerender = true; sequence++; renderTask?.cancel(); return; }
      running = true;
      do {
        rerender = false; const current = ++sequence, number = pageNumber;
        const slide = wheelTurn && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        wheelTurn = false;
        status.hidden = slide; status.textContent = `Страница ${number}…`; controls();
        try {
          const page = await pdf.getPage(number);
          if (closed || current !== sequence) continue;
          const pageRotation = ((page.rotate + rotation) % 360 + 360) % 360;
          const original = page.getViewport({scale: 1, rotation: pageRotation});
          const scale = Math.max(160, scroll.clientWidth - 16) / original.width * zoom;
          const viewport = page.getViewport({scale, rotation: pageRotation});
          // Paint offscreen while turning so the previous page never flashes white.
          const target = slide ? canvas.cloneNode(false) : canvas;
          const ratio = Math.min(window.devicePixelRatio || 1, 2, Math.sqrt(4000000 / (viewport.width * viewport.height)));
          target.width = Math.max(1, Math.floor(viewport.width * ratio)); target.height = Math.max(1, Math.floor(viewport.height * ratio));
          target.style.width = `${viewport.width}px`; target.style.height = `${viewport.height}px`;
          target.setAttribute("aria-label", `Страница ${number} из ${pdf.numPages}`);
          renderTask = page.render({canvasContext: target.getContext("2d"), viewport, transform: [ratio, 0, 0, ratio, 0, 0]});
          await renderTask.promise;
          if (slide && !closed && current === sequence) await slidePage(target, pageScrollEdge === "end", current);
          if (!closed && current === sequence) {
            label.textContent = `${number} / ${pdf.numPages}`; status.hidden = true;
            // Apply after the new page has its final height (and the status is hidden).
            if (pageScrollEdge !== null) {
              scroll.scrollTop = pageScrollEdge === "end" ? scroll.scrollHeight : 0;
              pageScrollEdge = null;
            }
            host.dataset.pdfState = "ready";
            onRender();
          }
          page.cleanup();
        } catch (e) { if (e.name !== "RenderingCancelledException") error("Не удалось показать страницу. Можно открыть PDF или скачать файл."); }
        finally { renderTask = null; }
      } while (rerender && !closed);
      running = false;
    }
    function changePage(number, edge = "start") {
      if (closed || !pdf || number < 1 || number > pdf.numPages || number === pageNumber) return;
      pageNumber = number; pageScrollEdge = edge; render();
    }
    prev.onclick = () => changePage(pageNumber - 1);
    next.onclick = () => changePage(pageNumber + 1);
    function onWheel(event) {
      // Keep browser zoom and horizontal/modified gestures available.
      if (closed || event.defaultPrevented || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey
        || !event.deltaY || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) { resetWheel(); return; }
      if (!pdf || running || host.dataset.pdfState !== "ready") { event.preventDefault(); resetWheel(); return; }
      const direction = Math.sign(event.deltaY);
      const atEdge = direction > 0
        ? scroll.scrollTop >= scroll.scrollHeight - scroll.clientHeight - 1
        : scroll.scrollTop <= 1;
      // Let the browser scroll the current page; turn only on a subsequent event at its edge.
      if (!atEdge) { resetWheel(); return; }
      event.preventDefault();
      const now = performance.now();
      if (now < wheelReadyAt || (direction < 0 ? pageNumber <= 1 : pageNumber >= pdf.numPages)) { resetWheel(); return; }
      if (direction !== wheelDirection || now - lastWheelAt > 180) wheelDistance = 0;
      wheelDirection = direction; lastWheelAt = now;
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? scroll.clientHeight : 1;
      wheelDistance += Math.abs(event.deltaY) * unit;
      if (wheelDistance < 40) return;
      // A wheel burst must not queue pages while PDF.js is painting the next canvas.
      wheelReadyAt = now + 300;
      wheelTurn = true;
      changePage(pageNumber + direction, direction < 0 ? "end" : "start");
    }
    scroll.addEventListener("wheel", onWheel, { passive: false });
    host.querySelector("[data-pdf-minus]").onclick = () => { zoom = Math.max(0.75, zoom - 0.25); render(); };
    host.querySelector("[data-pdf-plus]").onclick = () => { zoom = Math.min(3, zoom + 0.25); render(); };
    let width = 0;
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(() => {
      if (Math.abs(scroll.clientWidth - width) > 3) { width = scroll.clientWidth; render(); }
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
      await render();
    })().catch(() => error("Не удалось загрузить просмотр PDF. Откройте файл или скачайте его по ссылке выше."));
    return {ready, setView({zoom: nextZoom = zoom, rotation: nextRotation = rotation} = {}) {
      if (closed) return;
      nextZoom = Math.max(0.5, Math.min(3, Number(nextZoom) || 1));
      nextRotation = Math.round((Number(nextRotation) || 0) / 90) * 90;
      if (zoom === nextZoom && rotation === nextRotation) return;
      zoom = nextZoom; rotation = nextRotation;
      render();
    }, destroy() {
      if (closed) return; closed = true; sequence++; observer?.disconnect(); renderTask?.cancel();
      scroll.removeEventListener("wheel", onWheel); resetWheel();
      loading?.destroy().catch(() => {}); canvas.width = canvas.height = 0;
      // Let a user-initiated new tab/download consume its blob before releasing it.
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    }};
  }
  window.AisPdfPreview = {mount, preload};
})();
