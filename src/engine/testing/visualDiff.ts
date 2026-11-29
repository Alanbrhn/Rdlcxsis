import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import pixelmatch from 'pixelmatch';
import { PNG } from 'pngjs';
import {
  GeometryDifferenceRecord,
  MismatchRegion,
  RenderStatus,
  RootCauseHint,
  StructuredLogger,
  TextDifferenceRecord,
  VisualDiffPageResult,
  VisualDiffReport,
} from '../core/types.ts';
import {
  defaultComparisonSessionStore,
  SessionPageMeta,
} from './comparisonSessionStore.ts';
import {
  buildOverlayPng,
  detectMismatchRegions,
  renderRegionsAnnotatedPng,
} from './mismatchRegionDetector.ts';
import {
  analyzePageDifferences,
  extractPdfDocumentDetails,
  PipelineDiagnosticContext,
  summarizeDiagnostics,
} from './pdfDiagnosticsAnalyzer.ts';

const execFileAsync = promisify(execFile);

export interface ComparePdfsDiagnosticOptions {
  sessionId?: string;
  runId?: string;
  originalFilename?: string;
  generatedFilename?: string;
  pipelineContext?: PipelineDiagnosticContext;
  skipSessionStore?: boolean;
}

export class ReportViewerRenderer {
  private readonly logger: StructuredLogger;

  constructor(logger: StructuredLogger) {
    this.logger = logger;
  }

  public async renderToPdf(rdlcPathOrXml: string, outputPdfPath?: string): Promise<RenderStatus> {
    try {
      await execFileAsync('which', ['dotnet']);
    } catch {
      const msg = 'Rendering not verified in this environment.';
      this.logger.warn('Render', `${msg} (dotnet / Microsoft ReportViewer unavailable)`);
      return {
        executed: false,
        engine: 'Unavailable',
        status: 'NOT_VERIFIED_IN_ENVIRONMENT',
        message: msg,
      };
    }

    // If dotnet exists on a host machine, check for configured external ReportViewer runner
    const runnerPath = process.env.REPORTVIEWER_CLI_PATH;
    if (!runnerPath || !fs.existsSync(runnerPath)) {
      const msg = 'Rendering not verified in this environment.';
      this.logger.warn('Render', `${msg} (REPORTVIEWER_CLI_PATH not configured)`);
      return {
        executed: false,
        engine: 'Unavailable',
        status: 'NOT_VERIFIED_IN_ENVIRONMENT',
        message: msg,
      };
    }

    const outPdf = outputPdfPath ?? path.join(os.tmpdir(), `rendered-${Date.now()}.pdf`);
    await execFileAsync('dotnet', [runnerPath, rdlcPathOrXml, outPdf]);
    this.logger.info('Render', 'Render completed via ReportViewer', { outPdf });
    return {
      executed: true,
      engine: 'ReportViewer',
      status: 'RENDERED',
      message: 'RDLC rendered to PDF via ReportViewer.',
      renderedPdfPath: outPdf,
    };
  }
}

export class VisualDiffEngine {
  private readonly logger: StructuredLogger;

  constructor(logger: StructuredLogger) {
    this.logger = logger;
  }

  public async rasterizePdf(pdfBytes: Uint8Array, dpi = 150): Promise<Buffer[]> {
    return this.rasterize(pdfBytes, dpi);
  }

  public async comparePdfs(
    originalPdfBytes: Uint8Array,
    generatedPdfBytes: Uint8Array,
    targetSimilarity = 0.92,
    outputDir?: string,
    dpi = 150,
    onProgress?: (info: {
      subPercent: number;
      detail: string;
      pageCurrent?: number;
      pageTotal?: number;
    }) => void,
    diagnosticOptions?: ComparePdfsDiagnosticOptions
  ): Promise<VisualDiffReport> {
    const PIXELMATCH_THRESHOLD = 0.12;

    onProgress?.({
      subPercent: 5,
      detail: 'Merasterisasi PDF asli & mengekstrak metadata teks/vektor...',
    });
    const [origPngs, origExtractedPages] = await Promise.all([
      this.rasterize(originalPdfBytes, dpi),
      diagnosticOptions?.skipSessionStore
        ? Promise.resolve([])
        : extractPdfDocumentDetails(originalPdfBytes),
    ]);

    onProgress?.({
      subPercent: 25,
      detail: 'Merasterisasi PDF hasil kompilasi RDLC & mengekstrak metadata...',
    });
    const [genPngs, genExtractedPages] = await Promise.all([
      this.rasterize(generatedPdfBytes, dpi),
      diagnosticOptions?.skipSessionStore
        ? Promise.resolve([])
        : extractPdfDocumentDetails(generatedPdfBytes),
    ]);

    if (origPngs.length === 0 || genPngs.length === 0) {
      return {
        available: false,
        targetSimilarity,
        overallSimilarity: 0,
        overallParityPercent: 0,
        meanAbsoluteError: 255,
        note: 'Ghostscript rasterization returned no pages for visual diff.',
        pages: [],
      };
    }

    if (outputDir) {
      fs.mkdirSync(outputDir, { recursive: true });
    }

    const pageCount = Math.max(origPngs.length, genPngs.length);
    const pages: VisualDiffPageResult[] = [];
    const sessionPages: Array<{
      meta: SessionPageMeta;
      originalPng?: Buffer;
      generatedPng?: Buffer;
      diffPng?: Buffer;
      overlayPng?: Buffer;
      regionsPng?: Buffer;
    }> = [];
    const allRegions: MismatchRegion[] = [];
    const allTextDiffsByPage: Array<{ pageNumber: number; differences: TextDifferenceRecord[] }> = [];
    const allGeomDiffsByPage: Array<{ pageNumber: number; differences: GeometryDifferenceRecord[] }> = [];
    const allHints: RootCauseHint[] = [];

    for (let i = 0; i < pageCount; i++) {
      const pageNum = i + 1;
      const aBuf = origPngs[i];
      const bBuf = genPngs[i];
      const origExt = origExtractedPages.find((p) => p.pageNumber === pageNum);
      const genExt = genExtractedPages.find((p) => p.pageNumber === pageNum);

      if (!aBuf || !bBuf) {
        const missingPageResult: VisualDiffPageResult = {
          page: pageNum,
          similarity: 0,
          parityPercent: 0,
          meanAbsoluteError: 255,
          mismatchPixels: 0,
          totalPixels: 0,
          pageWidthPt: origExt?.pageWidthPt ?? genExt?.pageWidthPt ?? 595.28,
          pageHeightPt: origExt?.pageHeightPt ?? genExt?.pageHeightPt ?? 841.89,
          rotationDeg: origExt?.rotationDeg ?? genExt?.rotationDeg ?? 0,
          regions: [],
        };
        pages.push(missingPageResult);

        const pageDeep = diagnosticOptions?.skipSessionStore
          ? null
          : analyzePageDifferences({
              pageNumber: pageNum,
              imageWidth: Math.round((missingPageResult.pageWidthPt! * dpi) / 72),
              imageHeight: Math.round((missingPageResult.pageHeightPt! * dpi) / 72),
              origPage: origExt,
              genPage: genExt,
              detectedRegions: [],
              pipelineContext: diagnosticOptions?.pipelineContext,
            });
        if (pageDeep) {
          allTextDiffsByPage.push({ pageNumber: pageNum, differences: pageDeep.textDifferences });
          allGeomDiffsByPage.push({ pageNumber: pageNum, differences: pageDeep.geometryDifferences });
          allHints.push(...pageDeep.pageHints);
        }

        sessionPages.push({
          meta: {
            pageNumber: pageNum,
            similarity: 0,
            parityPercent: 0,
            meanAbsoluteError: 255,
            mismatchPixels: 0,
            totalPixels: 0,
            filteredNoisePixels: 0,
            imageWidth: 0,
            imageHeight: 0,
            pageWidthPt: missingPageResult.pageWidthPt!,
            pageHeightPt: missingPageResult.pageHeightPt!,
            rotationDeg: missingPageResult.rotationDeg ?? 0,
            hasOriginalPng: Boolean(aBuf),
            hasGeneratedPng: Boolean(bBuf),
            hasDiffPng: false,
            hasOverlayPng: false,
            hasRegionsPng: false,
            regions: [],
          },
          originalPng: aBuf,
          generatedPng: bBuf,
        });
        continue;
      }

      const imgA = PNG.sync.read(aBuf);
      const imgB = PNG.sync.read(bBuf);

      const width = Math.min(imgA.width, imgB.width);
      const height = Math.min(imgA.height, imgB.height);

      const croppedA = this.cropPng(imgA, width, height);
      const croppedB = this.cropPng(imgB, width, height);
      const diff = new PNG({ width, height });

      const mismatchPixels = pixelmatch(croppedA.data, croppedB.data, diff.data, width, height, {
        threshold: PIXELMATCH_THRESHOLD,
        diffColor: [255, 0, 0],
        aaColor: [255, 255, 0],
      });

      const totalPixels = width * height;
      const similarity = Math.round((1 - mismatchPixels / totalPixels) * 10000) / 10000;
      const parityPercent = Math.round(similarity * 10000) / 100;

      // RGB Mean Absolute Error (0..255 channel scale)
      let absErrSum = 0;
      for (let p = 0; p < croppedA.data.length; p += 4) {
        absErrSum +=
          Math.abs(croppedA.data[p] - croppedB.data[p]) +
          Math.abs(croppedA.data[p + 1] - croppedB.data[p + 1]) +
          Math.abs(croppedA.data[p + 2] - croppedB.data[p + 2]);
      }
      const meanAbsoluteError =
        totalPixels > 0 ? Math.round((absErrSum / (totalPixels * 3)) * 1000) / 1000 : 0;

      const diffBuf = PNG.sync.write(diff);
      const pageWidthPt = origExt?.pageWidthPt ?? genExt?.pageWidthPt ?? Math.round(((width * 72) / dpi) * 100) / 100;
      const pageHeightPt = origExt?.pageHeightPt ?? genExt?.pageHeightPt ?? Math.round(((height * 72) / dpi) * 100) / 100;
      const rotationDeg = origExt?.rotationDeg ?? genExt?.rotationDeg ?? 0;

      let overlayBuf: Buffer | undefined;
      let regionsBuf: Buffer | undefined;
      let annotatedRegions: MismatchRegion[] = [];
      let filteredNoisePixels = 0;

      if (!diagnosticOptions?.skipSessionStore) {
        overlayBuf = buildOverlayPng(croppedA, croppedB, diff);
        const detected = detectMismatchRegions(
          diff,
          pageNum,
          pageWidthPt,
          pageHeightPt,
          dpi,
          mismatchPixels
        );
        filteredNoisePixels = detected.filteredNoisePixels;

        const pageDeep = analyzePageDifferences({
          pageNumber: pageNum,
          imageWidth: width,
          imageHeight: height,
          origPage: origExt,
          genPage: genExt,
          detectedRegions: detected.regions,
          pipelineContext: diagnosticOptions?.pipelineContext,
        });
        annotatedRegions = pageDeep.annotatedRegions;
        allRegions.push(...annotatedRegions);
        allTextDiffsByPage.push({ pageNumber: pageNum, differences: pageDeep.textDifferences });
        allGeomDiffsByPage.push({ pageNumber: pageNum, differences: pageDeep.geometryDifferences });
        for (const h of pageDeep.pageHints) {
          if (!allHints.some((eh) => eh.observedDifference === h.observedDifference && eh.linkedElement === h.linkedElement)) {
            allHints.push(h);
          }
        }
        regionsBuf = renderRegionsAnnotatedPng(diff, annotatedRegions);
      }

      if (outputDir) {
        fs.writeFileSync(
          path.join(outputDir, `page-${String(pageNum).padStart(2, '0')}-diff.png`),
          diffBuf
        );
      }

      pages.push({
        page: pageNum,
        similarity,
        parityPercent,
        meanAbsoluteError,
        mismatchPixels,
        totalPixels,
        imageWidth: width,
        imageHeight: height,
        pageWidthPt,
        pageHeightPt,
        rotationDeg,
        filteredNoisePixels,
        diffImageBase64: diffBuf.toString('base64'),
        originalImageBase64: aBuf.toString('base64'),
        comparedImageBase64: bBuf.toString('base64'),
        regions: annotatedRegions,
      });

      sessionPages.push({
        meta: {
          pageNumber: pageNum,
          similarity,
          parityPercent,
          meanAbsoluteError,
          mismatchPixels,
          totalPixels,
          filteredNoisePixels,
          imageWidth: width,
          imageHeight: height,
          pageWidthPt,
          pageHeightPt,
          rotationDeg,
          hasOriginalPng: true,
          hasGeneratedPng: true,
          hasDiffPng: true,
          hasOverlayPng: Boolean(overlayBuf),
          hasRegionsPng: Boolean(regionsBuf),
          regions: annotatedRegions,
        },
        originalPng: PNG.sync.write(croppedA),
        generatedPng: PNG.sync.write(croppedB),
        diffPng: diffBuf,
        overlayPng: overlayBuf,
        regionsPng: regionsBuf,
      });

      onProgress?.({
        subPercent: 40 + Math.round(((i + 1) / pageCount) * 58),
        detail: `Membandingkan paritas piksel & mendeteksi region halaman ${pageNum} dari ${pageCount}...`,
        pageCurrent: pageNum,
        pageTotal: pageCount,
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    const overallSimilarity =
      pages.length > 0
        ? Math.round((pages.reduce((s, p) => s + p.similarity, 0) / pages.length) * 10000) / 10000
        : 0;
    const overallParityPercent = Math.round(overallSimilarity * 10000) / 100;
    const meanAbsoluteError =
      pages.length > 0
        ? Math.round((pages.reduce((s, p) => s + p.meanAbsoluteError, 0) / pages.length) * 1000) / 1000
        : 0;

    let sessionId: string | undefined;
    let originalFilename = diagnosticOptions?.originalFilename ?? 'original.pdf';
    let generatedFilename = diagnosticOptions?.generatedFilename ?? 'generated.pdf';
    let diagnosticsSummary;

    if (!diagnosticOptions?.skipSessionStore) {
      const allTextDiffs = allTextDiffsByPage.flatMap((p) => p.differences);
      const clippedCount = diagnosticOptions?.pipelineContext?.clippedRows?.length ?? 0;
      diagnosticsSummary = summarizeDiagnostics(allRegions, allTextDiffs, clippedCount);
      sessionId =
        diagnosticOptions?.sessionId ??
        defaultComparisonSessionStore.createSessionId(
          `${originalFilename}:${generatedFilename}:${diagnosticOptions?.runId ?? ''}`
        );

      const saved = defaultComparisonSessionStore.saveSession({
        sessionId,
        runId: diagnosticOptions?.runId,
        originalPdfBytes,
        generatedPdfBytes,
        originalFilename,
        generatedFilename,
        dpi,
        pixelmatchThreshold: PIXELMATCH_THRESHOLD,
        targetSimilarity,
        overallSimilarity,
        overallParityPercent,
        meanAbsoluteError,
        sourcePageCount: origPngs.length,
        generatedPageCount: genPngs.length,
        diagnosticsSummary,
        pages: sessionPages,
        textDifferences: allTextDiffsByPage,
        geometryDifferences: allGeomDiffsByPage,
        rootCauseHints: allHints,
        origExtractedPages,
        genExtractedPages,
        pipelineContext: diagnosticOptions?.pipelineContext,
      });
      originalFilename = saved.sourceFilenames.originalPdf;
      generatedFilename = saved.sourceFilenames.generatedPdf;
    }

    const report: VisualDiffReport = {
      available: true,
      sessionId,
      originalFilename,
      generatedFilename,
      dpi,
      threshold: PIXELMATCH_THRESHOLD,
      targetSimilarity,
      overallSimilarity,
      overallParityPercent,
      meanAbsoluteError,
      note: `Computed pixel parity (${overallParityPercent.toFixed(2)}%, MAE ${meanAbsoluteError.toFixed(2)}) across ${pages.length} page(s).`,
      diagnosticsSummary,
      pages,
    };

    if (outputDir) {
      const cleanReport = {
        sessionId: report.sessionId,
        overallSimilarity: report.overallSimilarity,
        overallParityPercent: report.overallParityPercent,
        meanAbsoluteError: report.meanAbsoluteError,
        targetSimilarity: report.targetSimilarity,
        diagnosticsSummary: report.diagnosticsSummary,
        pages: report.pages.map((p) => ({
          page: p.page,
          similarity: p.similarity,
          parityPercent: p.parityPercent,
          meanAbsoluteError: p.meanAbsoluteError,
          mismatchPixels: p.mismatchPixels,
          totalPixels: p.totalPixels,
          regions: p.regions,
        })),
      };
      fs.writeFileSync(path.join(outputDir, 'report.json'), JSON.stringify(cleanReport, null, 2), 'utf-8');
    }

    this.logger.info('VisualDiff', `Visual parity: ${overallParityPercent.toFixed(2)}% (MAE ${meanAbsoluteError.toFixed(2)})`, {
      pages: pages.length,
      sessionId,
      regions: allRegions.length,
    });

    return report;
  }

  private cropPng(src: PNG, width: number, height: number): PNG {
    if (src.width === width && src.height === height) return src;
    const dst = new PNG({ width, height });
    PNG.bitblt(src, dst, 0, 0, width, height, 0, 0);
    return dst;
  }

  private async rasterize(pdfBytes: Uint8Array, dpi: number): Promise<Buffer[]> {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reportgen-diff-'));
    const inPdf = path.join(tmpDir, 'doc.pdf');
    const outPattern = path.join(tmpDir, 'p-%03d.png');
    try {
      fs.writeFileSync(inPdf, pdfBytes);
      await execFileAsync('gs', [
        '-dNOPAUSE',
        '-dBATCH',
        '-sDEVICE=png16m',
        `-r${dpi}`,
        `-sOutputFile=${outPattern}`,
        inPdf,
      ]);
      return fs
        .readdirSync(tmpDir)
        .filter((f) => f.startsWith('p-') && f.endsWith('.png'))
        .sort()
        .map((f) => fs.readFileSync(path.join(tmpDir, f)));
    } catch {
      return [];
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}
