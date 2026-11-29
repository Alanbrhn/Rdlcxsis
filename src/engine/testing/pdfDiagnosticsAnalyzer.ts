import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import {
  BoundsRect,
  ClassificationBasis,
  ComparisonDiagnosticsSummary,
  FontMetaInfo,
  GeometryDifferenceRecord,
  IntermediateLayoutModel,
  MismatchCategory,
  MismatchRegion,
  RdlcValidationResult,
  ReportDefinition,
  RootCauseHint,
  TextDifferenceRecord,
} from '../core/types.ts';

export interface ExtractedPdfLine {
  id: string;
  pageNumber: number;
  text: string;
  normalizedText: string;
  boundsPt: BoundsRect;
  font: FontMetaInfo;
  spanCount: number;
}

export interface ExtractedPdfImageBox {
  id: string;
  pageNumber: number;
  boundsPt: BoundsRect;
}

export interface ExtractedPdfVectorBox {
  id: string;
  pageNumber: number;
  kind: 'BORDER' | 'FILL';
  boundsPt: BoundsRect;
  colorHex?: string;
}

export interface ExtractedPdfPageDetails {
  pageNumber: number;
  pageWidthPt: number;
  pageHeightPt: number;
  rotationDeg: number;
  lines: ExtractedPdfLine[];
  images: ExtractedPdfImageBox[];
  vectors: ExtractedPdfVectorBox[];
}

export interface PipelineDiagnosticContext {
  rdlcSchemaVersion?: '2008' | '2016';
  rdlcSha256?: string;
  layoutModel?: IntermediateLayoutModel;
  reportDefinition?: ReportDefinition;
  rdlcValidation?: RdlcValidationResult;
  clippedRows?: Array<{
    page: number;
    tablixName: string;
    rowIndex: number;
    declaredHeightPt: number;
    requiredHeightPt: number;
    textPreview: string;
  }>;
  collisions?: Array<{
    page: number;
    container: string;
    itemA: string;
    itemB: string;
    overlapCm: string;
  }>;
  pageSpillovers?: Array<{
    sourcePage: number;
    renderedPages: number;
    compiledHeightPt: number;
    availableBodyHeightPt: number;
    offendingTablixes: string[];
  }>;
}

interface RawSpanPt {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  fontSizePt: number;
  fontName: string;
  fontFamily: string;
  isBold: boolean;
  isItalic: boolean;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function normalizeWhitespace(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

function normalizeFontFamilyBase(family: string): string {
  return family
    .toLowerCase()
    .replace(/^[a-z]{6}\+/, '')
    .replace(/[-_,](bold|italic|oblique|regular|medium|light|semibold|mt|psmt|roman)+/gi, '')
    .replace(/[^a-z0-9]/g, '');
}

function computeIou(a: BoundsRect, b: BoundsRect): number {
  const x0 = Math.max(a.x, b.x);
  const y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.width, b.x + b.width);
  const y1 = Math.min(a.y + a.height, b.y + b.height);
  if (x1 <= x0 || y1 <= y0) return 0;
  const inter = (x1 - x0) * (y1 - y0);
  const union = a.width * a.height + b.width * b.height - inter;
  return union > 0 ? round3(inter / union) : 0;
}

function boxesOverlap(a: BoundsRect, b: BoundsRect, margin = 0): boolean {
  return (
    a.x - margin <= b.x + b.width &&
    a.x + a.width + margin >= b.x &&
    a.y - margin <= b.y + b.height &&
    a.y + a.height + margin >= b.y
  );
}

function ptBoundsToPx(
  boundsPt: BoundsRect,
  pageWidthPt: number,
  pageHeightPt: number,
  imageWidth: number,
  imageHeight: number
): BoundsRect {
  const sx = pageWidthPt > 0 ? imageWidth / pageWidthPt : 1;
  const sy = pageHeightPt > 0 ? imageHeight / pageHeightPt : 1;
  return {
    x: Math.round(boundsPt.x * sx),
    y: Math.round(boundsPt.y * sy),
    width: Math.max(1, Math.round(boundsPt.width * sx)),
    height: Math.max(1, Math.round(boundsPt.height * sy)),
  };
}

function textSimilarityScore(a: string, b: string): number {
  const na = normalizeWhitespace(a).toLowerCase();
  const nb = normalizeWhitespace(b).toLowerCase();
  if (!na && !nb) return 1;
  if (!na || !nb) return 0;
  if (na === nb) return 1;

  // Bigram Dice coefficient + token overlap hybrid
  const tokensA = new Set(na.split(' ').filter(Boolean));
  const tokensB = new Set(nb.split(' ').filter(Boolean));
  let tokInter = 0;
  for (const t of tokensA) {
    if (tokensB.has(t)) tokInter++;
  }
  const tokenDice = (2 * tokInter) / Math.max(1, tokensA.size + tokensB.size);

  const bigrams = (s: string) => {
    const map = new Map<string, number>();
    for (let i = 0; i < s.length - 1; i++) {
      const bg = s.slice(i, i + 2);
      map.set(bg, (map.get(bg) ?? 0) + 1);
    }
    return map;
  };
  if (na.length < 2 || nb.length < 2) return tokenDice;
  const bgA = bigrams(na);
  const bgB = bigrams(nb);
  let bgInter = 0;
  for (const [bg, cnt] of bgA.entries()) {
    bgInter += Math.min(cnt, bgB.get(bg) ?? 0);
  }
  const bgDice = (2 * bgInter) / Math.max(1, na.length - 1 + (nb.length - 1));
  return round3(Math.max(tokenDice, bgDice));
}

function multiplyMatrix(a: number[], b: number[]): number[] {
  return [
    a[0] * b[0] + a[2] * b[1],
    a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3],
    a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4],
    a[1] * b[4] + a[3] * b[5] + a[5],
  ];
}

function rgbToHex(r: number, g: number, b: number): string {
  const toByte = (v: number) => Math.max(0, Math.min(255, Math.round(v <= 1 ? v * 255 : v)));
  return `#${toByte(r).toString(16).padStart(2, '0')}${toByte(g).toString(16).padStart(2, '0')}${toByte(b).toString(16).padStart(2, '0')}`.toUpperCase();
}

export async function extractPdfDocumentDetails(
  pdfBytes: Uint8Array
): Promise<ExtractedPdfPageDetails[]> {
  if (!pdfBytes || pdfBytes.byteLength === 0) return [];
  try {
    const loadingTask = pdfjsLib.getDocument({
      data: new Uint8Array(pdfBytes),
      useSystemFonts: true,
      verbosity: 0,
    });
    const pdfDoc = await loadingTask.promise;
    const pages: ExtractedPdfPageDetails[] = [];

    for (let pageNum = 1; pageNum <= pdfDoc.numPages; pageNum++) {
      const page = await pdfDoc.getPage(pageNum);
      const viewport = page.getViewport({ scale: 1.0 });
      const pageWidthPt = round2(viewport.width);
      const pageHeightPt = round2(viewport.height);
      const rotationDeg = page.rotate ?? 0;

      const textContent = await page.getTextContent();
      const styles = (textContent.styles ?? {}) as Record<string, { fontFamily?: string }>;
      const rawSpans: RawSpanPt[] = [];

      for (const item of textContent.items as Array<{
        str?: string;
        transform?: number[];
        width?: number;
        height?: number;
        fontName?: string;
      }>) {
        if (typeof item.str !== 'string' || item.str.trim().length === 0) continue;
        if (!Array.isArray(item.transform) || item.transform.length < 6) continue;

        const tx = pdfjsLib.Util.transform(viewport.transform, item.transform);
        const fontSizePt = round2(Math.max(4.5, Math.hypot(tx[0], tx[1]) || Math.hypot(tx[2], tx[3]) || 9));
        const width = round2(Math.max(2, item.width ?? item.str.length * fontSizePt * 0.48));
        const height = round2(Math.max(fontSizePt * 1.1, item.height ?? fontSizePt * 1.15));
        const x = round2(tx[4]);
        // In viewport-transformed coords, tx[5] is baseline Y from top-left
        const y = round2(tx[5] - fontSizePt * 0.85);

        const fontName = item.fontName ?? '';
        let fontFamily = styles[fontName]?.fontFamily ?? fontName;
        try {
          if (fontName && page.commonObjs.has(fontName)) {
            const obj = page.commonObjs.get(fontName) as { name?: string } | undefined;
            if (obj?.name) fontFamily = `${obj.name} ${fontFamily}`.trim();
          }
        } catch {
          // Ignore unresolved font object
        }

        const fontHint = `${fontName} ${fontFamily}`.toLowerCase();
        const isBold = /\b(bold|black|heavy|semibold|demi|bd)\b|[-_]b\b/.test(fontHint);
        const isItalic = /\b(italic|oblique|slant)\b|[-_]i\b/.test(fontHint);

        rawSpans.push({
          text: item.str,
          x,
          y,
          width,
          height,
          fontSizePt,
          fontName,
          fontFamily: fontFamily || 'sans-serif',
          isBold,
          isItalic,
        });
      }

      // Group spans into logical visual lines sorted top-to-bottom, left-to-right
      rawSpans.sort((a, b) => a.y - b.y || a.x - b.x);
      const lineGroups: RawSpanPt[][] = [];
      for (const sp of rawSpans) {
        let placed = false;
        for (let i = lineGroups.length - 1; i >= 0 && i >= lineGroups.length - 8; i--) {
          const ref = lineGroups[i][0];
          const yTol = Math.max(2.2, 0.4 * Math.min(ref.fontSizePt, sp.fontSizePt));
          if (Math.abs(sp.y - ref.y) <= yTol) {
            lineGroups[i].push(sp);
            placed = true;
            break;
          }
        }
        if (!placed) lineGroups.push([sp]);
      }

      const lines: ExtractedPdfLine[] = lineGroups.map((group, idx) => {
        group.sort((a, b) => a.x - b.x);
        let text = '';
        let prevEndX = group[0].x;
        for (let i = 0; i < group.length; i++) {
          const g = group[i];
          if (i > 0) {
            const gap = g.x - prevEndX;
            if (gap > Math.max(1.2, g.fontSizePt * 0.16) && !text.endsWith(' ') && !g.text.startsWith(' ')) {
              text += ' ';
            }
          }
          text += g.text;
          prevEndX = Math.max(prevEndX, g.x + g.width);
        }

        const minX = Math.min(...group.map((g) => g.x));
        const minY = Math.min(...group.map((g) => g.y));
        const maxX = Math.max(...group.map((g) => g.x + g.width));
        const maxY = Math.max(...group.map((g) => g.y + g.height));
        const dominant = group.reduce((best, cur) =>
          cur.text.trim().length > best.text.trim().length ? cur : best
        );

        return {
          id: `L-${pageNum}-${idx + 1}`,
          pageNumber: pageNum,
          text: text.trim(),
          normalizedText: normalizeWhitespace(text),
          boundsPt: {
            x: round2(minX),
            y: round2(minY),
            width: round2(Math.max(1, maxX - minX)),
            height: round2(Math.max(1, maxY - minY)),
          },
          font: {
            fontFamily: dominant.fontFamily,
            fontName: dominant.fontName,
            fontSizePt: dominant.fontSizePt,
            isBold: group.some((g) => g.isBold),
            isItalic: group.some((g) => g.isItalic),
          },
          spanCount: group.length,
        };
      });

      // Extract image and vector bounds via operator list
      const images: ExtractedPdfImageBox[] = [];
      const vectors: ExtractedPdfVectorBox[] = [];
      try {
        const opList = await page.getOperatorList();
        const OPS = pdfjsLib.OPS;
        const ctmStack: number[][] = [];
        let ctm = [...viewport.transform];
        let fillHex = '#000000';
        let strokeHex = '#000000';

        const toViewportBox = (x0: number, y0: number, w: number, h: number): BoundsRect => {
          const corners = [
            [x0, y0],
            [x0 + w, y0],
            [x0, y0 + h],
            [x0 + w, y0 + h],
          ].map(([px, py]) => [
            ctm[0] * px + ctm[2] * py + ctm[4],
            ctm[1] * px + ctm[3] * py + ctm[5],
          ]);
          const xs = corners.map((c) => c[0]);
          const ys = corners.map((c) => c[1]);
          const minX = Math.min(...xs);
          const minY = Math.min(...ys);
          const maxX = Math.max(...xs);
          const maxY = Math.max(...ys);
          return {
            x: round2(minX),
            y: round2(minY),
            width: round2(Math.max(0.5, maxX - minX)),
            height: round2(Math.max(0.5, maxY - minY)),
          };
        };

        for (let i = 0; i < opList.fnArray.length; i++) {
          const fn = opList.fnArray[i];
          const args = opList.argsArray[i] as unknown[];

          if (fn === OPS.save) {
            ctmStack.push([...ctm]);
          } else if (fn === OPS.restore) {
            ctm = ctmStack.pop() ?? [...viewport.transform];
          } else if (fn === OPS.transform && Array.isArray(args) && args.length >= 6) {
            ctm = multiplyMatrix(ctm, args.map(Number));
          } else if (fn === OPS.setFillRGBColor && Array.isArray(args) && args.length >= 3) {
            fillHex = rgbToHex(Number(args[0]), Number(args[1]), Number(args[2]));
          } else if (fn === OPS.setStrokeRGBColor && Array.isArray(args) && args.length >= 3) {
            strokeHex = rgbToHex(Number(args[0]), Number(args[1]), Number(args[2]));
          } else if (
            fn === OPS.paintImageXObject ||
            fn === OPS.paintInlineImageXObject ||
            fn === OPS.paintImageMaskXObject
          ) {
            const box = toViewportBox(0, 0, 1, 1);
            if (box.width >= 6 && box.height >= 6) {
              images.push({
                id: `IMG-${pageNum}-${images.length + 1}`,
                pageNumber: pageNum,
                boundsPt: box,
              });
            }
          } else if (fn === OPS.constructPath && Array.isArray(args) && args.length >= 2) {
            const ops = args[0] as number[] | undefined;
            const coords = args[1] as number[] | undefined;
            if (Array.isArray(ops) && Array.isArray(coords)) {
              let ci = 0;
              let curX = 0;
              let curY = 0;
              for (const op of ops) {
                if (op === OPS.moveTo && ci + 1 < coords.length) {
                  curX = coords[ci++];
                  curY = coords[ci++];
                } else if (op === OPS.lineTo && ci + 1 < coords.length) {
                  const nx = coords[ci++];
                  const ny = coords[ci++];
                  const box = toViewportBox(
                    Math.min(curX, nx),
                    Math.min(curY, ny),
                    Math.abs(nx - curX),
                    Math.abs(ny - curY)
                  );
                  if ((box.width >= 10 && box.height <= 4) || (box.height >= 10 && box.width <= 4)) {
                    vectors.push({
                      id: `VEC-${pageNum}-${vectors.length + 1}`,
                      pageNumber: pageNum,
                      kind: 'BORDER',
                      boundsPt: box,
                      colorHex: strokeHex,
                    });
                  }
                  curX = nx;
                  curY = ny;
                } else if (op === OPS.rectangle && ci + 3 < coords.length) {
                  const rx = coords[ci++];
                  const ry = coords[ci++];
                  const rw = coords[ci++];
                  const rh = coords[ci++];
                  const box = toViewportBox(rx, ry, rw, rh);
                  const isThinLine =
                    (box.width >= 10 && box.height <= 3.5) || (box.height >= 10 && box.width <= 3.5);
                  if (isThinLine) {
                    vectors.push({
                      id: `VEC-${pageNum}-${vectors.length + 1}`,
                      pageNumber: pageNum,
                      kind: 'BORDER',
                      boundsPt: box,
                      colorHex: strokeHex,
                    });
                  } else if (box.width >= 12 && box.height >= 8) {
                    vectors.push({
                      id: `VEC-${pageNum}-${vectors.length + 1}`,
                      pageNumber: pageNum,
                      kind: 'FILL',
                      boundsPt: box,
                      colorHex: fillHex,
                    });
                  }
                } else if (op === OPS.curveTo && ci + 5 < coords.length) {
                  ci += 4;
                  curX = coords[ci++];
                  curY = coords[ci++];
                } else if ((op === OPS.curveTo2 || op === OPS.curveTo3) && ci + 3 < coords.length) {
                  ci += 2;
                  curX = coords[ci++];
                  curY = coords[ci++];
                }
              }
            }
          }
        }
      } catch {
        // Vector/image operator inspection is best-effort
      }

      pages.push({
        pageNumber: pageNum,
        pageWidthPt,
        pageHeightPt,
        rotationDeg,
        lines,
        images,
        vectors,
      });
    }

    return pages;
  } catch {
    return [];
  }
}

export interface PageDeepDiagnostics {
  textDifferences: TextDifferenceRecord[];
  geometryDifferences: GeometryDifferenceRecord[];
  annotatedRegions: MismatchRegion[];
  pageHints: RootCauseHint[];
}

export function analyzePageDifferences(params: {
  pageNumber: number;
  imageWidth: number;
  imageHeight: number;
  origPage?: ExtractedPdfPageDetails;
  genPage?: ExtractedPdfPageDetails;
  detectedRegions: MismatchRegion[];
  pipelineContext?: PipelineDiagnosticContext;
}): PageDeepDiagnostics {
  const { pageNumber, imageWidth, imageHeight, origPage, genPage, detectedRegions, pipelineContext } = params;

  const pageWidthPt = origPage?.pageWidthPt ?? genPage?.pageWidthPt ?? 595.28;
  const pageHeightPt = origPage?.pageHeightPt ?? genPage?.pageHeightPt ?? 841.89;

  const textDifferences: TextDifferenceRecord[] = [];
  const geometryDifferences: GeometryDifferenceRecord[] = [];
  let textSeq = 1;
  let geomSeq = 1;
  const nextTextId = () => `TD-P${pageNumber}-${String(textSeq++).padStart(3, '0')}`;
  const nextGeomId = () => `GD-P${pageNumber}-${String(geomSeq++).padStart(3, '0')}`;

  const origLines = origPage?.lines ?? [];
  const genLines = genPage?.lines ?? [];

  if (origPage && genPage) {
    const matchedOrig = new Set<number>();
    const matchedGen = new Set<number>();

    const recordMatchedLinePair = (oLine: ExtractedPdfLine, gLine: ExtractedPdfLine, sim: number) => {
      const oPx = ptBoundsToPx(oLine.boundsPt, pageWidthPt, pageHeightPt, imageWidth, imageHeight);
      const gPx = ptBoundsToPx(gLine.boundsPt, pageWidthPt, pageHeightPt, imageWidth, imageHeight);

      const dx = round2(gLine.boundsPt.x - oLine.boundsPt.x);
      const dy = round2(gLine.boundsPt.y - oLine.boundsPt.y);
      const dw = round2(gLine.boundsPt.width - oLine.boundsPt.width);
      const dh = round2(gLine.boundsPt.height - oLine.boundsPt.height);
      const displacement = round2(Math.hypot(dx, dy));
      const iou = computeIou(oLine.boundsPt, gLine.boundsPt);

      const hasPosShift = Math.abs(dx) > 1.5 || Math.abs(dy) > 1.5;
      const hasSizeDiff = Math.abs(dw) > 4.0 || Math.abs(dh) > 2.5;
      const fontSizeDelta = Math.abs(gLine.font.fontSizePt - oLine.font.fontSizePt);
      const famA = normalizeFontFamilyBase(oLine.font.fontFamily);
      const famB = normalizeFontFamilyBase(gLine.font.fontFamily);
      const hasFontDiff =
        fontSizeDelta >= 0.75 ||
        oLine.font.isBold !== gLine.font.isBold ||
        oLine.font.isItalic !== gLine.font.isItalic ||
        (famA.length >= 3 && famB.length >= 3 && famA !== famB && !famB.includes(famA) && !famA.includes(famB));

      const oCenter = oLine.boundsPt.x + oLine.boundsPt.width / 2;
      const gCenter = gLine.boundsPt.x + gLine.boundsPt.width / 2;
      const isCenteredOrig = Math.abs(oCenter - pageWidthPt / 2) < 18 && oLine.boundsPt.x > pageWidthPt * 0.15;
      const isCenteredGen = Math.abs(gCenter - pageWidthPt / 2) < 18 && gLine.boundsPt.x > pageWidthPt * 0.15;
      const hasAlignDiff =
        Math.abs(dx) > 10 &&
        Math.abs(dw) <= 10 &&
        isCenteredOrig !== isCenteredGen;

      if (sim < 0.999) {
        textDifferences.push({
          diffId: nextTextId(),
          pageNumber,
          type: 'TEXT_DIFFERENCE',
          category: 'Text Difference',
          classificationBasis: 'exact_measurement',
          originalText: oLine.text,
          generatedText: gLine.text,
          originalBounds: oLine.boundsPt,
          generatedBounds: gLine.boundsPt,
          originalBoundsPx: oPx,
          generatedBoundsPx: gPx,
          originalFont: oLine.font,
          generatedFont: gLine.font,
          deltaPt: { x: dx, y: dy, width: dw, height: dh },
          textSimilarity: sim,
          detail: `Text content differs (${Math.round(sim * 100)}% similarity).`,
        });
      }

      if (hasAlignDiff) {
        textDifferences.push({
          diffId: nextTextId(),
          pageNumber,
          type: 'ALIGNMENT_DIFFERENCE',
          category: 'Alignment Difference',
          classificationBasis: 'heuristic',
          originalText: oLine.text,
          generatedText: gLine.text,
          originalBounds: oLine.boundsPt,
          generatedBounds: gLine.boundsPt,
          originalBoundsPx: oPx,
          generatedBoundsPx: gPx,
          originalFont: oLine.font,
          generatedFont: gLine.font,
          deltaPt: { x: dx, y: dy, width: dw, height: dh },
          detail: `Horizontal alignment shifted (dx=${dx}pt; origCentered=${isCenteredOrig}, genCentered=${isCenteredGen}).`,
        });
      } else if (hasPosShift) {
        textDifferences.push({
          diffId: nextTextId(),
          pageNumber,
          type: 'POSITION_SHIFT',
          category: 'Position Shift',
          classificationBasis: 'exact_measurement',
          originalText: oLine.text,
          generatedText: gLine.text,
          originalBounds: oLine.boundsPt,
          generatedBounds: gLine.boundsPt,
          originalBoundsPx: oPx,
          generatedBoundsPx: gPx,
          originalFont: oLine.font,
          generatedFont: gLine.font,
          deltaPt: { x: dx, y: dy, width: dw, height: dh },
          detail: `Position shifted by (${dx}pt, ${dy}pt).`,
        });
      }

      if (hasFontDiff) {
        textDifferences.push({
          diffId: nextTextId(),
          pageNumber,
          type: 'FONT_DIFFERENCE',
          category: 'Font Difference',
          classificationBasis: 'exact_measurement',
          originalText: oLine.text,
          generatedText: gLine.text,
          originalBounds: oLine.boundsPt,
          generatedBounds: gLine.boundsPt,
          originalBoundsPx: oPx,
          generatedBoundsPx: gPx,
          originalFont: oLine.font,
          generatedFont: gLine.font,
          deltaPt: { x: dx, y: dy, width: dw, height: dh },
          detail: `Font changed: ${oLine.font.fontFamily} ${oLine.font.fontSizePt}pt (B:${oLine.font.isBold}/I:${oLine.font.isItalic}) vs ${gLine.font.fontFamily} ${gLine.font.fontSizePt}pt (B:${gLine.font.isBold}/I:${gLine.font.isItalic}).`,
        });
      }

      if (hasSizeDiff && !hasFontDiff) {
        textDifferences.push({
          diffId: nextTextId(),
          pageNumber,
          type: 'SIZE_DIFFERENCE',
          category: 'Size Difference',
          classificationBasis: 'exact_measurement',
          originalText: oLine.text,
          generatedText: gLine.text,
          originalBounds: oLine.boundsPt,
          generatedBounds: gLine.boundsPt,
          originalBoundsPx: oPx,
          generatedBoundsPx: gPx,
          deltaPt: { x: dx, y: dy, width: dw, height: dh },
          detail: `Text bounding box dimensions differ by (dw=${dw}pt, dh=${dh}pt).`,
        });
      }

      if (hasPosShift || hasSizeDiff) {
        geometryDifferences.push({
          diffId: nextGeomId(),
          pageNumber,
          elementType: 'TEXT',
          label: oLine.text.slice(0, 64),
          originalBounds: oLine.boundsPt,
          generatedBounds: gLine.boundsPt,
          originalBoundsPx: oPx,
          generatedBoundsPx: gPx,
          delta: { x: dx, y: dy, width: dw, height: dh },
          deltaPx: {
            x: gPx.x - oPx.x,
            y: gPx.y - oPx.y,
            width: gPx.width - oPx.width,
            height: gPx.height - oPx.height,
          },
          iou,
          relativeDisplacementPt: displacement,
          alignmentChange: hasAlignDiff ? `Centered=${isCenteredOrig} -> ${isCenteredGen}` : undefined,
          category: hasAlignDiff ? 'Alignment Difference' : hasPosShift ? 'Position Shift' : 'Size Difference',
          classificationBasis: hasAlignDiff ? 'heuristic' : 'exact_measurement',
        });
      }
    };

    // Pass 1: Exact normalized text match (closest spatially)
    for (let oi = 0; oi < origLines.length; oi++) {
      const o = origLines[oi];
      if (!o.normalizedText) continue;
      let bestGi = -1;
      let bestDist = Infinity;
      for (let gi = 0; gi < genLines.length; gi++) {
        if (matchedGen.has(gi)) continue;
        const g = genLines[gi];
        if (g.normalizedText !== o.normalizedText) continue;
        const dist = Math.hypot(g.boundsPt.x - o.boundsPt.x, g.boundsPt.y - o.boundsPt.y);
        if (dist < bestDist && dist <= 180) {
          bestDist = dist;
          bestGi = gi;
        }
      }
      if (bestGi >= 0) {
        matchedOrig.add(oi);
        matchedGen.add(bestGi);
        recordMatchedLinePair(o, genLines[bestGi], 1.0);
      }
    }

    // Pass 2: Multi-line wrapping / merging match (1 orig line -> 2..4 gen lines, or vice-versa)
    for (let oi = 0; oi < origLines.length; oi++) {
      if (matchedOrig.has(oi)) continue;
      const o = origLines[oi];
      if (o.normalizedText.length < 12) continue;

      const nearbyGen = genLines
        .map((g, gi) => ({ g, gi }))
        .filter(
          ({ g, gi }) =>
            !matchedGen.has(gi) &&
            Math.abs(g.boundsPt.x - o.boundsPt.x) <= 24 &&
            g.boundsPt.y >= o.boundsPt.y - 24 &&
            g.boundsPt.y <= o.boundsPt.y + 72
        )
        .sort((a, b) => a.g.boundsPt.y - b.g.boundsPt.y);

      if (nearbyGen.length >= 2) {
        for (let k = 2; k <= Math.min(4, nearbyGen.length); k++) {
          const slice = nearbyGen.slice(0, k);
          const combined = normalizeWhitespace(slice.map((s) => s.g.text).join(' '));
          const sim = textSimilarityScore(o.normalizedText, combined);
          if (sim >= 0.84) {
            matchedOrig.add(oi);
            slice.forEach((s) => matchedGen.add(s.gi));
            const minX = Math.min(...slice.map((s) => s.g.boundsPt.x));
            const minY = Math.min(...slice.map((s) => s.g.boundsPt.y));
            const maxX = Math.max(...slice.map((s) => s.g.boundsPt.x + s.g.boundsPt.width));
            const maxY = Math.max(...slice.map((s) => s.g.boundsPt.y + s.g.boundsPt.height));
            const gBounds: BoundsRect = {
              x: round2(minX),
              y: round2(minY),
              width: round2(maxX - minX),
              height: round2(maxY - minY),
            };
            textDifferences.push({
              diffId: nextTextId(),
              pageNumber,
              type: 'WRAPPING_DIFFERENCE',
              category: 'Wrapping Difference',
              classificationBasis: 'exact_measurement',
              originalText: o.text,
              generatedText: combined,
              originalBounds: o.boundsPt,
              generatedBounds: gBounds,
              originalBoundsPx: ptBoundsToPx(o.boundsPt, pageWidthPt, pageHeightPt, imageWidth, imageHeight),
              generatedBoundsPx: ptBoundsToPx(gBounds, pageWidthPt, pageHeightPt, imageWidth, imageHeight),
              originalLineCount: 1,
              generatedLineCount: k,
              textSimilarity: sim,
              detail: `Original 1 line wrapped into ${k} lines in generated PDF.`,
            });
            break;
          }
        }
      }
    }

    // Pass 3: Fuzzy / spatial match on remaining lines
    for (let oi = 0; oi < origLines.length; oi++) {
      if (matchedOrig.has(oi)) continue;
      const o = origLines[oi];
      let bestGi = -1;
      let bestScore = 0;
      for (let gi = 0; gi < genLines.length; gi++) {
        if (matchedGen.has(gi)) continue;
        const g = genLines[gi];
        if (Math.abs(g.boundsPt.y - o.boundsPt.y) > 45) continue;
        const sim = textSimilarityScore(o.normalizedText, g.normalizedText);
        if (sim >= 0.65 && sim > bestScore) {
          bestScore = sim;
          bestGi = gi;
        }
      }
      if (bestGi >= 0) {
        matchedOrig.add(oi);
        matchedGen.add(bestGi);
        recordMatchedLinePair(o, genLines[bestGi], bestScore);
      }
    }

    // Pass 4: Unmatched original -> MISSING_CONTENT, unmatched generated -> EXTRA_CONTENT
    for (let oi = 0; oi < origLines.length; oi++) {
      if (matchedOrig.has(oi)) continue;
      const o = origLines[oi];
      textDifferences.push({
        diffId: nextTextId(),
        pageNumber,
        type: 'MISSING_CONTENT',
        category: 'Missing Content',
        classificationBasis: 'exact_measurement',
        originalText: o.text,
        generatedText: null,
        originalBounds: o.boundsPt,
        generatedBounds: null,
        originalBoundsPx: ptBoundsToPx(o.boundsPt, pageWidthPt, pageHeightPt, imageWidth, imageHeight),
        generatedBoundsPx: null,
        originalFont: o.font,
        generatedFont: null,
        detail: `Text present in original PDF was not found in generated PDF.`,
      });
    }

    for (let gi = 0; gi < genLines.length; gi++) {
      if (matchedGen.has(gi)) continue;
      const g = genLines[gi];
      textDifferences.push({
        diffId: nextTextId(),
        pageNumber,
        type: 'EXTRA_CONTENT',
        category: 'Extra Content',
        classificationBasis: 'exact_measurement',
        originalText: null,
        generatedText: g.text,
        originalBounds: null,
        generatedBounds: g.boundsPt,
        originalBoundsPx: null,
        generatedBoundsPx: ptBoundsToPx(g.boundsPt, pageWidthPt, pageHeightPt, imageWidth, imageHeight),
        originalFont: null,
        generatedFont: g.font,
        detail: `Text present in generated PDF was not found in original PDF.`,
      });
    }

    // Image box matching
    const matchedGenImgs = new Set<number>();
    for (const oImg of origPage.images) {
      let bestIdx = -1;
      let bestDist = Infinity;
      for (let gi = 0; gi < genPage.images.length; gi++) {
        if (matchedGenImgs.has(gi)) continue;
        const gImg = genPage.images[gi];
        const dist = Math.hypot(gImg.boundsPt.x - oImg.boundsPt.x, gImg.boundsPt.y - oImg.boundsPt.y);
        if (dist < bestDist && dist <= 90) {
          bestDist = dist;
          bestIdx = gi;
        }
      }
      if (bestIdx >= 0) {
        matchedGenImgs.add(bestIdx);
        const gImg = genPage.images[bestIdx];
        const dx = round2(gImg.boundsPt.x - oImg.boundsPt.x);
        const dy = round2(gImg.boundsPt.y - oImg.boundsPt.y);
        const dw = round2(gImg.boundsPt.width - oImg.boundsPt.width);
        const dh = round2(gImg.boundsPt.height - oImg.boundsPt.height);
        if (Math.abs(dx) > 2 || Math.abs(dy) > 2 || Math.abs(dw) > 3 || Math.abs(dh) > 3) {
          const oPx = ptBoundsToPx(oImg.boundsPt, pageWidthPt, pageHeightPt, imageWidth, imageHeight);
          const gPx = ptBoundsToPx(gImg.boundsPt, pageWidthPt, pageHeightPt, imageWidth, imageHeight);
          geometryDifferences.push({
            diffId: nextGeomId(),
            pageNumber,
            elementType: 'IMAGE',
            label: oImg.id,
            originalBounds: oImg.boundsPt,
            generatedBounds: gImg.boundsPt,
            originalBoundsPx: oPx,
            generatedBoundsPx: gPx,
            delta: { x: dx, y: dy, width: dw, height: dh },
            deltaPx: {
              x: gPx.x - oPx.x,
              y: gPx.y - oPx.y,
              width: gPx.width - oPx.width,
              height: gPx.height - oPx.height,
            },
            iou: computeIou(oImg.boundsPt, gImg.boundsPt),
            relativeDisplacementPt: round2(Math.hypot(dx, dy)),
            category: 'Image Difference',
            classificationBasis: 'exact_measurement',
          });
        }
      }
    }
  }

  // Classify each detected MismatchRegion using concrete extracted evidence only
  const clippedOnPage = (pipelineContext?.clippedRows ?? []).filter((c) => c.page === pageNumber);
  const collisionsOnPage = (pipelineContext?.collisions ?? []).filter((c) => c.page === pageNumber);
  const spilloversOnPage = (pipelineContext?.pageSpillovers ?? []).filter((s) => s.sourcePage === pageNumber);
  const layoutRegionsOnPage =
    pipelineContext?.layoutModel?.pages.find((p) => p.pageNumber === pageNumber)?.regions ?? [];
  const hierarchySectionsOnPage =
    pipelineContext?.reportDefinition?.hierarchy?.sections.filter((s) => s.pageNumber === pageNumber) ?? [];

  const pageHints: RootCauseHint[] = [];
  const seenHintKeys = new Set<string>();
  const addHint = (target: RootCauseHint[], hint: RootCauseHint) => {
    const key = `${hint.observedDifference}|${hint.linkedElement ?? ''}`;
    if (!target.some((h) => `${h.observedDifference}|${h.linkedElement ?? ''}` === key)) {
      target.push(hint);
    }
    if (!seenHintKeys.has(key)) {
      seenHintKeys.add(key);
      pageHints.push(hint);
    }
  };

  const annotatedRegions = detectedRegions.map((region) => {
    const rbPt = region.boundsPt;
    const evidence: string[] = [];
    const linkedTextIds: string[] = [];
    const linkedGeomIds: string[] = [];
    const cats: Array<{ cat: MismatchCategory; basis: ClassificationBasis; priority: number }> = [];
    const regionHints: RootCauseHint[] = [];

    // Find linked layout/RDLC element for traceability
    let linkedElement: string | undefined;
    const matchedSection = hierarchySectionsOnPage.find((sec) =>
      boxesOverlap(
        rbPt,
        { x: sec.leftIn * 72, y: sec.topIn * 72, width: sec.widthIn * 72, height: sec.heightIn * 72 },
        6
      )
    );
    if (matchedSection) {
      linkedElement = `${matchedSection.name} (${matchedSection.solverStrategy ?? matchedSection.layoutType})`;
    } else {
      const matchedLayoutReg = layoutRegionsOnPage.find((lr) =>
        boxesOverlap(
          rbPt,
          { x: lr.x * 72, y: lr.y * 72, width: lr.width * 72, height: lr.height * 72 },
          6
        )
      );
      if (matchedLayoutReg) {
        linkedElement = `${matchedLayoutReg.id} [${matchedLayoutReg.semanticRole}]`;
      }
    }

    // 1. Overlapping text differences
    for (const td of textDifferences) {
      const hitOrig = td.originalBounds && boxesOverlap(rbPt, td.originalBounds, 6);
      const hitGen = td.generatedBounds && boxesOverlap(rbPt, td.generatedBounds, 6);
      if (!hitOrig && !hitGen) continue;
      linkedTextIds.push(td.diffId);
      evidence.push(`${td.type}: ${td.detail}`);
      const priorityMap: Record<MismatchCategory, number> = {
        Clipping: 100,
        'Missing Content': 95,
        'Extra Content': 90,
        'Text Difference': 85,
        'Wrapping Difference': 80,
        'Alignment Difference': 76,
        'Position Shift': 72,
        'Font Difference': 68,
        'Size Difference': 64,
        'Image Difference': 60,
        'Border Difference': 55,
        'Color Difference': 50,
        'Spacing Difference': 45,
        Unknown: 0,
      };
      cats.push({
        cat: td.category,
        basis: td.classificationBasis,
        priority: priorityMap[td.category] ?? 50,
      });
    }

    // 2. Overlapping geometry differences
    for (const gd of geometryDifferences) {
      const hitOrig = boxesOverlap(rbPt, gd.originalBounds, 6);
      const hitGen = boxesOverlap(rbPt, gd.generatedBounds, 6);
      if (!hitOrig && !hitGen) continue;
      linkedGeomIds.push(gd.diffId);
      if (gd.elementType === 'IMAGE') {
        evidence.push(`Image geometry delta (${gd.delta.x}pt, ${gd.delta.y}pt, dw=${gd.delta.width}pt, dh=${gd.delta.height}pt)`);
        cats.push({ cat: 'Image Difference', basis: 'exact_measurement', priority: 78 });
      }
    }

    // 3. Unmatched images in region
    if (origPage && genPage) {
      const origImgsInReg = origPage.images.filter((im) => boxesOverlap(rbPt, im.boundsPt, 6));
      const genImgsInReg = genPage.images.filter((im) => boxesOverlap(rbPt, im.boundsPt, 6));
      if (origImgsInReg.length > 0 && genImgsInReg.length === 0) {
        evidence.push(`Original PDF contains ${origImgsInReg.length} image object(s) absent at this region in generated PDF.`);
        cats.push({ cat: 'Image Difference', basis: 'exact_measurement', priority: 88 });
      } else if (genImgsInReg.length > 0 && origImgsInReg.length === 0) {
        evidence.push(`Generated PDF contains ${genImgsInReg.length} image object(s) absent at this region in original PDF.`);
        cats.push({ cat: 'Image Difference', basis: 'exact_measurement', priority: 82 });
      }

      // 4. Unmatched vector borders or fills in region
      const origBorders = origPage.vectors.filter((v) => v.kind === 'BORDER' && boxesOverlap(rbPt, v.boundsPt, 4));
      const genBorders = genPage.vectors.filter((v) => v.kind === 'BORDER' && boxesOverlap(rbPt, v.boundsPt, 4));
      if (Math.abs(origBorders.length - genBorders.length) > 0 && (origBorders.length > 0 || genBorders.length > 0)) {
        evidence.push(`Vector border count differs in region (original: ${origBorders.length}, generated: ${genBorders.length}).`);
        cats.push({ cat: 'Border Difference', basis: 'exact_measurement', priority: 66 });
      }

      // Check if a generated border intersects an original text line inside this region
      const textInside = origPage.lines.filter((l) => boxesOverlap(rbPt, l.boundsPt, 4));
      for (const gb of genBorders) {
        if (textInside.some((tl) => boxesOverlap(gb.boundsPt, tl.boundsPt, 0))) {
          addHint(regionHints, {
            observedDifference: 'Table border intersects text',
            suggestedArea: 'Cell boundaries, border scoping, row geometry.',
            basis: 'heuristic',
            linkedStage: 'RDLC Tablix Compiler',
            linkedElement,
          });
          break;
        }
      }

      const origFills = origPage.vectors.filter((v) => v.kind === 'FILL' && boxesOverlap(rbPt, v.boundsPt, 4));
      const genFills = genPage.vectors.filter((v) => v.kind === 'FILL' && boxesOverlap(rbPt, v.boundsPt, 4));
      if (origFills.length > 0 || genFills.length > 0) {
        const origColors = new Set(origFills.map((f) => f.colorHex).filter(Boolean));
        const genColors = new Set(genFills.map((f) => f.colorHex).filter(Boolean));
        const colorMismatch =
          origFills.length !== genFills.length ||
          [...origColors].some((c) => !genColors.has(c));
        if (colorMismatch) {
          evidence.push(`Fill/banner color or rect count differs (orig: ${[...origColors].join(',') || 'none'}, gen: ${[...genColors].join(',') || 'none'}).`);
          cats.push({ cat: 'Color Difference', basis: 'exact_measurement', priority: 54 });
        }
      }
    }

    // 5. Pipeline clipped rows & collisions
    for (const cr of clippedOnPage) {
      const previewNorm = normalizeWhitespace(cr.textPreview).toLowerCase();
      const textHit =
        previewNorm.length >= 4 &&
        linkedTextIds.some((id) => {
          const td = textDifferences.find((d) => d.diffId === id);
          return (
            (td?.originalText && td.originalText.toLowerCase().includes(previewNorm.slice(0, 18))) ||
            (td?.generatedText && td.generatedText.toLowerCase().includes(previewNorm.slice(0, 18)))
          );
        });
      if (textHit || clippedOnPage.length === 1) {
        evidence.push(
          `RDLC preview detected clipped row in ${cr.tablixName} row ${cr.rowIndex} (declared ${cr.declaredHeightPt}pt < required ${cr.requiredHeightPt}pt).`
        );
        cats.push({ cat: 'Clipping', basis: 'exact_measurement', priority: 99 });
        addHint(regionHints, {
          observedDifference: 'Text clipped',
          suggestedArea: 'Wrapping estimates, row height, CanGrow/CanShrink, padding.',
          basis: 'exact_measurement',
          linkedStage: 'RDLC Preview Renderer',
          linkedElement: `${cr.tablixName} (row ${cr.rowIndex})`,
        });
      }
    }

    if (collisionsOnPage.length > 0 && linkedElement) {
      for (const col of collisionsOnPage) {
        if (linkedElement.includes(col.container) || col.container.includes(linkedElement)) {
          evidence.push(`Element collision in ${col.container}: ${col.itemA} overlaps ${col.itemB} by ${col.overlapCm}cm.`);
        }
      }
    }

    // Deduplicate and choose primary category
    cats.sort((a, b) => b.priority - a.priority);
    const uniqueCats: MismatchCategory[] = [];
    for (const c of cats) {
      if (!uniqueCats.includes(c.cat)) uniqueCats.push(c.cat);
    }

    const primaryCategory: MismatchCategory = uniqueCats[0] ?? 'Unknown';
    const secondaryCategories = uniqueCats.slice(1, 4);
    const classificationBasis: ClassificationBasis =
      cats.length > 0 ? cats[0].basis : 'insufficient_evidence';

    // Generate evidence-backed investigation hints
    if (primaryCategory === 'Missing Content') {
      if (rbPt.y < pageHeightPt * 0.13) {
        addHint(regionHints, {
          observedDifference: 'Header content missing',
          suggestedArea: 'PDF image/text extraction, IR propagation, RDLC PageHeader emission.',
          basis: 'heuristic',
          linkedStage: 'PDF Extraction / PageHeader',
          linkedElement,
        });
      } else {
        addHint(regionHints, {
          observedDifference: 'Text missing',
          suggestedArea: 'Extraction, fragment filtering, row generation, RDLC emission.',
          basis: 'heuristic',
          linkedStage: 'PDF Analysis -> Tablix Row Builder',
          linkedElement,
        });
      }
    } else if (primaryCategory === 'Position Shift') {
      addHint(regionHints, {
        observedDifference: 'Content shifted vertically or horizontally',
        suggestedArea: 'Coordinate transformation, body origin, header/footer height calculations, or column widths.',
        basis: 'heuristic',
        linkedStage: 'Layout Coordinate Normalization',
        linkedElement,
      });
    } else if (primaryCategory === 'Alignment Difference') {
      addHint(regionHints, {
        observedDifference: 'Heading or cell alignment differs',
        suggestedArea: 'Text alignment inference, fragment grouping, column geometry.',
        basis: 'heuristic',
        linkedStage: 'Tablix Alignment Solver',
        linkedElement,
      });
    } else if (primaryCategory === 'Wrapping Difference') {
      addHint(regionHints, {
        observedDifference: 'Text wrapping differs across lines',
        suggestedArea: 'Column width estimation, charWidthFactor, or paragraph merge threshold.',
        basis: 'heuristic',
        linkedStage: 'Tablix Column & Paragraph Solver',
        linkedElement,
      });
    } else if (primaryCategory === 'Border Difference') {
      addHint(regionHints, {
        observedDifference: 'Table border or divider mismatch',
        suggestedArea: 'Cell boundaries, border scoping, vector HLine/VLine tolerance.',
        basis: 'heuristic',
        linkedStage: 'RDLC Border Emitter',
        linkedElement,
      });
    }

    return {
      ...region,
      category: primaryCategory,
      secondaryCategories,
      classificationBasis,
      evidenceSummary: evidence,
      linkedTextDiffIds: [...new Set(linkedTextIds)],
      linkedGeometryDiffIds: [...new Set(linkedGeomIds)],
      investigationHints: regionHints,
    };
  });

  if (spilloversOnPage.length > 0) {
    for (const sp of spilloversOnPage) {
      addHint([], {
        observedDifference: 'Incorrect page count / vertical spillover',
        suggestedArea: 'Page-break logic, report body dimensions, pagination.',
        basis: 'exact_measurement',
        linkedStage: '1:1 Page Parity Calibration',
        linkedElement: sp.offendingTablixes.join(', ') || `Page ${pageNumber}`,
      });
    }
  }

  return {
    textDifferences,
    geometryDifferences,
    annotatedRegions,
    pageHints,
  };
}

export function summarizeDiagnostics(
  regions: MismatchRegion[],
  textDiffs: TextDifferenceRecord[],
  clippedWarningsCount: number
): ComparisonDiagnosticsSummary {
  const countRegionCat = (cat: MismatchCategory) =>
    regions.filter((r) => r.category === cat).length;

  return {
    totalRegions: regions.length,
    highSeverityCount: regions.filter((r) => r.severity === 'high').length,
    mediumSeverityCount: regions.filter((r) => r.severity === 'medium').length,
    lowSeverityCount: regions.filter((r) => r.severity === 'low').length,
    missingContentCount: Math.max(
      countRegionCat('Missing Content'),
      textDiffs.filter((t) => t.type === 'MISSING_CONTENT').length
    ),
    extraContentCount: Math.max(
      countRegionCat('Extra Content'),
      textDiffs.filter((t) => t.type === 'EXTRA_CONTENT').length
    ),
    positionShiftCount: Math.max(
      countRegionCat('Position Shift'),
      textDiffs.filter((t) => t.type === 'POSITION_SHIFT').length
    ),
    textDifferenceCount: Math.max(
      countRegionCat('Text Difference'),
      textDiffs.filter((t) => t.type === 'TEXT_DIFFERENCE').length
    ),
    fontDifferenceCount: Math.max(
      countRegionCat('Font Difference'),
      textDiffs.filter((t) => t.type === 'FONT_DIFFERENCE').length
    ),
    wrappingDifferenceCount: Math.max(
      countRegionCat('Wrapping Difference'),
      textDiffs.filter((t) => t.type === 'WRAPPING_DIFFERENCE').length
    ),
    alignmentDifferenceCount: Math.max(
      countRegionCat('Alignment Difference'),
      textDiffs.filter((t) => t.type === 'ALIGNMENT_DIFFERENCE').length
    ),
    sizeDifferenceCount: Math.max(
      countRegionCat('Size Difference'),
      textDiffs.filter((t) => t.type === 'SIZE_DIFFERENCE').length
    ),
    borderDifferenceCount: countRegionCat('Border Difference'),
    imageDifferenceCount: countRegionCat('Image Difference'),
    colorDifferenceCount: countRegionCat('Color Difference'),
    spacingDifferenceCount: countRegionCat('Spacing Difference'),
    clippingWarningsCount: Math.max(countRegionCat('Clipping'), clippedWarningsCount),
    unknownCount: countRegionCat('Unknown'),
  };
}
