import crypto from 'crypto';
import {
  calibratePipeline,
  enforceOneToOnePageParity,
} from '../calibration/calibrationEngine.ts';
import {
  CalibrationConstraints,
  CalibrationRunSummary,
  CompilerWeights,
  ExistingProjectPattern,
  IntermediateLayoutModel,
  LogicTestCase,
  PinnedCalibrationDoc,
  PipelineProgressEvent,
  PipelineRunResult,
  SectioningPipelineResult,
  SectioningProviderConfig,
  StructuredLogger,
} from '../core/types.ts';
import { ReportGenServices } from '../mcp/mcpTools.ts';
import { RdlcValidator } from '../rdlc/rdlcValidator.ts';
import { HostSectioningModelBridge } from '../sectioning/sectioningLlmProvider.ts';

export interface AgentSectioningOptions {
  enabled: boolean;
  providerConfigOverride?: Partial<SectioningProviderConfig>;
  hostBridge?: HostSectioningModelBridge;
  writeOutputDir?: string;
}

export interface AgentRunInput {
  documentName: string;
  originalFilename?: string;
  pdfBytes: Uint8Array;
  existingRdlcXml?: string;
  existingRdlcFileName?: string;
  existingVbSource?: string;
  existingVbFileName?: string;
  excelBytes?: Buffer;
  customJsonTestCases?: LogicTestCase[];
  comparisonPdfBytes?: Uint8Array;
  schemaVersion?: '2008' | '2016';
  weights?: Partial<CompilerWeights>;
  calibrationConstraints?: CalibrationConstraints;
  autoCalibrate?: boolean;
  pinnedDocs?: PinnedCalibrationDoc[];
  preAnalyzedLayout?: IntermediateLayoutModel;
  visualSimilarityTarget?: number;
  sectioning?: AgentSectioningOptions;
  onProgress?: (event: PipelineProgressEvent) => void;
}

/**
 * Deterministic Zero-AI Orchestrator:
 * - Bounded validation gate (RDLC 10-point validation + VB Logic test gate)
 * - Dual-Layer Hybrid + Repeating Tablix conversion
 * - Self-verifying Ghostscript + pixelmatch parity check (Original PDF vs Rendered RDLC PDF)
 */
export class ReportGenAgent {
  private readonly services: ReportGenServices;
  private readonly logger: StructuredLogger;

  constructor(services: ReportGenServices) {
    this.services = services;
    this.logger = services.logger;
  }

  public async execute(input: AgentRunInput): Promise<PipelineRunResult> {
    const runId = crypto
      .createHash('sha256')
      .update(`${input.documentName}:${input.pdfBytes.byteLength}`)
      .digest('hex')
      .slice(0, 8);
    const { config } = this.services;
    const emit = (event: PipelineProgressEvent) => {
      try {
        input.onProgress?.(event);
      } catch {
        // Ignore progress listener errors
      }
    };

    // Step 1: Analyze PDF deterministically (includes Layer 0 text-stripped backgrounds & broken glyph crops)
    emit({
      stage: 'analyze_pdf',
      stageLabel: 'Ekstraksi Struktur & Vektor PDF',
      detail: input.preAnalyzedLayout
        ? 'Menggunakan model tata letak pra-analisis...'
        : `Membaca dokumen PDF "${input.documentName}"...`,
      percent: 2,
    });

    const rawLayout = input.preAnalyzedLayout
      ? input.preAnalyzedLayout
      : await this.services.pdfAnalyzer.analyzeBuffer(
          input.pdfBytes,
          input.documentName,
          config.pdf.dpi,
          input.weights,
          (info) => {
            emit({
              stage: 'analyze_pdf',
              stageLabel: 'Ekstraksi Struktur & Vektor PDF',
              detail: info.detail,
              percent: Math.min(46, Math.max(2, 2 + Math.round((info.subPercent / 100) * 44))),
              pageCurrent: info.pageCurrent,
              pageTotal: info.pageTotal,
            });
          }
        );

    const totalPages = rawLayout.document.pageCount;

    // Step 2: Inspect existing RDLC/VB project artifacts if provided
    let existingPattern: ExistingProjectPattern | undefined;
    if (input.existingRdlcXml || input.existingVbSource) {
      emit({
        stage: 'reconstruct_grid',
        stageLabel: 'Rekonstruksi Grid & Kontainer',
        detail: 'Memeriksa pola proyek RDLC/VB yang ada...',
        percent: 46,
        pageCurrent: totalPages,
        pageTotal: totalPages,
      });
      existingPattern = this.services.projectInspector.inspect({
        rdlcXml: input.existingRdlcXml,
        rdlcFileName: input.existingRdlcFileName,
        vbSource: input.existingVbSource,
        vbFileName: input.existingVbFileName,
      });
    }

    // Step 3: Reconstruct deterministic coordinate grids & bands
    emit({
      stage: 'reconstruct_grid',
      stageLabel: 'Rekonstruksi Grid & Kontainer',
      detail: `Menyusun grid koordinat & pemetaan XY-Cut (${totalPages} halaman)...`,
      percent: 48,
      pageCurrent: totalPages,
      pageTotal: totalPages,
    });
    const reconstructedLayout = input.preAnalyzedLayout
      ? input.preAnalyzedLayout
      : this.services.gridReconstructor.reconstruct(
          rawLayout,
          config.pdf.coordinateTolerance
        );

    const schemaVersion: '2008' | '2016' = input.schemaVersion === '2016' ? '2016' : '2008';

    // Step 3b: Optional LLM-Driven PDF Sectioning + Deterministic Bounding + Multi-RDLC Generation
    let layoutModel = reconstructedLayout;
    let sectioningResult: SectioningPipelineResult | undefined;
    if (input.sectioning?.enabled) {
      const secOut = await this.services.pdfSectioningEngine.execute({
        pdfBytes: input.pdfBytes,
        layoutModel: reconstructedLayout,
        documentName: input.documentName,
        schemaVersion,
        config,
        logger: this.logger,
        tablixBuilder: this.services.tablixBuilder,
        rdlcGenerator: this.services.rdlcGenerator,
        vbGenerator: this.services.vbGenerator,
        visualDiff: this.services.visualDiff,
        providerConfigOverride: input.sectioning.providerConfigOverride,
        hostBridge: input.sectioning.hostBridge,
        writeOutputDir: input.sectioning.writeOutputDir,
        onProgress: emit,
      });
      layoutModel = secOut.sectionedLayout;
      sectioningResult = secOut.result;
    }

    // Step 4: Deterministic Flat-2008 or Shared-Layer-1-4 2016 Tablix generation & optional CEGIS calibration
    const is2008 = schemaVersion === '2008';
    const rdlcValidator = new RdlcValidator(this.logger);
    let activeWeights = input.weights;
    let activeConstraints = input.calibrationConstraints;
    let calibrationSummary: CalibrationRunSummary | undefined;

    const prelimDefForDummy = this.services.tablixBuilder.buildReportDefinition(
      layoutModel,
      existingPattern,
      {
        schemaVersion,
        weights: activeWeights,
        calibrationConstraints: activeConstraints,
      }
    );
    const prelimDummy = this.services.excelOracle.generateDummyJson(prelimDefForDummy);

    if (input.autoCalibrate) {
      emit({
        stage: 'parity_calibration',
        stageLabel: 'Kalibrasi & Paritas Halaman 1:1',
        detail: `Menjalankan loop kalibrasi CEGIS multi-putaran (${totalPages} halaman)...`,
        percent: 52,
        pageCurrent: totalPages,
        pageTotal: totalPages,
      });
      calibrationSummary = calibratePipeline({
        layoutModel,
        schemaVersion,
        initialWeights: activeWeights,
        initialConstraints: activeConstraints,
        pinnedDocs: input.pinnedDocs,
        existingPattern,
        dummyJson: prelimDummy,
        logger: this.logger,
      });
      activeWeights = calibrationSummary.weights;
      activeConstraints = calibrationSummary.constraints;
    }

    emit({
      stage: 'parity_calibration',
      stageLabel: 'Kalibrasi & Paritas Halaman 1:1',
      detail: `Memeriksa dan memadatkan tinggi konten untuk paritas ${totalPages}:${totalPages} halaman...`,
      percent: input.autoCalibrate ? 58 : 53,
      pageCurrent: totalPages,
      pageTotal: totalPages,
    });
    const parityResult = enforceOneToOnePageParity({
      layoutModel,
      schemaVersion,
      existingPattern,
      weights: activeWeights,
      calibrationConstraints: activeConstraints,
      dummyJson: prelimDummy,
      logger: this.logger,
    });
    activeWeights = parityResult.weights;
    activeConstraints = parityResult.constraints;

    emit({
      stage: 'compile_artifacts',
      stageLabel: 'Kompilasi XML RDLC & VB.NET',
      detail: `Mengompilasi XML RDLC ${schemaVersion} & memvalidasi skema XSD...`,
      percent: 66,
      pageCurrent: totalPages,
      pageTotal: totalPages,
    });

    let iterations = 0;
    let reportDefinition = parityResult.reportDef;
    let vbArtifacts = this.services.vbGenerator.generate(reportDefinition, existingPattern);
    let rdlcXml = this.services.rdlcGenerator.generate(
      reportDefinition,
      vbArtifacts.embeddedRdlcCode,
      { schemaVersion }
    );
    let rdlcValidation = rdlcValidator.validate(rdlcXml, { requireRdlc2008: is2008 });

    while (!rdlcValidation.valid && iterations < config.validation.maxAgentIterations - 1) {
      iterations++;
      this.logger.warn('DeterministicGate', `Validation gate triggered retry iteration ${iterations}`);
      reportDefinition = this.services.tablixBuilder.buildReportDefinition(
        layoutModel,
        existingPattern,
        {
          schemaVersion,
          weights: activeWeights,
          calibrationConstraints: activeConstraints,
        }
      );
      vbArtifacts = this.services.vbGenerator.generate(reportDefinition, existingPattern);
      rdlcXml = this.services.rdlcGenerator.generate(
        reportDefinition,
        vbArtifacts.embeddedRdlcCode,
        { schemaVersion }
      );
      rdlcValidation = rdlcValidator.validate(rdlcXml, { requireRdlc2008: is2008 });
    }

    const rdlcSha256 = crypto.createHash('sha256').update(rdlcXml, 'utf-8').digest('hex');

    // Step 5: Excel Oracle / Dummy JSON & VB Logic Tests
    emit({
      stage: 'logic_tests',
      stageLabel: 'Verifikasi Logika VB.NET',
      detail: 'Menjalankan uji logika VB.NET & Excel calculation oracle...',
      percent: 70,
      pageCurrent: totalPages,
      pageTotal: totalPages,
    });
    const dummyJson = this.services.excelOracle.generateDummyJson(reportDefinition);
    let externalCases: LogicTestCase[] = input.customJsonTestCases ?? [];
    let ambiguousOracleWarnings: string[] = [];

    if (input.excelBytes) {
      const excelResult = this.services.excelOracle.readBuffer(input.excelBytes);
      externalCases = [...excelResult.testCases, ...externalCases];
      ambiguousOracleWarnings = excelResult.ambiguousWarnings;
    }

    const logicTests = this.services.logicTestRunner.run(
      vbArtifacts.fullVbClass,
      reportDefinition,
      externalCases,
      ambiguousOracleWarnings
    );

    // Step 6: External ReportViewer status (honestly reports unavailable on Linux) + built-in RDLC HTML & PDF render
    emit({
      stage: 'render_pdf',
      stageLabel: 'Merender Output RDLC ke PDF',
      detail: 'Merender pratinjau HTML & mengecek status ReportViewer...',
      percent: 73,
      pageCurrent: totalPages,
      pageTotal: totalPages,
    });
    const renderStatus = await this.services.renderer.renderToPdf(rdlcXml);
    const previewHtml = this.services.rdlcPreviewRenderer.renderHtml(rdlcXml, {
      title: input.documentName,
      sampleFields: dummyJson,
    });
    emit({
      stage: 'render_pdf',
      stageLabel: 'Merender Output RDLC ke PDF',
      detail: `Membangun file PDF hasil RDLC (${previewHtml.pageCount} halaman)...`,
      percent: 76,
      pageCurrent: previewHtml.pageCount,
      pageTotal: totalPages,
    });
    const renderedPdfBytes = await this.services.rdlcPreviewRenderer.renderPdf(rdlcXml, {
      title: input.documentName,
      sampleFields: dummyJson,
    });

    // Step 7: Visual parity comparison (Original PDF vs Rendered RDLC PDF or supplied comparisonPdf)
    emit({
      stage: 'visual_diff',
      stageLabel: 'Analisis Paritas Visual Piksel',
      detail: `Memulai perbandingan visual piksel (${totalPages} halaman)...`,
      percent: 82,
      pageCurrent: 0,
      pageTotal: totalPages,
    });
    const comparisonTarget = input.comparisonPdfBytes ?? renderedPdfBytes;
    const effectiveSimilarityTarget =
      input.visualSimilarityTarget ?? config.validation.visualSimilarityTarget ?? 0.95;
    const visualDiff =
      input.pdfBytes.byteLength > 0
        ? await this.services.visualDiff.comparePdfs(
            input.pdfBytes,
            comparisonTarget,
            effectiveSimilarityTarget,
            undefined,
            config.pdf.dpi,
            (info) => {
              emit({
                stage: 'visual_diff',
                stageLabel: 'Analisis Paritas Visual Piksel',
                detail: info.detail,
                percent: Math.min(98, Math.max(82, 82 + Math.round((info.subPercent / 100) * 16))),
                pageCurrent: info.pageCurrent,
                pageTotal: info.pageTotal ?? totalPages,
              });
            },
            {
              runId,
              originalFilename: input.originalFilename ?? `${input.documentName}.pdf`,
              generatedFilename: input.comparisonPdfBytes
                ? `${input.documentName}-comparison.pdf`
                : `${input.documentName}-rdlc-rendered.pdf`,
              pipelineContext: {
                rdlcSchemaVersion: schemaVersion,
                rdlcSha256,
                layoutModel,
                reportDefinition,
                rdlcValidation,
                clippedRows: previewHtml.clippedRows,
                collisions: previewHtml.collisions,
                pageSpillovers: previewHtml.pageSpillovers,
              },
            }
          )
        : {
            available: false,
            targetSimilarity: effectiveSimilarityTarget,
            overallSimilarity: 0,
            overallParityPercent: 0,
            meanAbsoluteError: 0,
            note: 'Skipped visual diff: original PDF buffer not provided.',
            pages: [],
          };

    // Final Validation Gate: validate XML structure + runtime 1:1 page parity, 0 collisions, 0 clipped rows
    emit({
      stage: 'final_gate',
      stageLabel: 'Validasi Gerbang Kualitas Akhir',
      detail: 'Memvalidasi XSD RDLC, kolisi, baris terpotong, & paritas halaman 1:1...',
      percent: 98,
      pageCurrent: totalPages,
      pageTotal: totalPages,
    });
    const targetPct = Math.round(effectiveSimilarityTarget * 10000) / 100;
    const pageSpilloverSummary = previewHtml.pageSpillovers.map(
      (s) =>
        `P${s.sourcePage}->${s.renderedPages}pp (${s.compiledHeightPt.toFixed(0)}/${s.availableBodyHeightPt.toFixed(0)}pt)`
    );
    rdlcValidation = rdlcValidator.validate(rdlcXml, {
      requireRdlc2008: is2008,
      context: {
        sourcePageCount: layoutModel.document.pageCount,
        renderedPageCount: previewHtml.pageCount,
        collisionsCount: previewHtml.collisions.length,
        clippedRowsCount: previewHtml.clippedRows.length,
        pageSpilloverCount: previewHtml.pageSpillovers.length,
        pageSpilloverSummary,
        perPageParity: visualDiff.available
          ? visualDiff.pages.map((p) => ({ page: p.page, parityPercent: p.parityPercent }))
          : undefined,
        targetParityPercent: targetPct,
        deterministicShaMatch: true,
      },
    });

    const countRectTree = (rect: {
      children?: {
        rectangles: typeof reportDefinition.bodySections;
        textboxes: unknown[];
        tablixes: unknown[];
      };
    }): { textboxes: number; tablixes: number } => {
      if (!rect.children) return { textboxes: 0, tablixes: 0 };
      let tb = rect.children.textboxes.length;
      let tx = rect.children.tablixes.length;
      for (const sub of rect.children.rectangles ?? []) {
        const subCount = countRectTree(sub);
        tb += subCount.textboxes;
        tx += subCount.tablixes;
      }
      return { textboxes: tb, tablixes: tx };
    };

    const countTablixTree = (
      tbl: NonNullable<typeof reportDefinition.bodyTablixes>[number],
      isNested = false
    ): { textboxes: number; tablixes: number; nestedTablixes: number } => {
      let textboxes = 0;
      let tablixes = 1;
      let nestedTablixes = isNested ? 1 : 0;

      const countNestedRect = (r: NonNullable<typeof reportDefinition.bodySections>[number]) => {
        if (!r.children) return;
        textboxes += r.children.textboxes.length;
        for (const nt of r.children.tablixes ?? []) {
          const sub = countTablixTree(nt, true);
          textboxes += sub.textboxes;
          tablixes += sub.tablixes;
          nestedTablixes += sub.nestedTablixes;
        }
        for (const sr of r.children.rectangles ?? []) {
          countNestedRect(sr);
        }
      };

      for (const row of tbl.rows) {
        for (const cell of row.cells) {
          if (cell.skipBecauseMerged) continue;
          const c = cell.content;
          if (c.kind === 'Textbox') {
            textboxes += 1;
          } else if (c.kind === 'Tablix') {
            const sub = countTablixTree(c.tablix, true);
            textboxes += sub.textboxes;
            tablixes += sub.tablixes;
            nestedTablixes += sub.nestedTablixes;
          } else if (c.kind === 'Rectangle') {
            textboxes += c.textboxes.length;
            for (const nt of c.tablixes) {
              const sub = countTablixTree(nt, true);
              textboxes += sub.textboxes;
              tablixes += sub.tablixes;
              nestedTablixes += sub.nestedTablixes;
            }
            for (const sr of c.rectangles) {
              countNestedRect(sr);
            }
          }
        }
      }
      return { textboxes, tablixes, nestedTablixes };
    };

    const visualPages = reportDefinition.visualPages ?? [];
    const bodyTablixes = reportDefinition.bodyTablixes ?? [];
    const bodySections = reportDefinition.bodySections ?? [];
    const hierarchy = reportDefinition.hierarchy;

    const chromeTextboxes =
      (reportDefinition.pageHeaderSpec?.textboxes.length ?? 0) +
      (reportDefinition.pageFooterSpec?.textboxes.length ?? 0);

    let bodyTextboxCount = 0;
    let bodyTablixCount = 0;
    let nestedTablixCount = 0;

    if (bodyTablixes.length > 0) {
      for (const bt of bodyTablixes) {
        const c = countTablixTree(bt, false);
        bodyTextboxCount += c.textboxes;
        bodyTablixCount += c.tablixes;
        nestedTablixCount += c.nestedTablixes;
      }
    } else if (bodySections.length > 0) {
      for (const sec of bodySections) {
        const c = countRectTree(sec);
        bodyTextboxCount += c.textboxes;
        bodyTablixCount += c.tablixes;
      }
    }

    const conversionMetrics = {
      textboxes:
        bodyTablixes.length > 0 || bodySections.length > 0
          ? bodyTextboxCount + chromeTextboxes
          : visualPages.reduce((s, p) => s + p.textboxes.length, 0),
      tablixes:
        bodyTablixes.length > 0 || bodySections.length > 0
          ? bodyTablixCount
          : visualPages.reduce((s, p) => s + p.tablixes.length, 0),
      nestedTablixes: nestedTablixCount,
      layer0Pages:
        bodyTablixes.length > 0 || bodySections.length > 0
          ? 0
          : visualPages.filter((p) => p.images.some((im) => im.name.startsWith('Img_Layer0_P'))).length,
      glyphFallbacks: layoutModel.pages.reduce(
        (s, p) => s + (p.brokenGlyphRegions ?? 0),
        0
      ),
      deduplicatedFakeBold: layoutModel.pages.reduce(
        (s, p) => s + (p.deduplicatedSpans ?? 0),
        0
      ),
      parameters: reportDefinition.parameters.length,
      sectionsCount: hierarchy?.sections.length ?? (bodyTablixes.length || bodySections.length),
      dualColumnSections:
        hierarchy?.sections.filter(
          (s) =>
            (s.columnCount ?? 1) >= 2 ||
            s.layoutType === 'Dual-Column' ||
            s.layoutType === 'Multi-Column'
        ).length ?? 0,
      printOnFirstPage: reportDefinition.pageHeaderSpec?.printOnFirstPage ?? false,
      nativeHeaderPresent: Boolean(reportDefinition.pageHeaderSpec),
      nativeFooterPresent: Boolean(reportDefinition.pageFooterSpec),
      collisionsCount: previewHtml.collisions.length,
      clippedRowsCount: previewHtml.clippedRows.length,
      sourcePageCount: layoutModel.document.pageCount,
      renderedPageCount: previewHtml.pageCount,
      pageSpilloverCount: previewHtml.pageSpillovers.length,
      pageParityDiagnostics: parityResult.pageParityDiagnostics,
    };

    const finalized =
      rdlcValidation.valid &&
      previewHtml.collisions.length === 0 &&
      previewHtml.clippedRows.length === 0 &&
      previewHtml.pageSpillovers.length === 0 &&
      previewHtml.pageCount === layoutModel.document.pageCount &&
      (!config.validation.requirePassingLogicTests || logicTests.status === 'PASS');

    if (finalized) {
      this.logger.info('Finalize', 'Deterministic RDLC & Logic gates passed', {
        rdlcSha256: rdlcSha256.slice(0, 12),
        parityPercent: visualDiff.overallParityPercent,
        bodyTablixes: bodyTablixes.length,
        nestedTablixes: nestedTablixCount,
        collisions: previewHtml.collisions.length,
        clippedRows: previewHtml.clippedRows.length,
        sourcePages: layoutModel.document.pageCount,
        renderedPages: previewHtml.pageCount,
      });
    } else {
      this.logger.warn('Finalize', 'Report NOT finalized due to failed quality, page parity, or logic gate', {
        collisions: previewHtml.collisions.length,
        clippedRows: previewHtml.clippedRows.length,
        sourcePages: layoutModel.document.pageCount,
        renderedPages: previewHtml.pageCount,
        pageSpillovers: previewHtml.pageSpillovers.length,
        rdlcErrors: rdlcValidation.errors.map((e) => `${e.ruleId}: ${e.message}`),
      });
    }

    emit({
      stage: 'completed',
      stageLabel: 'Konversi Selesai',
      detail: finalized
        ? `Konversi selesai & seluruh gerbang validasi lulus (${layoutModel.document.pageCount} halaman).`
        : `Konversi selesai (${previewHtml.pageCount}/${layoutModel.document.pageCount} halaman).`,
      percent: 100,
      pageCurrent: totalPages,
      pageTotal: totalPages,
    });

    return {
      runId,
      documentName: input.documentName,
      rdlcSha256,
      rdlcSchemaVersion: schemaVersion,
      conversionMetrics,
      layoutModel,
      existingPattern,
      reportDefinition,
      rdlcXml,
      vbCode: vbArtifacts.fullVbClass,
      dummyJson,
      rdlcValidation,
      logicTests,
      renderStatus,
      visualDiff,
      logs: this.logger.getEntries(),
      finalized,
      agentIterations: iterations + 1,
      calibrationSummary,
      sectioningResult,
    };
  }
}
