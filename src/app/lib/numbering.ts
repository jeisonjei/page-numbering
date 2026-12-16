import { PDFDocument, rgb, degrees, type PDFFont, type PDFPage } from 'pdf-lib';
import * as fontkitModule from '@pdf-lib/fontkit';

/**
 * Сквозная нумерация страниц тома проектной документации
 * по российской практике (ГОСТ Р 21.101-2020 / СПДС):
 *  - нумерация сплошная, арабскими цифрами, по всем страницам тома
 *    (текстовые документы и чертежи);
 *  - титульный лист по умолчанию учитывается в нумерации,
 *    но номер на нём не проставляется;
 *  - номер страницы помещается в прямоугольную рамку;
 *  - шрифт и кегль номера выбираются, рамка автоматически
 *    подстраивается под метрики выбранного шрифта (ширину цифр,
 *    высоту прописных знаков), сохраняя одинаковые отступы;
 *  - для томов со смешанными форматами листов (А4, А3, А2, А1)
 *    размер номера автоматически масштабируется по формату листа;
 *  - корректно обрабатываются страницы с /Rotate (поворот листа).
 */

/** Экземпляр fontkit: UMD-сборка экспортирует объект целиком. */
const fontkit =
  (fontkitModule as unknown as { default?: unknown }).default ?? fontkitModule;

export type StampPosition =
  | 'bottom-left'
  | 'bottom-center'
  | 'bottom-right'
  | 'top-left'
  | 'top-center'
  | 'top-right';

export const POSITION_LABELS: Record<StampPosition, string> = {
  'bottom-center': 'Внизу по центру',
  'bottom-right': 'Внизу справа',
  'bottom-left': 'Внизу слева',
  'top-center': 'Вверху по центру',
  'top-right': 'Вверху справа',
  'top-left': 'Вверху слева',
};

export type StampFontId = 'arial' | 'isocpeur' | 'gost-common';

export interface StampFontDef {
  id: StampFontId;
  /** Название в интерфейсе */
  label: string;
  /** Семейство CSS для предпросмотра в браузере (подключается через FontFace API) */
  cssFamily: string;
  /** Путь к TTF относительно корня приложения (document.baseURI) */
  file: string;
  /** Краткое пояснение под названием шрифта */
  note: string;
}

/**
 * Шрифты для номера страницы. Файлы лежат в public/fonts и
 * подключаются и к предпросмотру (FontFace), и к сборке PDF
 * (встраивание через fontkit с сабсеттингом).
 */
export const STAMP_FONTS: StampFontDef[] = [
  {
    id: 'arial',
    label: 'Arial',
    cssFamily: 'StampArial',
    file: 'fonts/Arial-Bold.ttf',
    note: 'полужирный, как в основных надписях СПДС',
  },
  {
    id: 'isocpeur',
    label: 'ISOCPEUR',
    cssFamily: 'StampISOCPEUR',
    file: 'fonts/ISOCPEUR-Italic.ttf',
    note: 'курсив, шрифт чертежей AutoCAD',
  },
  {
    id: 'gost-common',
    label: 'GOST Common',
    cssFamily: 'StampGOST',
    file: 'fonts/GOST-Common.ttf',
    note: 'шрифт граф основных надписей по ГОСТ',
  },
];

export function getFontDef(id: StampFontId): StampFontDef {
  const def = STAMP_FONTS.find(f => f.id === id);
  return def ?? STAMP_FONTS[0];
}

/** Кэш байтов шрифтовых файлов (загрузка один раз на сессию). */
const fontBytesCache = new Map<StampFontId, Uint8Array>();

export async function loadFontBytes(def: StampFontDef): Promise<Uint8Array> {
  const cached = fontBytesCache.get(def.id);
  if (cached) return cached;
  const url = new URL(def.file, document.baseURI).href;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Не удалось загрузить шрифт ${def.label} (${res.status})`);
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  fontBytesCache.set(def.id, bytes);
  return bytes;
}

export interface NumberingOptions {
  /** Положение номера на листе */
  position: StampPosition;
  /** Отступ от края листа, мм */
  marginMM: number;
  /** Титульный лист без номера (но учитывается в нумерации) */
  skipTitlePage: boolean;
  /** Номер, присваиваемый первой странице тома */
  startNumber: number;
  /** Автоматический размер по формату листа */
  autoSize: boolean;
  /** Фиксированный размер шрифта, pt (при autoSize = false) */
  fixedFontSizePt: number;
  /** «12» или «12 / 30» */
  numberStyle: 'plain' | 'of';
  /** Белая подложка под номером внутри рамки */
  whiteBackdrop: boolean;
  /** Шрифт номера */
  fontId: StampFontId;
}

export const DEFAULT_OPTIONS: NumberingOptions = {
  position: 'bottom-center',
  marginMM: 10,
  skipTitlePage: true,
  startNumber: 1,
  autoSize: true,
  fixedFontSizePt: 12,
  numberStyle: 'plain',
  whiteBackdrop: true,
  fontId: 'arial',
};

export interface PageMeta {
  /** 0-based индекс страницы */
  index: number;
  /** Размер видимой (повёрнутой) страницы, pt */
  visualWidthPt: number;
  visualHeightPt: number;
  /** Эффективный поворот, град (0/90/180/270) */
  rotation: number;
  /** Метка формата листа: «А4», «А1 (альбомный)», «Произвольный»… */
  formatLabel: string;
  /** Будет ли проставлен номер на этой странице */
  stamped: boolean;
  /** Сквозной номер страницы */
  pageNumber: number;
}

export interface NumberingResult {
  bytes: Uint8Array;
  pages: PageMeta[];
}

const MM = 72 / 25.4;

interface IsoFormat {
  name: string;
  /** короткая и длинная сторона, мм */
  short: number;
  long: number;
}

const ISO_FORMATS: IsoFormat[] = [
  { name: 'А0', short: 841.9, long: 1189.2 },
  { name: 'А1', short: 594.6, long: 841.9 },
  { name: 'А2', short: 420.1, long: 594.6 },
  { name: 'А3', short: 297.3, long: 420.1 },
  { name: 'А4', short: 210.0, long: 297.3 },
  { name: 'А5', short: 148.2, long: 210.0 },
];

/** pt → мм */
function ptToMm(pt: number): number {
  return (pt * 25.4) / 72;
}

/** Определить формат листа по видимым размерам */
export function detectFormat(wPt: number, hPt: number): string {
  const toleranceMm = 4;
  const shortSide = Math.min(wPt, hPt);
  const longSide = Math.max(wPt, hPt);
  const orientation = hPt >= wPt ? 'книжный' : 'альбомный';

  for (const f of ISO_FORMATS) {
    const okShort = Math.abs(ptToMm(shortSide) - f.short) <= toleranceMm;
    const okLong = Math.abs(ptToMm(longSide) - f.long) <= toleranceMm;
    if (okShort && okLong) {
      return `${f.name}, ${orientation}`;
    }
  }
  // дополнительный формат по ГОСТ Р 21.101-2020 (кратно размеру основного)
  for (const f of ISO_FORMATS) {
    const okShort = Math.abs(ptToMm(shortSide) - f.short) <= toleranceMm;
    if (okShort && ptToMm(longSide) > f.long) {
      return `${f.name} (доп. формат), ${orientation}`;
    }
  }
  return `${Math.round(ptToMm(wPt))} × ${Math.round(ptToMm(hPt))} мм`;
}

/** Нормализация угла поворота страницы к 0/90/180/270 */
function normalizeRotation(angle: number | undefined): number {
  if (!angle || !isFinite(angle)) return 0;
  return ((Math.round(angle / 90) * 90) % 360 + 360) % 360;
}

interface PageBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Эффективная видимая область страницы.
 * По спецификации PDF видима область CropBox, но только если она
 * находится внутри MediaBox; в противном случае (некорректный CropBox,
 * как встречается в томах, собранных слиянием) просмотрщики используют
 * MediaBox — так же работают pdf.js и poppler.
 */
function getEffectiveBox(page: PDFPage): PageBox {
  const mb = page.getMediaBox();
  const cb = page.getCropBox();
  const eps = 0.5;
  const cropInsideMedia =
    cb.x >= mb.x - eps &&
    cb.y >= mb.y - eps &&
    cb.x + cb.width <= mb.x + mb.width + eps &&
    cb.y + cb.height <= mb.y + mb.height + eps;

  if (cropInsideMedia) {
    return { x: cb.x, y: cb.y, width: cb.width, height: cb.height };
  }
  return { x: mb.x, y: mb.y, width: mb.width, height: mb.height };
}

/**
 * Перевод координат из видимой системы (отсчёт от левого-нижнего угла
 * страницы так, как её видит пользователь, с учётом /Rotate)
 * в систему координат MediaBox PDF-страницы.
 * @param vx визуальная X
 * @param vy визуальная Y
 * @param W  ширина MediaBox (без поворота)
 * @param H  высота MediaBox (без поворота)
 * @param rot эффективный поворот страницы
 */
function visualToPdf(vx: number, vy: number, W: number, H: number, rot: number): { x: number; y: number } {
  switch (rot) {
    case 90:
      return { x: W - vy, y: vx };
    case 180:
      return { x: W - vx, y: H - vy };
    case 270:
      return { x: vy, y: H - vx };
    default:
      return { x: vx, y: vy };
  }
}

/**
 * Высота прописных цифр (cap height) шрифта в pt при данном кегле.
 * Для встроенных шрифтов берётся реальная метрика (capHeight / unitsPerEm),
 * для стандартных — из метрик AFM, иначе — эмпирическая оценка 0.72 кегля.
 */
function capHeightOf(font: PDFFont, fontSize: number): number {
  const metrics = (
    font as unknown as {
      embedder?: { font?: { capHeight?: number; unitsPerEm?: number } };
    }
  ).embedder?.font;
  if (metrics && typeof metrics.capHeight === 'number' && metrics.capHeight > 0) {
    const unitsPerEm =
      typeof metrics.unitsPerEm === 'number' && metrics.unitsPerEm > 0
        ? metrics.unitsPerEm
        : 1000;
    return (metrics.capHeight / unitsPerEm) * fontSize;
  }
  return fontSize * 0.72;
}

function drawStamp(
  page: PDFPage,
  font: PDFFont,
  pageNumber: number,
  lastNumber: number,
  options: NumberingOptions,
  dims: { box: PageBox; vw: number; vh: number; rot: number },
): void {
  const { box, vw, vh, rot } = dims;
  const margin = options.marginMM * MM;

  // Стандартные шрифты pdf-lib не поддерживают кириллицу —
  // номер формируется только из цифр.
  const text = options.numberStyle === 'of' ? `${pageNumber} / ${lastNumber}` : `${pageNumber}`;

  // Размер шрифта: авто — пропорционально формату листа (А4 ≈ 10 pt)
  let fontSize: number;
  if (options.autoSize) {
    const scale = Math.min(vw, vh) / 595.28; // отношение короткой стороны к А4
    fontSize = 10 * Math.max(1, Math.min(3.2, scale));
  } else {
    fontSize = options.fixedFontSizePt;
  }
  fontSize = Math.max(6, fontSize);

  // Рамка подстраивается под шрифт: ширина — по фактической ширине цифр,
  // высота — по высоте прописных знаков (cap height) выбранного шрифта.
  const textWidth = font.widthOfTextAtSize(text, fontSize);
  const capHeight = capHeightOf(font, fontSize);
  const padX = fontSize * 0.42;
  const padY = fontSize * 0.36;
  const frameW = textWidth + 2 * padX;
  const frameH = capHeight + 2 * padY;
  const lineWidth = Math.max(0.5, Math.min(2, fontSize * 0.055));

  // Положение рамки в видимых координатах
  let vx = 0;
  let vy = 0;
  switch (options.position) {
    case 'bottom-left':
      vx = margin; vy = margin;
      break;
    case 'bottom-center':
      vx = (vw - frameW) / 2; vy = margin;
      break;
    case 'bottom-right':
      vx = vw - margin - frameW; vy = margin;
      break;
    case 'top-left':
      vx = margin; vy = vh - margin - frameH;
      break;
    case 'top-center':
      vx = (vw - frameW) / 2; vy = vh - margin - frameH;
      break;
    case 'top-right':
      vx = vw - margin - frameW; vy = vh - margin - frameH;
      break;
  }

  // Базовая линия текста: цифры не имеют нижних выносных элементов,
  // поэтому вертикальное центрирование = рамка снизу + padY
  const baselineVy = vy + padY;

  const frameOrigin = visualToPdf(vx, vy, box.width, box.height, rot);
  const textOrigin = visualToPdf(vx + padX, baselineVy, box.width, box.height, rot);
  // сдвиг в систему координат страницы: начало видимой области
  // может не совпадать с началом координат MediaBox
  frameOrigin.x += box.x;
  frameOrigin.y += box.y;
  textOrigin.x += box.x;
  textOrigin.y += box.y;

  const black = rgb(0, 0, 0);

  page.drawRectangle({
    x: frameOrigin.x,
    y: frameOrigin.y,
    width: frameW,
    height: frameH,
    rotate: degrees(rot),
    borderColor: black,
    borderWidth: lineWidth,
    color: options.whiteBackdrop ? rgb(1, 1, 1) : undefined,
  });

  page.drawText(text, {
    x: textOrigin.x,
    y: textOrigin.y,
    size: fontSize,
    font,
    color: black,
    rotate: degrees(rot),
  });
}

/**
 * Встроить выбранный шрифт в документ (fontkit + сабсеттинг,
 * при ошибке сабсеттинга — встроить шрифт целиком).
 */
async function embedStampFont(doc: PDFDocument, fontId: StampFontId): Promise<PDFFont> {
  const def = getFontDef(fontId);
  const bytes = await loadFontBytes(def);
  doc.registerFontkit(fontkit as Parameters<PDFDocument['registerFontkit']>[0]);
  try {
    return await doc.embedFont(bytes, { subset: true });
  } catch {
    // некоторые шрифты не поддаются сабсеттингу — встраиваем целиком
    return await doc.embedFont(bytes, { subset: false });
  }
}

/**
 * Проставить сквозную нумерацию страниц тома.
 * @param sourceBytes исходный PDF
 * @param options параметры нумерации
 */
export async function applyNumbering(
  sourceBytes: ArrayBuffer | Uint8Array,
  options: NumberingOptions,
): Promise<NumberingResult> {
  const doc = await PDFDocument.load(sourceBytes, {
    ignoreEncryption: true,
    updateMetadata: false,
  });

  const font = await embedStampFont(doc, options.fontId);
  const pages = doc.getPages();
  const total = pages.length;
  const lastNumber = options.startNumber + total - 1;

  const metas: PageMeta[] = [];

  for (let i = 0; i < total; i++) {
    const page = pages[i];
    const box = getEffectiveBox(page); // видимая область страницы
    const rot = normalizeRotation(page.getRotation().angle);
    const swapped = rot === 90 || rot === 270;
    const vw = swapped ? box.height : box.width;
    const vh = swapped ? box.width : box.height;

    const pageNumber = options.startNumber + i;
    const stamped = !(i === 0 && options.skipTitlePage);

    if (stamped) {
      drawStamp(page, font, pageNumber, lastNumber, options, {
        box,
        vw,
        vh,
        rot,
      });
    }

    metas.push({
      index: i,
      visualWidthPt: vw,
      visualHeightPt: vh,
      rotation: rot,
      formatLabel: detectFormat(vw, vh),
      stamped,
      pageNumber,
    });
  }

  const bytes = await doc.save({ useObjectStreams: true });
  return { bytes, pages: metas };
}
