import { ReportGenConfig } from '../core/config.ts';
import {
  IntermediateLayoutModel,
  LlmSectioningBatchResponse,
  PipelineProgressEvent,
  SectioningPipelineResult,
  SectioningProviderConfig,
  StructuredLogger,
} from '../core/types.ts';
import { RdlcGenerator } from '../rdlc/rdlcGenerator.ts';
import { TablixBuilder } from '../rdlc/tablixBuilder.ts';
import { VisualDiffEngine } from '../testing/visualDiff.ts';
import { VbGenerator } from '../vb/vbGenerator.ts';
import { resolveSectionContinuations } from './continuationResolver.ts';
import {
  applySectionAssignmentsToLayout,
  calculateDeterministicSectionBounds,
  validateSectionBounds,
} from './sectionBoundingCalculator.ts';
import {
  compileSectionedRdlcArtifacts,
  writeSectionedArtifactsToDisk,
} from './sectionedRdlcOrchestrator.ts';
import {
  buildUntrustedSectioningEnvelope,
  createSectioningLlmProvider,
  HostSectioningModelBridge,
  PreviousSectionContext,
} from './sectioningLlmProvider.ts';
import { renderSectionOverlaysForPages } from './sectionOverlayRenderer.ts';

export interface RunSectioningOptions {
  pdfBytes: Uint8Array;
  layoutModel: IntermediateLayoutModel;
  documentName: string;
  schemaVersion: '2008' | '2016';
  config: ReportGenConfig;
  logger: StructuredLogger;
  tablixBuilder: TablixBuilder;
  rdlcGenerator: RdlcGenerator;
  vbGenerator: VbGenerator;
  visualDiff: VisualDiffEngine;
  providerConfigOverride?: Partial<SectioningProviderConfig>;
  hostBridge?: HostSectioningModelBridge;
  writeOutputDir?: string;
  onProgress?: (event: PipelineProgressEvent) => void;
}

export interface PdfSectioningExecutionOutput {
  sectionedLayout: IntermediateLayoutModel;
  result: SectioningPipelineResult;
}

export class PdfSectioningEngine {
  private readonly logger: StructuredLogger;

  constructor(logger: StructuredLogger) {
    this.logger = logger;
  }

  public async execute(options: RunSectioningOptions): Promise<PdfSectioningExecutionOutput> {
    const {
      pdfBytes,
      layoutModel,
      documentName,
      schemaVersion,
      config,
      tablixBuilder,
      rdlcGenerator,
      vbGenerator,
      visualDiff,
      hostBridge,
      writeOutputDir,
      onProgress,
    } = options;

    const sectionConfig: SectioningProviderConfig = {
      ...config.sectioning,
      ...options.providerConfigOverride,
    };
    const provider = createSectioningLlmProvider(sectionConfig, this.logger, hostBridge);
    const totalPages = layoutModel.pages.length;

    onProgress?.({
      stage: 'llm_sectioning',
      stageLabel: 'LLM Section Reasoning',
      detail: `Mengidentifikasi anchor header hijau & struktur section (${totalPages} halaman)...`,
      percent: 49,
      pageCurrent: 0,
      pageTotal: totalPages,
    });

    // Bounded batching over page windows
    const batchWindow = Math.max(1, sectionConfig.batchPageWindow);
    const maxCalls = Math.max(1, sectionConfig.maxCallsPerDocument);
    const batchResponses: LlmSectioningBatchResponse[] = [];
    const previousSections: PreviousSectionContext[] = [];
    const promptInjectionIndicators = new Set<string>();
    let callsExecuted = 0;

    for (let startIdx = 0; startIdx < layoutModel.pages.length; startIdx += batchWindow) {
      if (callsExecuted >= maxCalls) {
        this.logger.warn('PdfSectioningEngine', 'Reached bounded maxCallsPerDocument limit; processing remaining pages deterministically', {
          maxCalls,
          startPage: layoutModel.pages[startIdx]?.pageNumber,
        });
        break;
      }

      const batchPages = layoutModel.pages.slice(startIdx, startIdx + batchWindow);
      const nextPeek = layoutModel.pages[startIdx + batchWindow];
      const { envelope, knownRegionIds } = buildUntrustedSectioningEnvelope(
        documentName,
        totalPages,
        batchPages,
        nextPeek
      );
      envelope.suspiciousInstructionPatternsDetected.forEach((ind) =>
        promptInjectionIndicators.add(ind)
      );

      // Include page raster thumbnail ONLY when page has ambiguous regions or sparse vector hints
      const hasAmbiguousPage = batchPages.some(
        (p) =>
          p.regions.some((r) => r.isAmbiguous) ||
          (p.rasterPreviewBase64 && p.regions.length <= 2)
      );
      const rasterThumbnailsBase64 = hasAmbiguousPage
        ? batchPages
            .filter((p) => Boolean(p.rasterPreviewBase64))
            .map((p) => ({ pageNumber: p.pageNumber, pngBase64: p.rasterPreviewBase64! }))
        : undefined;

      const llmRes = await provider.reasonBatch({
        documentName,
        pageCount: totalPages,
        batchPageNumbers: batchPages.map((p) => p.pageNumber),
        untrustedEnvelope: envelope,
        previousSections: [...previousSections],
        rasterThumbnailsBase64: rasterThumbnailsBase64?.length ? rasterThumbnailsBase64 : undefined,
        knownRegionIds,
      });
      callsExecuted++;
      batchResponses.push(llmRes.response);

      // Update cross-batch summary context for continuation reasoning
      const regionMap = new Map(batchPages.flatMap((p) => p.regions.map((r) => [r.id, r])));
      for (const sec of llmRes.response.sections) {
        const xs = sec.memberRegionIds
          .map((id) => regionMap.get(id))
          .filter((r): r is NonNullable<typeof r> => Boolean(r));
        const minXPt = xs.length > 0 ? Math.min(...xs.map((r) => r.x * 72)) : 0;
        const maxXPt = xs.length > 0 ? Math.max(...xs.map((r) => (r.x + r.width) * 72)) : 595;
        const canonicalId = sec.continuationOf ?? sec.sectionId;
        const existingCtx = previousSections.find((p) => p.sectionId === canonicalId);
        if (existingCtx) {
          existingCtx.lastPageNumber = Math.max(existingCtx.lastPageNumber, sec.pageNumber);
        } else {
          previousSections.push({
            sectionId: canonicalId,
            sectionTitle: sec.sectionTitle,
            sectionType: sec.sectionType,
            track: sec.track,
            lastPageNumber: sec.pageNumber,
            parentSectionId: sec.parentSectionId,
            isGreenAnchored: Boolean(sec.isGreenAnchored),
            xRangePt: [minXPt, maxXPt],
          });
        }
      }

      onProgress?.({
        stage: 'llm_sectioning',
        stageLabel: 'LLM Section Reasoning',
        detail: `Batch halaman ${batchPages[0].pageNumber}-${batchPages[batchPages.length - 1].pageNumber} selesai.`,
        percent: 50 + Math.round(((startIdx + batchPages.length) / Math.max(1, totalPages)) * 4),
        pageCurrent: batchPages[batchPages.length - 1].pageNumber,
        pageTotal: totalPages,
      });
    }

    // Continuation Resolution
    onProgress?.({
      stage: 'continuation_resolve',
      stageLabel: 'Resolusi Kontinuasi Antar-Halaman',
      detail: 'Menggabungkan fragmen section lintas halaman dengan mempertahankan sectionId...',
      percent: 55,
      pageCurrent: totalPages,
      pageTotal: totalPages,
    });
    const resolved = resolveSectionContinuations(layoutModel.pages, batchResponses);

    // Deterministic Bounding Calculation
    onProgress?.({
      stage: 'section_bounds',
      stageLabel: 'Kalkulasi Bounding Box Deterministik',
      detail: 'Menghitung koordinat & fragmen halaman dari geometri PDF asli...',
      percent: 57,
      pageCurrent: totalPages,
      pageTotal: totalPages,
    });
    const sectionRecords = calculateDeterministicSectionBounds(
      layoutModel.pages,
      resolved,
      sectionConfig.ambiguityConfidenceThreshold
    );

    // Validation
    onProgress?.({
      stage: 'section_validation',
      stageLabel: 'Validasi Batas & Invarian Section',
      detail: 'Memverifikasi overlap, duplikasi, cakupan konten, & kebocoran header/footer...',
      percent: 59,
      pageCurrent: totalPages,
      pageTotal: totalPages,
    });
    const validation = validateSectionBounds(
      layoutModel.pages,
      sectionRecords,
      resolved.sharedHeaderRegionIds,
      resolved.sharedFooterRegionIds,
      resolved.brokenContinuations,
      sectionConfig.ambiguityConfidenceThreshold
    );

    const sectionedLayout = applySectionAssignmentsToLayout(
      layoutModel,
      sectionRecords,
      resolved.sharedHeaderRegionIds,
      resolved.sharedFooterRegionIds
    );

    // Multi-RDLC compilation
    const compiled = compileSectionedRdlcArtifacts({
      layout: sectionedLayout,
      sections: sectionRecords,
      sharedHeaderRegionIds: resolved.sharedHeaderRegionIds,
      sharedFooterRegionIds: resolved.sharedFooterRegionIds,
      schemaVersion,
      tablixBuilder,
      rdlcGenerator,
      vbGenerator,
      logger: this.logger,
    });

    // Visual PNG Overlay generation
    onProgress?.({
      stage: 'overlay_render',
      stageLabel: 'Render Overlay Visual Section',
      detail: 'Membuat overlay PNG berkode warna di atas PDF asli...',
      percent: 64,
      pageCurrent: totalPages,
      pageTotal: totalPages,
    });
    const pagePngs = pdfBytes.byteLength > 0 ? await visualDiff.rasterizePdf(pdfBytes, config.pdf.dpi) : [];
    const overlays = renderSectionOverlaysForPages(
      layoutModel.pages,
      pagePngs,
      sectionRecords,
      resolved.sharedHeaderRegionIds,
      resolved.sharedFooterRegionIds,
      validation
    );

    const providerMetadata = {
      mode: sectionConfig.mode,
      providerId: provider.providerId,
      modelId: provider.modelId,
      isMockProvider: provider.isMockProvider,
      liveLlmExecuted: !provider.isMockProvider,
      note: provider.isMockProvider
        ? 'Executed with DeterministicMockSectioningProvider (liveLlmExecuted=false). Configure host_bridge when a host runtime model bridge is available.'
        : 'Executed via explicit host runtime model bridge (liveLlmExecuted=true).',
      llmCallsExecuted: callsExecuted,
      maxCallsPerDocument: maxCalls,
      promptInjectionIndicatorsDetected: Array.from(promptInjectionIndicators),
    };

    const writtenFiles = writeOutputDir
      ? writeSectionedArtifactsToDisk({
          outputDir: writeOutputDir,
          documentName,
          schemaVersion,
          providerMetadata,
          compiled,
          sections: sectionRecords,
          validation,
          overlays,
          config,
        })
      : [];

    const result: SectioningPipelineResult = {
      enabled: true,
      documentName,
      schemaVersion,
      providerMetadata,
      sharedChrome: compiled.sharedChrome,
      sections: sectionRecords,
      generatedSections: compiled.generatedSections,
      validation,
      overlays,
      outputDir: writeOutputDir,
      writtenFiles,
    };

    return {
      sectionedLayout,
      result,
    };
  }
}
