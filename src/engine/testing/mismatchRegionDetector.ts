import { PNG } from 'pngjs';
import { BoundsRect, MismatchRegion, MismatchSeverity } from '../core/types.ts';

export interface RegionDetectionOptions {
  cellSizePx?: number;
  horizontalBridgeCells?: number;
  verticalBridgeCells?: number;
  minRegionPixels?: number;
  mergeMaxGapX?: number;
  mergeMaxGapY?: number;
}

export interface DetectedRegionsOutput {
  regions: MismatchRegion[];
  filteredNoisePixels: number;
  totalMaskPixels: number;
}

interface ComponentBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  pixelCount: number;
}

const FONT_5X7: Record<string, string[]> = {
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
  P: ['11110', '10001', '10001', '11110', '10000', '10000', '10000'],
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  '-': ['00000', '00000', '00000', '11111', '00000', '00000', '00000'],
};

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function boxesCanMerge(
  a: ComponentBox,
  b: ComponentBox,
  maxGapX: number,
  maxGapY: number,
  pageWidth: number,
  pageHeight: number
): boolean {
  const aw = a.maxX - a.minX + 1;
  const ah = a.maxY - a.minY + 1;
  const bw = b.maxX - b.minX + 1;
  const bh = b.maxY - b.minY + 1;

  // Never merge boxes that are already huge page-spanning blocks
  if (aw > pageWidth * 0.65 || bw > pageWidth * 0.65) {
    if (ah > pageHeight * 0.25 || bh > pageHeight * 0.25) return false;
  }

  const gapX = Math.max(0, Math.max(a.minX, b.minX) - Math.min(a.maxX, b.maxX) - 1);
  const gapY = Math.max(0, Math.max(a.minY, b.minY) - Math.min(a.maxY, b.maxY) - 1);

  const yOverlap = Math.max(0, Math.min(a.maxY, b.maxY) - Math.max(a.minY, b.minY) + 1);
  const minH = Math.max(1, Math.min(ah, bh));
  const xOverlap = Math.max(0, Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX) + 1);
  const minW = Math.max(1, Math.min(aw, bw));

  const mergedMinX = Math.min(a.minX, b.minX);
  const mergedMinY = Math.min(a.minY, b.minY);
  const mergedMaxX = Math.max(a.maxX, b.maxX);
  const mergedMaxY = Math.max(a.maxY, b.maxY);
  const mergedArea = (mergedMaxX - mergedMinX + 1) * (mergedMaxY - mergedMinY + 1);
  const sumArea = aw * ah + bw * bh;

  // Overlapping or tightly adjacent boxes
  if (gapX <= 6 && gapY <= 6) {
    return mergedArea <= Math.max(sumArea * 2.1, sumArea + 2400);
  }

  // Same horizontal line / row fragments (e.g., words in one shifted line)
  if (yOverlap / minH >= 0.45 && gapX <= maxGapX) {
    return mergedArea <= sumArea * 1.95;
  }

  // Tightly stacked vertical fragments within same narrow column
  if (xOverlap / minW >= 0.6 && gapY <= maxGapY) {
    return mergedArea <= sumArea * 1.75;
  }

  return false;
}

function classifySeverity(
  mismatchedPixels: number,
  percentOfPageMismatches: number,
  mismatchDensity: number
): MismatchSeverity {
  if (
    mismatchedPixels >= 5000 ||
    percentOfPageMismatches >= 20 ||
    (mismatchedPixels >= 1500 && mismatchDensity >= 0.25)
  ) {
    return 'high';
  }
  if (mismatchedPixels >= 800 || percentOfPageMismatches >= 5) {
    return 'medium';
  }
  return 'low';
}

export function detectMismatchRegions(
  diffPng: PNG,
  pageNumber: number,
  pageWidthPt: number,
  pageHeightPt: number,
  _dpi: number,
  expectedMismatchPixels?: number,
  options: RegionDetectionOptions = {}
): DetectedRegionsOutput {
  const width = diffPng.width;
  const height = diffPng.height;
  const totalPixels = width * height;
  if (totalPixels === 0) {
    return { regions: [], filteredNoisePixels: 0, totalMaskPixels: 0 };
  }

  const cellSize = Math.max(2, options.cellSizePx ?? 4);
  const hBridge = options.horizontalBridgeCells ?? 2;
  const vBridge = options.verticalBridgeCells ?? 1;
  const minRegionPixels = options.minRegionPixels ?? 12;
  const mergeMaxGapX = options.mergeMaxGapX ?? 16;
  const mergeMaxGapY = options.mergeMaxGapY ?? 8;

  // Build exact binary mismatch mask matching pixelmatch diffColor [255, 0, 0]
  const mask = new Uint8Array(totalPixels);
  let totalMaskPixels = 0;
  const data = diffPng.data;
  for (let i = 0, p = 0; i < data.length; i += 4, p++) {
    if (data[i] === 255 && data[i + 1] === 0 && data[i + 2] === 0) {
      mask[p] = 1;
      totalMaskPixels++;
    }
  }

  const denominatorPixels =
    expectedMismatchPixels && expectedMismatchPixels > 0
      ? expectedMismatchPixels
      : totalMaskPixels;

  if (totalMaskPixels === 0) {
    return { regions: [], filteredNoisePixels: 0, totalMaskPixels: 0 };
  }

  const gridW = Math.ceil(width / cellSize);
  const gridH = Math.ceil(height / cellSize);
  const gridCount = gridW * gridH;

  const active = new Uint8Array(gridCount);
  const cellCounts = new Uint32Array(gridCount);
  const cellMinX = new Int32Array(gridCount).fill(width);
  const cellMinY = new Int32Array(gridCount).fill(height);
  const cellMaxX = new Int32Array(gridCount).fill(-1);
  const cellMaxY = new Int32Array(gridCount).fill(-1);

  for (let y = 0; y < height; y++) {
    const gy = Math.floor(y / cellSize);
    const rowOff = y * width;
    const gridRowOff = gy * gridW;
    for (let x = 0; x < width; x++) {
      if (mask[rowOff + x] === 0) continue;
      const gx = Math.floor(x / cellSize);
      const gi = gridRowOff + gx;
      active[gi] = 1;
      cellCounts[gi]++;
      if (x < cellMinX[gi]) cellMinX[gi] = x;
      if (x > cellMaxX[gi]) cellMaxX[gi] = x;
      if (y < cellMinY[gi]) cellMinY[gi] = y;
      if (y > cellMaxY[gi]) cellMaxY[gi] = y;
    }
  }

  // Anisotropic morphological closing / bridging on the coarse grid for clustering only
  const bridged = new Uint8Array(gridCount);
  for (let gy = 0; gy < gridH; gy++) {
    for (let gx = 0; gx < gridW; gx++) {
      const gi = gy * gridW + gx;
      if (active[gi] === 0) continue;
      const y0 = Math.max(0, gy - vBridge);
      const y1 = Math.min(gridH - 1, gy + vBridge);
      const x0 = Math.max(0, gx - hBridge);
      const x1 = Math.min(gridW - 1, gx + hBridge);
      for (let ny = y0; ny <= y1; ny++) {
        const nRow = ny * gridW;
        for (let nx = x0; nx <= x1; nx++) {
          bridged[nRow + nx] = 1;
        }
      }
    }
  }

  // Connected-component labeling (8-connected) over bridged grid, accumulating only real active cells
  const visited = new Uint8Array(gridCount);
  const queue = new Int32Array(gridCount);
  const rawComponents: ComponentBox[] = [];
  let filteredNoisePixels = 0;

  for (let start = 0; start < gridCount; start++) {
    if (bridged[start] === 0 || visited[start] === 1) continue;

    let head = 0;
    let tail = 0;
    queue[tail++] = start;
    visited[start] = 1;

    let minX = width;
    let minY = height;
    let maxX = -1;
    let maxY = -1;
    let pixelCount = 0;

    while (head < tail) {
      const curr = queue[head++];
      if (active[curr] === 1) {
        pixelCount += cellCounts[curr];
        if (cellMinX[curr] < minX) minX = cellMinX[curr];
        if (cellMinY[curr] < minY) minY = cellMinY[curr];
        if (cellMaxX[curr] > maxX) maxX = cellMaxX[curr];
        if (cellMaxY[curr] > maxY) maxY = cellMaxY[curr];
      }

      const cx = curr % gridW;
      const cy = Math.floor(curr / gridW);
      const y0 = Math.max(0, cy - 1);
      const y1 = Math.min(gridH - 1, cy + 1);
      const x0 = Math.max(0, cx - 1);
      const x1 = Math.min(gridW - 1, cx + 1);

      for (let ny = y0; ny <= y1; ny++) {
        const nRow = ny * gridW;
        for (let nx = x0; nx <= x1; nx++) {
          const ni = nRow + nx;
          if (bridged[ni] === 1 && visited[ni] === 0) {
            visited[ni] = 1;
            queue[tail++] = ni;
          }
        }
      }
    }

    if (pixelCount === 0 || maxX < minX || maxY < minY) continue;
    const bw = maxX - minX + 1;
    const bh = maxY - minY + 1;
    if (pixelCount < minRegionPixels && bw < 6 && bh < 6) {
      filteredNoisePixels += pixelCount;
      continue;
    }

    rawComponents.push({ minX, minY, maxX, maxY, pixelCount });
  }

  // Controlled iterative spatial merging
  let merged = rawComponents.slice();
  let changed = true;
  let guard = 0;
  while (changed && guard < 12) {
    changed = false;
    guard++;
    merged.sort((a, b) => a.minY - b.minY || a.minX - b.minX);
    const next: ComponentBox[] = [];
    const consumed = new Uint8Array(merged.length);

    for (let i = 0; i < merged.length; i++) {
      if (consumed[i]) continue;
      let acc = { ...merged[i] };
      consumed[i] = 1;

      for (let j = i + 1; j < merged.length; j++) {
        if (consumed[j]) continue;
        const cand = merged[j];
        if (cand.minY > acc.maxY + Math.max(mergeMaxGapY, 24)) break;
        if (boxesCanMerge(acc, cand, mergeMaxGapX, mergeMaxGapY, width, height)) {
          acc = {
            minX: Math.min(acc.minX, cand.minX),
            minY: Math.min(acc.minY, cand.minY),
            maxX: Math.max(acc.maxX, cand.maxX),
            maxY: Math.max(acc.maxY, cand.maxY),
            pixelCount: acc.pixelCount + cand.pixelCount,
          };
          consumed[j] = 1;
          changed = true;
        }
      }
      next.push(acc);
    }
    merged = next;
  }

  // Re-filter tiny isolated leftovers after merge and recount exact mask pixels inside each final bbox
  const scaleXPt = pageWidthPt / width;
  const scaleYPt = pageHeightPt / height;

  const finalBoxes: Array<{ box: ComponentBox; exactPixels: number }> = [];
  for (const box of merged) {
    let exactPixels = 0;
    for (let y = box.minY; y <= box.maxY; y++) {
      const rowOff = y * width;
      for (let x = box.minX; x <= box.maxX; x++) {
        if (mask[rowOff + x] === 1) exactPixels++;
      }
    }
    const bw = box.maxX - box.minX + 1;
    const bh = box.maxY - box.minY + 1;
    if (exactPixels < minRegionPixels && (bw < 6 || bh < 6)) {
      filteredNoisePixels += exactPixels;
      continue;
    }
    finalBoxes.push({ box, exactPixels });
  }

  finalBoxes.sort((a, b) => a.box.minY - b.box.minY || a.box.minX - b.box.minX);

  const regions: MismatchRegion[] = finalBoxes.map(({ box, exactPixels }, idx) => {
    const rw = box.maxX - box.minX + 1;
    const rh = box.maxY - box.minY + 1;
    const regionArea = rw * rh;
    const mismatchDensity = regionArea > 0 ? round3(Math.min(1, exactPixels / regionArea)) : 0;
    const percentOfPageMismatches =
      denominatorPixels > 0 ? round2(Math.min(100, (exactPixels / denominatorPixels) * 100)) : 0;
    const severity = classifySeverity(exactPixels, percentOfPageMismatches, mismatchDensity);

    const bounds: BoundsRect = {
      x: box.minX,
      y: box.minY,
      width: rw,
      height: rh,
    };

    const boundsPt: BoundsRect = {
      x: round2(box.minX * scaleXPt),
      y: round2(box.minY * scaleYPt),
      width: round2(rw * scaleXPt),
      height: round2(rh * scaleYPt),
    };

    const boundsNormalized: BoundsRect = {
      x: round4(box.minX / width),
      y: round4(box.minY / height),
      width: round4(rw / width),
      height: round4(rh / height),
    };

    return {
      regionId: `P${pageNumber}-R${String(idx + 1).padStart(3, '0')}`,
      pageNumber,
      bounds,
      boundsPt,
      boundsNormalized,
      mismatchedPixels: exactPixels,
      regionArea,
      mismatchDensity,
      percentOfPageMismatches,
      severity,
      category: 'Unknown',
      secondaryCategories: [],
      classificationBasis: 'insufficient_evidence',
      evidenceSummary: [],
      linkedTextDiffIds: [],
      linkedGeometryDiffIds: [],
      investigationHints: [],
    };
  });

  return {
    regions,
    filteredNoisePixels,
    totalMaskPixels,
  };
}

export function buildOverlayPng(imgA: PNG, imgB: PNG, diffPng: PNG): Buffer {
  const width = Math.min(imgA.width, imgB.width, diffPng.width);
  const height = Math.min(imgA.height, imgB.height, diffPng.height);
  const out = new PNG({ width, height });

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idxA = (y * imgA.width + x) * 4;
      const idxB = (y * imgB.width + x) * 4;
      const idxD = (y * diffPng.width + x) * 4;
      const idxO = (y * width + x) * 4;

      const rA = imgA.data[idxA];
      const gA = imgA.data[idxA + 1];
      const bA = imgA.data[idxA + 2];

      const rB = imgB.data[idxB];
      const gB = imgB.data[idxB + 1];
      const bB = imgB.data[idxB + 2];

      const isDiff =
        diffPng.data[idxD] === 255 &&
        diffPng.data[idxD + 1] === 0 &&
        diffPng.data[idxD + 2] === 0;

      const lumA = 0.299 * rA + 0.587 * gA + 0.114 * bA;
      const lumB = 0.299 * rB + 0.587 * gB + 0.114 * bB;

      if (!isDiff) {
        // Aligned content rendered softly in muted grayscale for clear spatial reference
        const avgLum = Math.round(((lumA + lumB) * 0.5) * 0.7 + 255 * 0.3);
        out.data[idxO] = avgLum;
        out.data[idxO + 1] = avgLum;
        out.data[idxO + 2] = avgLum;
        out.data[idxO + 3] = 255;
      } else if (lumA < lumB - 14) {
        // Darker in Original -> Original-only or displaced-from position (Cyan/Blue)
        const strength = Math.min(1, Math.max(0.4, (255 - lumA) / 210));
        out.data[idxO] = Math.round(255 * (1 - strength) + 2 * strength);
        out.data[idxO + 1] = Math.round(255 * (1 - strength) + 132 * strength);
        out.data[idxO + 2] = Math.round(255 * (1 - strength) + 199 * strength);
        out.data[idxO + 3] = 255;
      } else if (lumB < lumA - 14) {
        // Darker in Generated -> Generated-only or displaced-to position (Red/Crimson)
        const strength = Math.min(1, Math.max(0.4, (255 - lumB) / 210));
        out.data[idxO] = Math.round(255 * (1 - strength) + 220 * strength);
        out.data[idxO + 1] = Math.round(255 * (1 - strength) + 38 * strength);
        out.data[idxO + 2] = Math.round(255 * (1 - strength) + 38 * strength);
        out.data[idxO + 3] = 255;
      } else {
        // Chromatic / hue mismatch (Amber)
        out.data[idxO] = 217;
        out.data[idxO + 1] = 119;
        out.data[idxO + 2] = 6;
        out.data[idxO + 3] = 255;
      }
    }
  }

  return PNG.sync.write(out);
}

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

function drawBitmapText(png: PNG, text: string, startX: number, startY: number, r: number, g: number, b: number): void {
  let cursorX = startX;
  for (const ch of text.toUpperCase()) {
    const glyph = FONT_5X7[ch];
    if (glyph) {
      for (let row = 0; row < glyph.length; row++) {
        const line = glyph[row];
        for (let col = 0; col < line.length; col++) {
          if (line[col] === '1') {
            setPixel(png, cursorX + col, startY + row, r, g, b);
          }
        }
      }
    }
    cursorX += 6;
  }
}

export function renderRegionsAnnotatedPng(basePng: PNG, regions: MismatchRegion[]): Buffer {
  const out = new PNG({ width: basePng.width, height: basePng.height });
  basePng.data.copy(out.data);

  const colorForSeverity = (sev: MismatchSeverity): [number, number, number] => {
    if (sev === 'high') return [220, 38, 38];
    if (sev === 'medium') return [217, 119, 6];
    return [37, 99, 235];
  };

  for (const region of regions) {
    const [r, g, b] = colorForSeverity(region.severity);
    const { x, y, width, height } = region.bounds;
    const x0 = Math.max(0, x);
    const y0 = Math.max(0, y);
    const x1 = Math.min(out.width - 1, x + width - 1);
    const y1 = Math.min(out.height - 1, y + height - 1);

    // Subtle translucent fill inside bbox
    for (let py = y0; py <= y1; py++) {
      for (let px = x0; px <= x1; px++) {
        setPixel(out, px, py, r, g, b, 24);
      }
    }

    // 2px crisp border
    for (let t = 0; t < 2; t++) {
      for (let px = x0; px <= x1; px++) {
        setPixel(out, px, y0 + t, r, g, b);
        setPixel(out, px, y1 - t, r, g, b);
      }
      for (let py = y0; py <= y1; py++) {
        setPixel(out, x0 + t, py, r, g, b);
        setPixel(out, x1 - t, py, r, g, b);
      }
    }

    // Label badge
    const label = region.regionId;
    const badgeW = label.length * 6 + 6;
    const badgeH = 11;
    const badgeX = Math.min(Math.max(0, x0), Math.max(0, out.width - badgeW));
    const badgeY = y0 >= badgeH ? y0 - badgeH : Math.min(y0, Math.max(0, out.height - badgeH));
    for (let py = badgeY; py < badgeY + badgeH; py++) {
      for (let px = badgeX; px < badgeX + badgeW; px++) {
        setPixel(out, px, py, r, g, b);
      }
    }
    drawBitmapText(out, label, badgeX + 3, badgeY + 2, 255, 255, 255);
  }

  return PNG.sync.write(out);
}

export function cropPngRegion(
  pngBuffer: Buffer,
  bounds: BoundsRect,
  paddingPx = 18
): { buffer: Buffer; cropBounds: BoundsRect } {
  const src = PNG.sync.read(pngBuffer);
  const x0 = Math.max(0, Math.floor(bounds.x - paddingPx));
  const y0 = Math.max(0, Math.floor(bounds.y - paddingPx));
  const x1 = Math.min(src.width, Math.ceil(bounds.x + bounds.width + paddingPx));
  const y1 = Math.min(src.height, Math.ceil(bounds.y + bounds.height + paddingPx));
  const cropW = Math.max(1, x1 - x0);
  const cropH = Math.max(1, y1 - y0);

  const dst = new PNG({ width: cropW, height: cropH });
  PNG.bitblt(src, dst, x0, y0, cropW, cropH, 0, 0);

  return {
    buffer: PNG.sync.write(dst),
    cropBounds: { x: x0, y: y0, width: cropW, height: cropH },
  };
}
