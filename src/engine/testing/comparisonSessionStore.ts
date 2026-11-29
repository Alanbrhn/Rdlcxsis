import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import JSZip from 'jszip';
import {
  BoundsRect,
  ComparisonDiagnosticsSummary,
  GeometryDifferenceRecord,
  MismatchRegion,
  RootCauseHint,
  TextDifferenceRecord,
} from '../core/types.ts';
import { cropPngRegion } from './mismatchRegionDetector.ts';
import { ExtractedPdfPageDetails, PipelineDiagnosticContext } from './pdfDiagnosticsAnalyzer.ts';

export interface SessionPageMeta {
  pageNumber: number;
  similarity: number;
  parityPercent: number;
  meanAbsoluteError: number;
  mismatchPixels: number;
  totalPixels: number;
  filteredNoisePixels: number;
  imageWidth: number;
  imageHeight: number;
  pageWidthPt: number;
  pageHeightPt: number;
  rotationDeg: number;
  hasOriginalPng: boolean;
  hasGeneratedPng: boolean;
  hasDiffPng: boolean;
  hasOverlayPng: boolean;
  hasRegionsPng: boolean;
  regions: MismatchRegion[];
}

export interface ComparisonSessionRecord {
  schemaVersion: string;
  sessionId: string;
  runId?: string;
  createdAt: string;
  createdAtMs: number;
  sessionDir: string;
  sourceFilenames: {
    originalPdf: string;
    generatedPdf: string;
  };
  renderSettings: {
    dpi: number;
    pixelmatchThreshold: number;
    includeAntiAliasing: boolean;
    targetSimilarity: number;
    coordinateUnits: {
      pixelBounds: 'rendered_image_pixels_top_left';
      pointBounds: 'pdf_points_72pt_per_inch_top_left';
      normalizedBounds: 'unit_page_fraction_0_to_1';
    };
  };
  overallSimilarity: number;
  overallParityPercent: number;
  meanAbsoluteError: number;
  sourcePageCount: number;
  generatedPageCount: number;
  diagnosticsSummary: ComparisonDiagnosticsSummary;
  pages: SessionPageMeta[];
  textDifferences: Array<{
    pageNumber: number;
    differences: TextDifferenceRecord[];
  }>;
  geometryDifferences: Array<{
    pageNumber: number;
    differences: GeometryDifferenceRecord[];
  }>;
  rootCauseHints: RootCauseHint[];
  hasOrigTextEvidence: boolean;
  hasGenTextEvidence: boolean;
  hasLayoutIrEvidence: boolean;
  hasRdlcMetaEvidence: boolean;
  pipelineContext?: {
    rdlcSchemaVersion?: '2008' | '2016';
    rdlcSha256?: string;
    clippedRows?: PipelineDiagnosticContext['clippedRows'];
    collisions?: PipelineDiagnosticContext['collisions'];
    pageSpillovers?: PipelineDiagnosticContext['pageSpillovers'];
  };
}

const SESSION_ROOT = path.join(os.tmpdir(), 'reportgen-cmp-sessions');
const SESSION_ID_RE = /^cmp_[A-Za-z0-9_-]{6,64}$/;
const MAX_SESSIONS = 15;
const SESSION_TTL_MS = 2 * 60 * 60 * 1000;

export function sanitizeDownloadFilename(name: string, fallback: string): string {
  const base = path.basename(String(name || '')).replace(/[^A-Za-z0-9._-]+/g, '_');
  return base && base !== '.' && base !== '..' ? base : fallback;
}

function pad3(n: number): string {
  return String(Math.max(1, Math.trunc(n))).padStart(3, '0');
}

function csvEscape(value: unknown): string {
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function buildCsv(headers: string[], rows: Array<Array<unknown>>): string {
  const lines = [headers.map(csvEscape).join(',')];
  for (const row of rows) {
    lines.push(row.map(csvEscape).join(','));
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

export class ComparisonSessionStore {
  private readonly sessions = new Map<string, ComparisonSessionRecord>();

  constructor() {
    fs.mkdirSync(SESSION_ROOT, { recursive: true });
  }

  public createSessionId(seed?: string): string {
    const hash = crypto
      .createHash('sha256')
      .update(`${seed ?? ''}:${Date.now()}:${crypto.randomBytes(6).toString('hex')}`)
      .digest('hex')
      .slice(0, 12);
    return `cmp_${hash}`;
  }

  public saveSession(params: {
    sessionId: string;
    runId?: string;
    originalPdfBytes: Uint8Array;
    generatedPdfBytes: Uint8Array;
    originalFilename: string;
    generatedFilename: string;
    dpi: number;
    pixelmatchThreshold: number;
    targetSimilarity: number;
    overallSimilarity: number;
    overallParityPercent: number;
    meanAbsoluteError: number;
    sourcePageCount: number;
    generatedPageCount: number;
    diagnosticsSummary: ComparisonDiagnosticsSummary;
    pages: Array<{
      meta: SessionPageMeta;
      originalPng?: Buffer;
      generatedPng?: Buffer;
      diffPng?: Buffer;
      overlayPng?: Buffer;
      regionsPng?: Buffer;
    }>;
    textDifferences: Array<{ pageNumber: number; differences: TextDifferenceRecord[] }>;
    geometryDifferences: Array<{ pageNumber: number; differences: GeometryDifferenceRecord[] }>;
    rootCauseHints: RootCauseHint[];
    origExtractedPages?: ExtractedPdfPageDetails[];
    genExtractedPages?: ExtractedPdfPageDetails[];
    pipelineContext?: PipelineDiagnosticContext;
  }): ComparisonSessionRecord {
    this.cleanupExpired();

    if (!SESSION_ID_RE.test(params.sessionId)) {
      throw new Error(`Invalid comparison session ID: ${params.sessionId}`);
    }

    const sessionDir = path.join(SESSION_ROOT, params.sessionId);
    const origDir = path.join(sessionDir, 'orig');
    const genDir = path.join(sessionDir, 'gen');
    const diffDir = path.join(sessionDir, 'diff');
    const overlayDir = path.join(sessionDir, 'overlay');
    const regionsDir = path.join(sessionDir, 'regions');
    const evidenceDir = path.join(sessionDir, 'evidence');

    fs.mkdirSync(origDir, { recursive: true });
    fs.mkdirSync(genDir, { recursive: true });
    fs.mkdirSync(diffDir, { recursive: true });
    fs.mkdirSync(overlayDir, { recursive: true });
    fs.mkdirSync(regionsDir, { recursive: true });
    fs.mkdirSync(evidenceDir, { recursive: true });

    // Preserve exact binary PDFs without modification
    if (params.originalPdfBytes.byteLength > 0) {
      fs.writeFileSync(path.join(sessionDir, 'original.pdf'), params.originalPdfBytes);
    }
    if (params.generatedPdfBytes.byteLength > 0) {
      fs.writeFileSync(path.join(sessionDir, 'generated.pdf'), params.generatedPdfBytes);
    }

    for (const p of params.pages) {
      const pTag = pad3(p.meta.pageNumber);
      if (p.originalPng) {
        fs.writeFileSync(path.join(origDir, `page-${pTag}.png`), p.originalPng);
      }
      if (p.generatedPng) {
        fs.writeFileSync(path.join(genDir, `page-${pTag}.png`), p.generatedPng);
      }
      if (p.diffPng) {
        fs.writeFileSync(path.join(diffDir, `page-${pTag}-diff.png`), p.diffPng);
      }
      if (p.overlayPng) {
        fs.writeFileSync(path.join(overlayDir, `page-${pTag}-overlay.png`), p.overlayPng);
      }
      if (p.regionsPng) {
        fs.writeFileSync(path.join(regionsDir, `page-${pTag}-regions.png`), p.regionsPng);
      }
      if (p.meta.regions.length > 0 || p.diffPng) {
        fs.writeFileSync(
          path.join(regionsDir, `page-${pTag}-regions.json`),
          JSON.stringify(
            {
              pageNumber: p.meta.pageNumber,
              coordinateUnits: {
                bounds: 'rendered_image_pixels_top_left',
                boundsPt: 'pdf_points_72pt_per_inch_top_left',
                boundsNormalized: 'unit_page_fraction_0_to_1',
              },
              imageWidth: p.meta.imageWidth,
              imageHeight: p.meta.imageHeight,
              pageWidthPt: p.meta.pageWidthPt,
              pageHeightPt: p.meta.pageHeightPt,
              dpi: params.dpi,
              regions: p.meta.regions,
            },
            null,
            2
          ),
          'utf-8'
        );
      }
    }

    let hasOrigTextEvidence = false;
    let hasGenTextEvidence = false;
    let hasLayoutIrEvidence = false;
    let hasRdlcMetaEvidence = false;

    if (params.origExtractedPages && params.origExtractedPages.length > 0) {
      hasOrigTextEvidence = true;
      fs.writeFileSync(
        path.join(evidenceDir, 'original-pdf-text.json'),
        JSON.stringify(params.origExtractedPages, null, 2),
        'utf-8'
      );
    }
    if (params.genExtractedPages && params.genExtractedPages.length > 0) {
      hasGenTextEvidence = true;
      fs.writeFileSync(
        path.join(evidenceDir, 'generated-pdf-text.json'),
        JSON.stringify(params.genExtractedPages, null, 2),
        'utf-8'
      );
    }
    if (params.pipelineContext?.layoutModel) {
      hasLayoutIrEvidence = true;
      const compactIr = {
        document: params.pipelineContext.layoutModel.document,
        pages: params.pipelineContext.layoutModel.pages.map((pg) => ({
          pageNumber: pg.pageNumber,
          width: pg.width,
          height: pg.height,
          rawObjectCount: pg.rawObjectCount,
          regionCount: pg.regions.length,
          bandCount: pg.bands.length,
          regions: pg.regions.map((r) => ({
            id: r.id,
            type: r.type,
            semanticRole: r.semanticRole,
            bandKind: r.bandKind,
            xIn: r.x,
            yIn: r.y,
            widthIn: r.width,
            heightIn: r.height,
            text: r.text?.slice(0, 120),
          })),
        })),
      };
      fs.writeFileSync(
        path.join(evidenceDir, 'layout-ir-summary.json'),
        JSON.stringify(compactIr, null, 2),
        'utf-8'
      );
    }
    if (params.pipelineContext?.reportDefinition) {
      hasRdlcMetaEvidence = true;
      const rd = params.pipelineContext.reportDefinition;
      const rdlcMeta = {
        reportName: rd.reportName,
        schemaVersion: params.pipelineContext.rdlcSchemaVersion,
        rdlcSha256: params.pipelineContext.rdlcSha256,
        pageWidthIn: rd.pageWidthIn,
        pageHeightIn: rd.pageHeightIn,
        marginsIn: rd.marginsIn,
        hierarchy: rd.hierarchy,
        tablixSummaries: (rd.bodyTablixes ?? rd.tablixRegions).map((t) => ({
          id: t.id,
          name: t.name,
          pageNumber: t.pageNumber,
          solverStrategy: t.solverStrategy,
          topIn: t.topIn,
          leftIn: t.leftIn,
          widthIn: t.widthIn,
          heightIn: t.heightIn,
          rowCount: t.rows.length,
          colCount: t.columnWidthsIn.length,
        })),
        clippedRows: params.pipelineContext.clippedRows ?? [],
        collisions: params.pipelineContext.collisions ?? [],
        pageSpillovers: params.pipelineContext.pageSpillovers ?? [],
        validation: params.pipelineContext.rdlcValidation,
      };
      fs.writeFileSync(
        path.join(evidenceDir, 'rdlc-report-items.json'),
        JSON.stringify(rdlcMeta, null, 2),
        'utf-8'
      );
    }

    const record: ComparisonSessionRecord = {
      schemaVersion: '1.0.0',
      sessionId: params.sessionId,
      runId: params.runId,
      createdAt: new Date().toISOString(),
      createdAtMs: Date.now(),
      sessionDir,
      sourceFilenames: {
        originalPdf: sanitizeDownloadFilename(params.originalFilename, 'original.pdf'),
        generatedPdf: sanitizeDownloadFilename(params.generatedFilename, 'generated.pdf'),
      },
      renderSettings: {
        dpi: params.dpi,
        pixelmatchThreshold: params.pixelmatchThreshold,
        includeAntiAliasing: false,
        targetSimilarity: params.targetSimilarity,
        coordinateUnits: {
          pixelBounds: 'rendered_image_pixels_top_left',
          pointBounds: 'pdf_points_72pt_per_inch_top_left',
          normalizedBounds: 'unit_page_fraction_0_to_1',
        },
      },
      overallSimilarity: params.overallSimilarity,
      overallParityPercent: params.overallParityPercent,
      meanAbsoluteError: params.meanAbsoluteError,
      sourcePageCount: params.sourcePageCount,
      generatedPageCount: params.generatedPageCount,
      diagnosticsSummary: params.diagnosticsSummary,
      pages: params.pages.map((p) => p.meta),
      textDifferences: params.textDifferences,
      geometryDifferences: params.geometryDifferences,
      rootCauseHints: params.rootCauseHints,
      hasOrigTextEvidence,
      hasGenTextEvidence,
      hasLayoutIrEvidence,
      hasRdlcMetaEvidence,
      pipelineContext: params.pipelineContext
        ? {
            rdlcSchemaVersion: params.pipelineContext.rdlcSchemaVersion,
            rdlcSha256: params.pipelineContext.rdlcSha256,
            clippedRows: params.pipelineContext.clippedRows,
            collisions: params.pipelineContext.collisions,
            pageSpillovers: params.pipelineContext.pageSpillovers,
          }
        : undefined,
    };

    this.sessions.set(params.sessionId, record);
    return record;
  }

  public getSession(sessionId: string): ComparisonSessionRecord | undefined {
    if (!SESSION_ID_RE.test(sessionId)) return undefined;
    const rec = this.sessions.get(sessionId);
    if (!rec) return undefined;
    if (Date.now() - rec.createdAtMs > SESSION_TTL_MS) {
      this.deleteSession(sessionId);
      return undefined;
    }
    return rec;
  }

  public getOriginalPdfPath(sessionId: string): string | null {
    const rec = this.getSession(sessionId);
    if (!rec) return null;
    const file = path.join(rec.sessionDir, 'original.pdf');
    return fs.existsSync(file) ? file : null;
  }

  public getGeneratedPdfPath(sessionId: string): string | null {
    const rec = this.getSession(sessionId);
    if (!rec) return null;
    const file = path.join(rec.sessionDir, 'generated.pdf');
    return fs.existsSync(file) ? file : null;
  }

  public getPageArtifactPath(
    sessionId: string,
    kind: 'orig' | 'gen' | 'diff' | 'overlay' | 'regions',
    pageNumber: number
  ): string | null {
    const rec = this.getSession(sessionId);
    if (!rec) return null;
    const pageInt = Math.trunc(pageNumber);
    if (!Number.isFinite(pageInt) || pageInt < 1 || pageInt > rec.pages.length) return null;
    const tag = pad3(pageInt);
    const filename =
      kind === 'orig' || kind === 'gen'
        ? `page-${tag}.png`
        : `page-${tag}-${kind}.png`;
    const full = path.join(rec.sessionDir, kind, filename);
    return fs.existsSync(full) ? full : null;
  }

  public getRegionCrops(
    sessionId: string,
    pageNumber: number,
    regionId: string,
    paddingPx = 18
  ): {
    region: MismatchRegion;
    cropBounds: BoundsRect;
    originalCropBase64?: string;
    generatedCropBase64?: string;
    diffCropBase64?: string;
    overlayCropBase64?: string;
  } | null {
    const rec = this.getSession(sessionId);
    if (!rec) return null;
    const pageMeta = rec.pages.find((p) => p.pageNumber === pageNumber);
    if (!pageMeta) return null;
    const region = pageMeta.regions.find((r) => r.regionId === regionId);
    if (!region) return null;

    const origPath = this.getPageArtifactPath(sessionId, 'orig', pageNumber);
    const genPath = this.getPageArtifactPath(sessionId, 'gen', pageNumber);
    const diffPath = this.getPageArtifactPath(sessionId, 'diff', pageNumber);
    const overlayPath = this.getPageArtifactPath(sessionId, 'overlay', pageNumber);

    let cropBounds = region.bounds;
    let originalCropBase64: string | undefined;
    let generatedCropBase64: string | undefined;
    let diffCropBase64: string | undefined;
    let overlayCropBase64: string | undefined;

    if (origPath) {
      const cropped = cropPngRegion(fs.readFileSync(origPath), region.bounds, paddingPx);
      cropBounds = cropped.cropBounds;
      originalCropBase64 = cropped.buffer.toString('base64');
    }
    if (genPath) {
      const cropped = cropPngRegion(fs.readFileSync(genPath), region.bounds, paddingPx);
      generatedCropBase64 = cropped.buffer.toString('base64');
    }
    if (diffPath) {
      const cropped = cropPngRegion(fs.readFileSync(diffPath), region.bounds, paddingPx);
      diffCropBase64 = cropped.buffer.toString('base64');
    }
    if (overlayPath) {
      const cropped = cropPngRegion(fs.readFileSync(overlayPath), region.bounds, paddingPx);
      overlayCropBase64 = cropped.buffer.toString('base64');
    }

    return {
      region,
      cropBounds,
      originalCropBase64,
      generatedCropBase64,
      diffCropBase64,
      overlayCropBase64,
    };
  }

  public getDiagnosticsJsonPayload(
    sessionId: string,
    kind:
      | 'bundle'
      | 'comparison-summary'
      | 'page-metrics'
      | 'mismatch-details'
      | 'text-differences'
      | 'geometry-differences'
  ): Record<string, unknown> | null {
    const rec = this.getSession(sessionId);
    if (!rec) return null;

    const totalMismatchedPixels = rec.pages.reduce((s, p) => s + p.mismatchPixels, 0);
    const totalPixels = rec.pages.reduce((s, p) => s + p.totalPixels, 0);
    const allRegions = rec.pages.flatMap((p) => p.regions);

    const pageMetrics = rec.pages.map((p) => {
      const tdCount =
        rec.textDifferences.find((td) => td.pageNumber === p.pageNumber)?.differences.length ?? 0;
      const gdCount =
        rec.geometryDifferences.find((gd) => gd.pageNumber === p.pageNumber)?.differences.length ?? 0;
      return {
        pageNumber: p.pageNumber,
        similarity: p.similarity,
        parityPercent: p.parityPercent,
        meanAbsoluteError: p.meanAbsoluteError,
        mismatchPixels: p.mismatchPixels,
        totalPixels: p.totalPixels,
        filteredNoisePixels: p.filteredNoisePixels,
        imageWidth: p.imageWidth,
        imageHeight: p.imageHeight,
        pageWidthPt: p.pageWidthPt,
        pageHeightPt: p.pageHeightPt,
        rotationDeg: p.rotationDeg,
        regionCount: p.regions.length,
        textDifferenceCount: tdCount,
        geometryDifferenceCount: gdCount,
      };
    });

    const summaryPayload = {
      schemaVersion: rec.schemaVersion,
      sessionId: rec.sessionId,
      runId: rec.runId,
      timestamp: rec.createdAt,
      sourceFilenames: rec.sourceFilenames,
      renderSettings: rec.renderSettings,
      summary: {
        ...rec.diagnosticsSummary,
        overallSimilarity: rec.overallSimilarity,
        overallParityPercent: rec.overallParityPercent,
        meanAbsoluteError: rec.meanAbsoluteError,
        sourcePageCount: rec.sourcePageCount,
        generatedPageCount: rec.generatedPageCount,
        totalMismatchedPixels,
        totalPixels,
      },
      rootCauseHints: rec.rootCauseHints,
      pipelineContext: rec.pipelineContext,
    };

    if (kind === 'comparison-summary') return summaryPayload;
    if (kind === 'page-metrics') {
      return {
        schemaVersion: rec.schemaVersion,
        sessionId: rec.sessionId,
        timestamp: rec.createdAt,
        sourceFilenames: rec.sourceFilenames,
        renderSettings: rec.renderSettings,
        pages: pageMetrics,
      };
    }
    if (kind === 'mismatch-details') {
      return {
        schemaVersion: rec.schemaVersion,
        sessionId: rec.sessionId,
        timestamp: rec.createdAt,
        sourceFilenames: rec.sourceFilenames,
        renderSettings: rec.renderSettings,
        totalRegions: allRegions.length,
        regions: allRegions,
      };
    }
    if (kind === 'text-differences') {
      return {
        schemaVersion: rec.schemaVersion,
        sessionId: rec.sessionId,
        timestamp: rec.createdAt,
        sourceFilenames: rec.sourceFilenames,
        coordinateUnits: 'pdf_points_72pt_per_inch_top_left (and pixel equivalents in originalBoundsPx/generatedBoundsPx)',
        pages: rec.textDifferences,
      };
    }
    if (kind === 'geometry-differences') {
      return {
        schemaVersion: rec.schemaVersion,
        sessionId: rec.sessionId,
        timestamp: rec.createdAt,
        sourceFilenames: rec.sourceFilenames,
        coordinateUnits: 'pdf_points_72pt_per_inch_top_left (and pixel equivalents in originalBoundsPx/generatedBoundsPx)',
        pages: rec.geometryDifferences,
      };
    }

    return {
      ...summaryPayload,
      pageMetrics,
      regions: allRegions,
      textDifferences: rec.textDifferences,
      geometryDifferences: rec.geometryDifferences,
    };
  }

  public getDiagnosticsCsv(
    sessionId: string,
    kind: 'mismatch-regions' | 'page-metrics' | 'text-differences'
  ): string | null {
    const rec = this.getSession(sessionId);
    if (!rec) return null;

    if (kind === 'page-metrics') {
      return buildCsv(
        [
          'session_id',
          'page_number',
          'similarity',
          'parity_percent',
          'mean_absolute_error',
          'mismatch_pixels',
          'total_pixels',
          'filtered_noise_pixels',
          'image_width_px',
          'image_height_px',
          'page_width_pt',
          'page_height_pt',
          'rotation_deg',
          'dpi',
          'region_count',
          'text_difference_count',
          'geometry_difference_count',
        ],
        rec.pages.map((p) => {
          const tdCount =
            rec.textDifferences.find((td) => td.pageNumber === p.pageNumber)?.differences.length ?? 0;
          const gdCount =
            rec.geometryDifferences.find((gd) => gd.pageNumber === p.pageNumber)?.differences.length ?? 0;
          return [
            rec.sessionId,
            p.pageNumber,
            p.similarity,
            p.parityPercent,
            p.meanAbsoluteError,
            p.mismatchPixels,
            p.totalPixels,
            p.filteredNoisePixels,
            p.imageWidth,
            p.imageHeight,
            p.pageWidthPt,
            p.pageHeightPt,
            p.rotationDeg,
            rec.renderSettings.dpi,
            p.regions.length,
            tdCount,
            gdCount,
          ];
        })
      );
    }

    if (kind === 'text-differences') {
      const rows: Array<Array<unknown>> = [];
      for (const pageEntry of rec.textDifferences) {
        for (const d of pageEntry.differences) {
          rows.push([
            rec.sessionId,
            d.pageNumber,
            d.diffId,
            d.type,
            d.category,
            d.classificationBasis,
            'pdf_points_top_left',
            d.originalText ?? '',
            d.generatedText ?? '',
            d.originalBounds?.x ?? '',
            d.originalBounds?.y ?? '',
            d.originalBounds?.width ?? '',
            d.originalBounds?.height ?? '',
            d.generatedBounds?.x ?? '',
            d.generatedBounds?.y ?? '',
            d.generatedBounds?.width ?? '',
            d.generatedBounds?.height ?? '',
            d.deltaPt?.x ?? '',
            d.deltaPt?.y ?? '',
            d.originalFont?.fontFamily ?? '',
            d.originalFont?.fontSizePt ?? '',
            d.generatedFont?.fontFamily ?? '',
            d.generatedFont?.fontSizePt ?? '',
            d.detail,
          ]);
        }
      }
      return buildCsv(
        [
          'session_id',
          'page_number',
          'diff_id',
          'type',
          'category',
          'classification_basis',
          'coordinate_space',
          'original_text',
          'generated_text',
          'orig_x_pt',
          'orig_y_pt',
          'orig_width_pt',
          'orig_height_pt',
          'gen_x_pt',
          'gen_y_pt',
          'gen_width_pt',
          'gen_height_pt',
          'delta_x_pt',
          'delta_y_pt',
          'orig_font_family',
          'orig_font_size_pt',
          'gen_font_family',
          'gen_font_size_pt',
          'detail',
        ],
        rows
      );
    }

    // mismatch-regions.csv
    const rows: Array<Array<unknown>> = [];
    for (const p of rec.pages) {
      for (const r of p.regions) {
        rows.push([
          rec.sessionId,
          r.pageNumber,
          r.regionId,
          r.category,
          r.classificationBasis,
          r.severity,
          'rendered_pixels_and_pdf_points_top_left',
          r.bounds.x,
          r.bounds.y,
          r.bounds.width,
          r.bounds.height,
          r.boundsPt.x,
          r.boundsPt.y,
          r.boundsPt.width,
          r.boundsPt.height,
          r.mismatchedPixels,
          r.regionArea,
          r.mismatchDensity,
          r.percentOfPageMismatches,
          r.evidenceSummary.join(' | '),
          r.investigationHints.map((h) => `${h.observedDifference}: ${h.suggestedArea}`).join(' | '),
        ]);
      }
    }
    return buildCsv(
      [
        'session_id',
        'page_number',
        'region_id',
        'category',
        'classification_basis',
        'severity',
        'coordinate_space',
        'x_px',
        'y_px',
        'width_px',
        'height_px',
        'x_pt',
        'y_pt',
        'width_pt',
        'height_pt',
        'mismatched_pixels',
        'region_area_px',
        'mismatch_density',
        'percent_of_page_mismatches',
        'evidence_summary',
        'investigation_hints',
      ],
      rows
    );
  }

  public async buildDiffZip(sessionId: string): Promise<Buffer | null> {
    const rec = this.getSession(sessionId);
    if (!rec) return null;
    const zip = new JSZip();
    const diffFolder = zip.folder('comparison/diff');
    let added = 0;
    for (const p of rec.pages) {
      const diffPath = this.getPageArtifactPath(sessionId, 'diff', p.pageNumber);
      if (diffPath && diffFolder) {
        diffFolder.file(`page-${pad3(p.pageNumber)}-diff.png`, fs.readFileSync(diffPath));
        added++;
      }
    }
    if (added === 0) return null;
    return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  }

  public async buildOverlayZip(sessionId: string): Promise<Buffer | null> {
    const rec = this.getSession(sessionId);
    if (!rec) return null;
    const zip = new JSZip();
    const overlayFolder = zip.folder('comparison/overlay');
    let added = 0;
    for (const p of rec.pages) {
      const overlayPath = this.getPageArtifactPath(sessionId, 'overlay', p.pageNumber);
      if (overlayPath && overlayFolder) {
        overlayFolder.file(`page-${pad3(p.pageNumber)}-overlay.png`, fs.readFileSync(overlayPath));
        added++;
      }
    }
    if (added === 0) return null;
    return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  }

  public async buildDiagnosticPackageZip(sessionId: string): Promise<Buffer | null> {
    const rec = this.getSession(sessionId);
    if (!rec) return null;
    const zip = new JSZip();
    const root = zip.folder('pdf-diagnostic-package');
    if (!root) return null;

    const origPdfPath = this.getOriginalPdfPath(sessionId);
    if (origPdfPath) {
      root.file(`original/${rec.sourceFilenames.originalPdf}`, fs.readFileSync(origPdfPath));
    }
    const genPdfPath = this.getGeneratedPdfPath(sessionId);
    if (genPdfPath) {
      root.file(`generated/${rec.sourceFilenames.generatedPdf}`, fs.readFileSync(genPdfPath));
    }

    for (const p of rec.pages) {
      const tag = pad3(p.pageNumber);
      const diffPath = this.getPageArtifactPath(sessionId, 'diff', p.pageNumber);
      if (diffPath) root.file(`diff/page-${tag}-diff.png`, fs.readFileSync(diffPath));

      const overlayPath = this.getPageArtifactPath(sessionId, 'overlay', p.pageNumber);
      if (overlayPath) root.file(`overlay/page-${tag}-overlay.png`, fs.readFileSync(overlayPath));

      const regionsPng = this.getPageArtifactPath(sessionId, 'regions', p.pageNumber);
      if (regionsPng) root.file(`mismatch-regions/page-${tag}-regions.png`, fs.readFileSync(regionsPng));

      const regionsJson = path.join(rec.sessionDir, 'regions', `page-${tag}-regions.json`);
      if (fs.existsSync(regionsJson)) {
        root.file(`mismatch-regions/page-${tag}-regions.json`, fs.readFileSync(regionsJson));
      }
    }

    const summary = this.getDiagnosticsJsonPayload(sessionId, 'comparison-summary');
    const pageMetrics = this.getDiagnosticsJsonPayload(sessionId, 'page-metrics');
    const mismatchDetails = this.getDiagnosticsJsonPayload(sessionId, 'mismatch-details');
    const textDiffs = this.getDiagnosticsJsonPayload(sessionId, 'text-differences');
    const geomDiffs = this.getDiagnosticsJsonPayload(sessionId, 'geometry-differences');

    if (summary) root.file('diagnostics/comparison-summary.json', JSON.stringify(summary, null, 2));
    if (pageMetrics) root.file('diagnostics/page-metrics.json', JSON.stringify(pageMetrics, null, 2));
    if (mismatchDetails) root.file('diagnostics/mismatch-details.json', JSON.stringify(mismatchDetails, null, 2));
    if (textDiffs) root.file('diagnostics/text-differences.json', JSON.stringify(textDiffs, null, 2));
    if (geomDiffs) root.file('diagnostics/geometry-differences.json', JSON.stringify(geomDiffs, null, 2));

    const regionsCsv = this.getDiagnosticsCsv(sessionId, 'mismatch-regions');
    const pageCsv = this.getDiagnosticsCsv(sessionId, 'page-metrics');
    const textCsv = this.getDiagnosticsCsv(sessionId, 'text-differences');
    if (regionsCsv) root.file('diagnostics/mismatch-regions.csv', regionsCsv);
    if (pageCsv) root.file('diagnostics/page-metrics.csv', pageCsv);
    if (textCsv) root.file('diagnostics/text-differences.csv', textCsv);

    // Optional raw evidence (only files actually generated)
    const evidenceFiles = [
      'original-pdf-text.json',
      'generated-pdf-text.json',
      'layout-ir-summary.json',
      'rdlc-report-items.json',
    ];
    for (const ef of evidenceFiles) {
      const full = path.join(rec.sessionDir, 'evidence', ef);
      if (fs.existsSync(full)) {
        root.file(`evidence/${ef}`, fs.readFileSync(full));
      }
    }

    const readme = [
      'ReportGen PDF Diagnostic Package',
      '================================',
      `Session ID      : ${rec.sessionId}`,
      `Run ID          : ${rec.runId ?? 'N/A (manual compare)'}`,
      `Created At      : ${rec.createdAt}`,
      `Original PDF    : ${rec.sourceFilenames.originalPdf} (${rec.sourcePageCount} page(s))`,
      `Generated PDF   : ${rec.sourceFilenames.generatedPdf} (${rec.generatedPageCount} page(s))`,
      `Overall Parity  : ${rec.overallParityPercent.toFixed(2)}% (MAE ${rec.meanAbsoluteError.toFixed(3)})`,
      `Render DPI      : ${rec.renderSettings.dpi}`,
      `Pixel Threshold : ${rec.renderSettings.pixelmatchThreshold}`,
      '',
      'Coordinate Systems:',
      '- bounds            : Rendered image pixels (top-left origin, 0..imageWidth x 0..imageHeight)',
      '- boundsPt          : PDF points (72 pt/in, top-left origin, MediaBox/CropBox & rotation normalized)',
      '- boundsNormalized  : Normalized page coordinates [0.0 .. 1.0]',
      '',
      'Overlay Color Key (overlay/page-NNN-overlay.png):',
      '- Cyan / Blue       : Content darker/present in Original PDF (missing or shifted away)',
      '- Red / Crimson     : Content darker/present in Generated PDF (extra or shifted destination)',
      '- Amber             : Color/fill differences',
      '- Soft Grayscale    : Aligned content matching between Original and Generated PDFs',
      '',
      'Classification Basis:',
      '- exact_measurement     : Derived directly from pixel counts, text extraction, font/bbox deltas, or RDLC clipping diagnostics',
      '- heuristic             : Inferred from spatial alignment / hint patterns',
      '- insufficient_evidence : Reported as "Unknown" when supporting text/vector/compiler evidence is absent',
      '',
    ].join('\n');
    root.file('README.txt', readme);

    return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  }

  private deleteSession(sessionId: string): void {
    const rec = this.sessions.get(sessionId);
    if (rec) {
      this.sessions.delete(sessionId);
      fs.rmSync(rec.sessionDir, { recursive: true, force: true });
    }
  }

  private cleanupExpired(): void {
    const now = Date.now();
    for (const [id, rec] of this.sessions.entries()) {
      if (now - rec.createdAtMs > SESSION_TTL_MS) {
        this.deleteSession(id);
      }
    }
    while (this.sessions.size >= MAX_SESSIONS) {
      const oldest = this.sessions.keys().next().value;
      if (!oldest) break;
      this.deleteSession(oldest);
    }
  }
}

export const defaultComparisonSessionStore = new ComparisonSessionStore();
