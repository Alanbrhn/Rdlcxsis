import { PNG } from 'pngjs';
import {
  BoundsRect,
  LayoutPage,
  LayoutRegion,
  SectionAssignmentRecord,
  SectionOverlayPageArtifact,
  SectionValidationReport,
} from '../core/types.ts';

const FONT_5X7: Record<string, string[]> = {
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  B: ['11110', '10001', '10001', '11110', '10001', '10001', '11110'],
  C: ['01110', '10001', '10000', '10000', '10000', '10001', '01110'],
  D: ['11110', '10001', '10001', '10001', '10001', '10001', '11110'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  F: ['11111', '10000', '10000', '11110', '10000', '10000', '10000'],
  G: ['01110', '10001', '10000', '10111', '10001', '10001', '01110'],
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
  I: ['01110', '00100', '00100', '00100', '00100', '00100', '01110'],
  J: ['00111', '00010', '00010', '00010', '10010', '10010', '01100'],
  K: ['10001', '10010', '10100', '11000', '10100', '10010', '10001'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  M: ['10001', '11011', '10101', '10101', '10001', '10001', '10001'],
  N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  P: ['11110', '10001', '10001', '11110', '10000', '10000', '10000'],
  Q: ['01110', '10001', '10001', '10001', '10101', '10010', '01101'],
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  S: ['01111', '10000', '10000', '01110', '00001', '00001', '11110'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  U: ['10001', '10001', '10001', '10001', '10001', '10001', '01110'],
  V: ['10001', '10001', '10001', '10001', '10001', '01010', '00100'],
  W: ['10001', '10001', '10001', '10101', '10101', '11011', '10001'],
  X: ['10001', '10001', '01010', '00100', '01010', '10001', '10001'],
  Y: ['10001', '10001', '01010', '00100', '00100', '00100', '00100'],
  Z: ['11111', '00001', '00010', '00100', '01000', '10000', '11111'],
  '0': ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
  '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  '2': ['01110', '10001', '00001', '00110', '01000', '10000', '11111'],
  '3': ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  '4': ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  '5': ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  '6': ['00110', '01000', '10000', '11110', '10001', '10001', '01110'],
  '7': ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  '8': ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  '9': ['01110', '10001', '10001', '01111', '00001', '00010', '01100'],
  ' ': ['00000', '00000', '00000', '00000', '00000', '00000', '00000'],
  '-': ['00000', '00000', '00000', '11111', '00000', '00000', '00000'],
  '_': ['00000', '00000', '00000', '00000', '00000', '00000', '11111'],
  '.': ['00000', '00000', '00000', '00000', '00000', '01100', '01100'],
  ',': ['00000', '00000', '00000', '00000', '00110', '00100', '01000'],
  ':': ['00000', '01100', '01100', '00000', '01100', '01100', '00000'],
  '|': ['00100', '00100', '00100', '00100', '00100', '00100', '00100'],
  '/': ['00001', '00010', '00010', '00100', '01000', '01000', '10000'],
  '(': ['00010', '00100', '01000', '01000', '01000', '00100', '00010'],
  ')': ['01000', '00100', '00010', '00010', '00010', '00100', '01000'],
  '&': ['01100', '10010', '10100', '01000', '10101', '10010', '01101'],
  '+': ['00000', '00100', '00100', '11111', '00100', '00100', '00000'],
};

const ROLE_COLORS: Record<
  'section_a' | 'section_b' | 'section_c' | 'parent_group' | 'shared_chrome',
  { rgb: [number, number, number]; hex: string }
> = {
  section_a: { rgb: [220, 38, 38], hex: '#DC2626' },     // Red
  section_b: { rgb: [37, 99, 235], hex: '#2563EB' },     // Blue
  section_c: { rgb: [22, 163, 74], hex: '#16A34A' },     // Green
  parent_group: { rgb: [147, 51, 234], hex: '#9333EA' }, // Purple
  shared_chrome: { rgb: [107, 114, 128], hex: '#6B7280' }, // Gray
};

function setPixel(png: PNG, x: number, y: number, r: number, g: number, b: number, alpha = 255): void {
  if (x < 0 || y < 0 || x >= png.width || y >= png.height) return;
  const idx = (y * png.width + x) * 4;
  if (alpha >= 255) {
    png.data[idx] = r;
    png.data[idx + 1] = g;
    png.data[idx + 2] = b;
    png.data[idx + 3] = 255;
  } else {
    const a = alpha / 255;
    png.data[idx] = Math.round(png.data[idx] * (1 - a) + r * a);
    png.data[idx + 1] = Math.round(png.data[idx + 1] * (1 - a) + g * a);
    png.data[idx + 2] = Math.round(png.data[idx + 2] * (1 - a) + b * a);
    png.data[idx + 3] = 255;
  }
}

function drawText(png: PNG, raw: string, startX: number, startY: number, r: number, g: number, b: number): void {
  let cursorX = startX;
  const text = raw.toUpperCase();
  for (const ch of text) {
    const glyph = FONT_5X7[ch] ?? FONT_5X7[' '];
    for (let row = 0; row < glyph.length; row++) {
      const line = glyph[row];
      for (let col = 0; col < line.length; col++) {
        if (line[col] === '1') {
          setPixel(png, cursorX + col, startY + row, r, g, b);
        }
      }
    }
    cursorX += 6;
  }
}

function drawBoxWithLabel(
  png: PNG,
  bounds: BoundsRect,
  rgb: [number, number, number],
  label: string,
  borderWidth = 3,
  fillAlpha = 22
): void {
  const x0 = Math.max(0, Math.min(png.width - 1, Math.round(bounds.x)));
  const y0 = Math.max(0, Math.min(png.height - 1, Math.round(bounds.y)));
  const x1 = Math.max(x0 + 1, Math.min(png.width - 1, Math.round(bounds.x + bounds.width)));
  const y1 = Math.max(y0 + 1, Math.min(png.height - 1, Math.round(bounds.y + bounds.height)));
  const [r, g, b] = rgb;

  for (let py = y0; py <= y1; py++) {
    for (let px = x0; px <= x1; px++) {
      setPixel(png, px, py, r, g, b, fillAlpha);
    }
  }

  for (let t = 0; t < borderWidth; t++) {
    for (let px = x0; px <= x1; px++) {
      setPixel(png, px, y0 + t, r, g, b);
      setPixel(png, px, y1 - t, r, g, b);
    }
    for (let py = y0; py <= y1; py++) {
      setPixel(png, x0 + t, py, r, g, b);
      setPixel(png, x1 - t, py, r, g, b);
    }
  }

  // Clamp label text so badge fits inside image width
  const maxChars = Math.max(10, Math.floor((png.width - x0 - 12) / 6));
  const clippedLabel = label.length > maxChars ? `${label.slice(0, maxChars - 3)}...` : label;
  const badgeW = Math.min(png.width - 4, clippedLabel.length * 6 + 8);
  const badgeH = 13;
  const badgeX = Math.max(2, Math.min(x0, png.width - badgeW - 2));
  const badgeY = y0 >= badgeH + 2 ? y0 - badgeH : Math.min(y0 + 2, png.height - badgeH - 2);

  for (let py = badgeY; py < badgeY + badgeH; py++) {
    for (let px = badgeX; px < badgeX + badgeW; px++) {
      setPixel(png, px, py, r, g, b, 235);
    }
  }
  drawText(png, clippedLabel, badgeX + 4, badgeY + 3, 255, 255, 255);
}

function chooseColorRole(
  sec: SectionAssignmentRecord,
  indexOnPage: number
): 'section_a' | 'section_b' | 'section_c' | 'parent_group' {
  if (sec.sectionType === 'parent_group') return 'parent_group';
  if (sec.sectionType === 'left_column' || sec.track === 'left') return 'section_a';
  if (sec.sectionType === 'right_column' || sec.track === 'right') return 'section_b';
  const cycle: Array<'section_a' | 'section_b' | 'section_c'> = ['section_a', 'section_b', 'section_c'];
  return cycle[indexOnPage % cycle.length];
}

function bboxToPx(
  xIn: number,
  yIn: number,
  wIn: number,
  hIn: number,
  pageWIn: number,
  pageHIn: number,
  imgW: number,
  imgH: number
): BoundsRect {
  return {
    x: Math.round((xIn / pageWIn) * imgW),
    y: Math.round((yIn / pageHIn) * imgH),
    width: Math.max(4, Math.round((wIn / pageWIn) * imgW)),
    height: Math.max(4, Math.round((hIn / pageHIn) * imgH)),
  };
}

export function renderSectionOverlaysForPages(
  pages: LayoutPage[],
  pagePngBuffers: Buffer[],
  sections: SectionAssignmentRecord[],
  sharedHeaderRegionIds: string[],
  sharedFooterRegionIds: string[],
  validation: SectionValidationReport
): SectionOverlayPageArtifact[] {
  const headerSet = new Set(sharedHeaderRegionIds);
  const footerSet = new Set(sharedFooterRegionIds);
  const artifacts: SectionOverlayPageArtifact[] = [];

  for (let i = 0; i < pages.length; i++) {
    const page = pages[i];
    const pngBuf = pagePngBuffers[i];
    if (!pngBuf) continue;

    const basePng = PNG.sync.read(pngBuf);
    const out = new PNG({ width: basePng.width, height: basePng.height });
    basePng.data.copy(out.data);

    const drawnSections: SectionOverlayPageArtifact['drawnSections'] = [];

    // 1. Draw Shared Header & Shared Footer in Gray (#6B7280)
    const drawChromeGroup = (chromeRegions: LayoutRegion[], chromeId: string, label: string) => {
      if (chromeRegions.length === 0) return;
      const minX = Math.min(...chromeRegions.map((r) => r.x));
      const minY = Math.min(...chromeRegions.map((r) => r.y));
      const maxX = Math.max(...chromeRegions.map((r) => r.x + r.width));
      const maxY = Math.max(...chromeRegions.map((r) => r.y + r.height));
      const boundsPx = bboxToPx(
        minX,
        minY,
        maxX - minX,
        maxY - minY,
        page.width,
        page.height,
        out.width,
        out.height
      );
      const col = ROLE_COLORS.shared_chrome;
      drawBoxWithLabel(out, boundsPx, col.rgb, label, 2, 16);
      drawnSections.push({
        sectionId: chromeId,
        label,
        colorHex: col.hex,
        role: 'shared_chrome',
        boundsPx,
      });
    };

    const pageHeaderRegions = page.regions.filter((r) => headerSet.has(r.id));
    const pageFooterRegions = page.regions.filter((r) => footerSet.has(r.id));
    drawChromeGroup(pageHeaderRegions, 'SHARED_HEADER', `SHARED_HEADER | P${page.pageNumber}`);
    drawChromeGroup(pageFooterRegions, 'SHARED_FOOTER', `SHARED_FOOTER | P${page.pageNumber}`);

    // 2. Draw all body section fragments present on this page
    const pageFrags: Array<{ sec: SectionAssignmentRecord; frag: SectionAssignmentRecord['pageFragments'][number] }> = [];
    for (const sec of sections) {
      for (const frag of sec.pageFragments) {
        if (frag.pageNumber === page.pageNumber) {
          pageFrags.push({ sec, frag });
        }
      }
    }

    let bodyColorIdx = 0;
    for (const { sec, frag } of pageFrags) {
      const role = chooseColorRole(sec, bodyColorIdx);
      if (role !== 'parent_group') bodyColorIdx++;
      const col = ROLE_COLORS[role];

      const boundsPx = bboxToPx(
        frag.boundingBox.x,
        frag.boundingBox.y,
        frag.boundingBox.width,
        frag.boundingBox.height,
        page.width,
        page.height,
        out.width,
        out.height
      );

      const titleShort = sec.sectionTitle.replace(/\s+/g, ' ').trim().slice(0, 28);
      const contTag = frag.isContinuation
        ? ` | CONT. FROM ${frag.continuationOfSectionId ?? sec.sectionId}`
        : '';
      const label = `${sec.sectionId} | ${titleShort} | P${page.pageNumber}${contTag}`;
      drawBoxWithLabel(out, boundsPx, col.rgb, label, 3, 22);
      drawnSections.push({
        sectionId: sec.sectionId,
        label,
        colorHex: col.hex,
        role,
        boundsPx,
      });
    }

    // 3. Draw unassigned missing-content warning outlines in bright orange if any exist
    if (validation.missingContentRegionIds.length > 0) {
      const missingSet = new Set(validation.missingContentRegionIds);
      for (const r of page.regions) {
        if (!missingSet.has(r.id)) continue;
        const bPx = bboxToPx(r.x, r.y, r.width, r.height, page.width, page.height, out.width, out.height);
        drawBoxWithLabel(out, bPx, [234, 88, 12], `MISSING: ${r.id}`, 2, 30);
      }
    }

    // 4. Compact status strip at top-right of PNG
    const statusText = validation.valid
      ? `SECTIONS:${pageFrags.length} | VALID`
      : `SECTIONS:${pageFrags.length} | ISSUES:${validation.issues.length}`;
    const stripW = statusText.length * 6 + 10;
    const stripX = Math.max(2, out.width - stripW - 6);
    const stripBg: [number, number, number] = validation.valid ? [15, 23, 42] : [185, 28, 28];
    for (let py = 4; py < 18; py++) {
      for (let px = stripX; px < stripX + stripW; px++) {
        setPixel(out, px, py, stripBg[0], stripBg[1], stripBg[2], 235);
      }
    }
    drawText(out, statusText, stripX + 5, 7, 255, 255, 255);

    const outBuf = PNG.sync.write(out);
    const pageFile = `page-${String(page.pageNumber).padStart(3, '0')}-overlay.png`;
    artifacts.push({
      pageNumber: page.pageNumber,
      relativePath: `preview/${pageFile}`,
      widthPx: out.width,
      heightPx: out.height,
      pngBase64: outBuf.toString('base64'),
      drawnSections,
    });
  }

  return artifacts;
}
