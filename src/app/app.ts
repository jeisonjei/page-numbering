import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  HostListener,
  computed,
  signal,
  viewChild,
} from '@angular/core';
import {
  DEFAULT_OPTIONS,
  POSITION_LABELS,
  STAMP_FONTS,
  applyNumbering,
  getFontDef,
  type NumberingOptions,
  type PageMeta,
  type StampFontId,
  type StampPosition,
} from './lib/numbering';
import { renderPageToCanvas } from './lib/preview';

@Component({
  selector: 'app-root',
  templateUrl: './app.html',
  styleUrl: './app.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class App {
  protected readonly positionLabels = POSITION_LABELS;
  protected readonly positions: StampPosition[] = [
    'bottom-center',
    'bottom-right',
    'bottom-left',
    'top-center',
    'top-right',
    'top-left',
  ];
  protected readonly fonts = STAMP_FONTS;

  constructor() {
    // Предпросмотр шрифтов в браузере (FontFace API) — не блокирует UI
    void this.ensurePreviewFonts();
  }

  // ---- состояние -----------------------------------------------------
  protected readonly fileLoaded = signal(false);
  protected readonly fileName = signal('');
  protected readonly fileSizeMb = signal(0);
  protected readonly pages = signal<PageMeta[]>([]);
  protected readonly options = signal<NumberingOptions>({ ...DEFAULT_OPTIONS });
  protected readonly currentIndex = signal(0);
  protected readonly busy = signal(false);
  protected readonly rendering = signal(false);
  protected readonly error = signal('');
  protected readonly dragOver = signal(false);
  protected readonly processedReady = signal(false);

  private originalBytes: Uint8Array | null = null;
  private processedBytes: Uint8Array | null = null;
  private processSeq = 0;
  private renderSeq = 0;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private lastRenderedKey = '';
  /** цепочка последовательных рендеров — исключает параллельный доступ к canvas */
  private renderChain: Promise<void> = Promise.resolve();

  protected readonly total = computed(() => this.pages().length);
  protected readonly currentPage = computed<PageMeta | null>(() => {
    const list = this.pages();
    const i = this.currentIndex();
    return i >= 0 && i < list.length ? list[i] : null;
  });
  protected readonly stampedCount = computed(() => this.pages().filter(p => p.stamped).length);
  protected readonly formatSummary = computed(() => {
    const counts = new Map<string, number>();
    for (const p of this.pages()) {
      const key = p.formatLabel.replace(', книжный', '').replace(', альбомный', '');
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([name, count]) => `${name} — ${count}`)
      .join('; ');
  });
  protected readonly lastNumber = computed(() => {
    const list = this.pages();
    return list.length ? list[list.length - 1].pageNumber : 0;
  });

  /** Позиция рамки на мини-схеме страницы */
  protected readonly miniFrameStyle = computed<Record<string, string>>(() => {
    const pos = this.options().position;
    const style: Record<string, string> = {};
    style[pos.startsWith('top') ? 'top' : 'bottom'] = '10%';
    if (pos.endsWith('left')) {
      style['left'] = '12%';
    } else if (pos.endsWith('right')) {
      style['right'] = '12%';
    } else {
      style['left'] = '50%';
      style['transform'] = 'translateX(-50%)';
    }
    return style;
  });

  private readonly canvas = viewChild.required<ElementRef<HTMLCanvasElement>>('previewCanvas');
  private readonly previewPane = viewChild.required<ElementRef<HTMLElement>>('previewPane');

  // ---- загрузка файла --------------------------------------------------
  protected onFileSelected(event: Event): void {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (file) void this.loadFile(file);
    input.value = '';
  }

  protected onDrop(event: DragEvent): void {
    event.preventDefault();
    this.dragOver.set(false);
    const file = event.dataTransfer?.files?.[0];
    if (file) void this.loadFile(file);
  }

  protected onDragOver(event: DragEvent): void {
    event.preventDefault();
    this.dragOver.set(true);
  }

  protected onDragLeave(event: DragEvent): void {
    event.preventDefault();
    this.dragOver.set(false);
  }

  protected async loadFile(file: File): Promise<void> {
    this.error.set('');
    if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') {
      this.error.set('Выберите файл в формате PDF.');
      return;
    }
    this.busy.set(true);
    try {
      const buffer = await file.arrayBuffer();
      this.originalBytes = new Uint8Array(buffer);
      this.fileName.set(file.name);
      this.fileSizeMb.set(Math.round((file.size / (1024 * 1024)) * 10) / 10);
      this.processedBytes = null;
      this.processedReady.set(false);
      this.fileLoaded.set(true);
      this.currentIndex.set(0);
      this.lastRenderedKey = '';
      await this.processNow();
    } catch (e) {
      console.error(e);
      this.error.set('Не удалось открыть PDF. Возможно, файл повреждён или защищён паролем.');
      this.fileLoaded.set(false);
      this.busy.set(false);
    }
  }

  protected reset(): void {
    this.fileLoaded.set(false);
    this.pages.set([]);
    this.originalBytes = null;
    this.processedBytes = null;
    this.processedReady.set(false);
    this.error.set('');
    this.currentIndex.set(0);
    this.lastRenderedKey = '';
  }

  // ---- параметры -------------------------------------------------------
  protected setPosition(position: StampPosition): void {
    this.updateOptions({ position });
  }

  protected setFont(fontId: StampFontId): void {
    this.updateOptions({ fontId });
  }

  /** CSS-семейство для предпросмотра шрифта в интерфейсе */
  protected fontCss(fontId: StampFontId): string {
    return `'${getFontDef(fontId).cssFamily}', Arial, sans-serif`;
  }

  /** Пояснение под карточками выбора шрифта */
  protected getFontNote(fontId: StampFontId): string {
    return getFontDef(fontId).note;
  }

  /** Текст живого образца номера */
  protected readonly sampleText = computed(() => {
    const style = this.options().numberStyle;
    return style === 'of' ? `12 / ${Math.max(this.lastNumber(), 12)}` : '12';
  });

  /** Размер живого образца, px */
  protected readonly sampleFontSize = computed(() =>
    this.options().autoSize ? 16 : Math.min(34, Math.max(14, this.options().fixedFontSizePt)),
  );

  /**
   * Подключает шрифтовые файлы к браузерному рендеру (для карточек
   * выбора шрифта и живого образца). Ошибки не критичны: предпросмотр
   * в PDF не зависит от них.
   */
  private async ensurePreviewFonts(): Promise<void> {
    try {
      await Promise.all(
        STAMP_FONTS.map(async def => {
          if (document.fonts.check(`16px '${def.cssFamily}'`)) return;
          const url = new URL(def.file, document.baseURI).href;
          const face = new FontFace(def.cssFamily, `url(${url})`);
          const loaded = await face.load();
          document.fonts.add(loaded);
        }),
      );
    } catch (e) {
      console.warn('Не удалось подключить шрифты для предпросмотра:', e);
    }
  }

  protected toggleOption(key: 'skipTitlePage' | 'autoSize' | 'whiteBackdrop', value: boolean): void {
    this.updateOptions({ [key]: value } as Partial<NumberingOptions>);
  }

  protected setNumberStyle(style: 'plain' | 'of'): void {
    this.updateOptions({ numberStyle: style });
  }

  protected onMarginInput(event: Event): void {
    const raw = (event.target as HTMLInputElement).valueAsNumber;
    if (!isNaN(raw)) this.updateOptions({ marginMM: Math.min(50, Math.max(2, raw)) });
  }

  protected onFontSizeInput(event: Event): void {
    const raw = (event.target as HTMLInputElement).valueAsNumber;
    if (!isNaN(raw)) this.updateOptions({ fixedFontSizePt: Math.min(72, Math.max(6, raw)) });
  }

  protected onStartNumberInput(event: Event): void {
    const raw = (event.target as HTMLInputElement).valueAsNumber;
    if (!isNaN(raw) && raw >= 1) this.updateOptions({ startNumber: Math.min(9999, Math.floor(raw)) });
  }

  private updateOptions(patch: Partial<NumberingOptions>): void {
    this.options.update(opts => ({ ...opts, ...patch }));
    this.scheduleProcess();
  }

  private scheduleProcess(): void {
    if (!this.fileLoaded()) return;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => void this.processNow(), 350);
  }

  // ---- обработка -------------------------------------------------------
  private async processNow(): Promise<void> {
    if (!this.originalBytes) return;
    const seq = ++this.processSeq;
    this.busy.set(true);
    this.error.set('');
    try {
      const result = await applyNumbering(this.originalBytes, this.options());
      if (seq !== this.processSeq) return; // устаревший запуск
      this.processedBytes = result.bytes;
      this.pages.set(result.pages);
      this.processedReady.set(true);
      this.lastRenderedKey = '';
      this.scheduleRender();
    } catch (e) {
      if (seq !== this.processSeq) return;
      console.error(e);
      this.error.set('Ошибка при обработке PDF. Попробуйте другой файл.');
    } finally {
      if (seq === this.processSeq) this.busy.set(false);
    }
  }

  // ---- предпросмотр ----------------------------------------------------
  protected goTo(index: number): void {
    const total = this.total();
    if (total === 0) return;
    const clamped = Math.min(total - 1, Math.max(0, index));
    if (clamped === this.currentIndex()) return;
    this.currentIndex.set(clamped);
    this.scheduleRender();
  }

  protected prev(): void {
    this.goTo(this.currentIndex() - 1);
  }

  protected next(): void {
    this.goTo(this.currentIndex() + 1);
  }

  @HostListener('window:resize')
  protected onResize(): void {
    if (this.fileLoaded()) this.scheduleRender();
  }

  /**
   * Ставит рендер текущей страницы в очередь. Рендеры выполняются строго
   * последовательно — pdf.js не допускает параллельного рендера на один canvas.
   */
  private scheduleRender(): void {
    if (!this.processedBytes) return;
    const meta = this.currentPage();
    if (!meta) return;

    const pane = this.previewPane().nativeElement;
    const cssWidth = Math.max(280, Math.min(900, pane.clientWidth - 24));
    const key = `${this.optionsString()}-${meta.index}-${cssWidth}`;
    if (key === this.lastRenderedKey) return;

    const seq = ++this.renderSeq;
    const bytes = this.processedBytes;
    this.rendering.set(true);

    this.renderChain = this.renderChain
      .catch(() => undefined)
      .then(async () => {
        if (seq !== this.renderSeq) return; // устаревший запрос
        try {
          const canvas = this.canvas().nativeElement;
          await renderPageToCanvas(canvas, bytes, meta.index + 1, cssWidth);
          this.lastRenderedKey = key;
        } catch (e) {
          if (seq === this.renderSeq) {
            console.error(e);
            this.error.set('Не удалось отобразить предпросмотр страницы.');
          }
        } finally {
          if (seq === this.renderSeq) this.rendering.set(false);
        }
      });
  }

  private optionsString(): string {
    const o = this.options();
    return [
      o.position,
      o.marginMM,
      o.skipTitlePage ? 1 : 0,
      o.startNumber,
      o.autoSize ? 1 : 0,
      o.fixedFontSizePt,
      o.numberStyle,
      o.whiteBackdrop ? 1 : 0,
      o.fontId,
    ].join('|');
  }

  // ---- скачивание ------------------------------------------------------
  protected download(): void {
    if (!this.processedBytes) return;
    const blob = new Blob([this.processedBytes as BlobPart], { type: 'application/pdf' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const base = this.fileName().replace(/\.pdf$/i, '');
    a.href = url;
    a.download = `${base}_сквозная_нумерация.pdf`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }
}
