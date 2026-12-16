import * as pdfjsLib from 'pdfjs-dist';

/**
 * Обёртка над pdf.js для предпросмотра страниц обработанного тома.
 * Воркер лежит в public/ рядом с приложением.
 */
pdfjsLib.GlobalWorkerOptions.workerSrc = 'pdf.worker.min.mjs';

export interface RenderResult {
  /** реальный размер видимой страницы, pt */
  viewportWidthPt: number;
  viewportHeightPt: number;
}

/**
 * Отрисовать страницу PDF на canvas с масштабом под заданную ширину контейнера.
 * @param canvas целевой canvas
 * @param data байты PDF (функция не изменяет и не «отбирает» буфер —
 *             внутрь pdf.js всегда передаётся копия)
 * @param pageNumber номер страницы (1-based)
 * @param cssWidth ширина контейнера предпросмотра, px
 */
export async function renderPageToCanvas(
  canvas: HTMLCanvasElement,
  data: Uint8Array,
  pageNumber: number,
  cssWidth: number,
): Promise<RenderResult> {
  // pdf.js может забрать буфер себе (transfer) — передаём копию
  const copy = new Uint8Array(data);
  const task = pdfjsLib.getDocument({ data: copy });
  const doc = await task.promise;
  try {
    const page = await doc.getPage(pageNumber);
    const base = page.getViewport({ scale: 1 });
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const scale = (cssWidth * dpr) / base.width;
    const viewport = page.getViewport({ scale });

    canvas.width = Math.max(1, Math.floor(viewport.width));
    canvas.height = Math.max(1, Math.floor(viewport.height));

    const context = canvas.getContext('2d');
    if (!context) throw new Error('Canvas 2D context недоступен');

    await page.render({ canvas, canvasContext: context, viewport }).promise;

    return {
      viewportWidthPt: base.width,
      viewportHeightPt: base.height,
    };
  } finally {
    await task.destroy();
  }
}
