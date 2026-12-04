export interface FrontendLogEntry {
  timestamp: string;
  level: 'INFO' | 'WARN' | 'ERROR';
  stage: string;
  message: string;
  data?: Record<string, unknown>;
}

export type VectorPrimitiveKind = 'HLine' | 'VLine' | 'FillBanner' | 'RowFillBand';

export interface FrontendVectorPrimitive {
  id: string;
  kind: VectorPrimitiveKind;
  x: number;
  y: number;
  width: number;
  height: number;
  xPt: number;
  yPt: number;
  widthPt: number;
  heightPt: number;
  colorHex?: string;
  source: 'rle' | 'vector' | 'merged';
}

export type SolverStrategy =
  | 'PLANAR_GRID_SOLVER'
  | 'KEY_VALUE_SUBGRID_FLATTENER'
  | 'DUAL_TRACK_STREAM_SOLVER'
  | 'INDENTATION_CLAUSE_SOLVER'
  | 'HLINE_OPERATOR_EQUATION_SOLVER'
  | 'DENSITY_TRANSITION_SPLITTER';

export interface ContainerGeometricSignature {
  internalVLineCount: number;
  shadedRowBandCount: number;
  hasEmbeddedSubGrid: boolean;
  indentationLevels: number;
  operatorColumnCount: number;
  columnDensityDrop: boolean;
}

export interface FrontendLayoutRegion {
  id: string;
  pageNumber: number;
  type: string;
  x: number;
  y: number;
  width: number;
  height: number;
  text?: string;
  semanticRole: string;
  confidence: number;
  bandKind: string;
  isAmbiguous: boolean;
  ambiguityReason?: string;
  preferImageFallback?: boolean;
  linkedField?: string;
}

export interface FrontendBand {
  id: string;
  pageNumber: number;
  name: string;
  bandKind: string;
  x: number;
  y: number;
  width: number;
  height: number;
  columnWidths: number[];
  rowHeights: number[];
  isRepeatingDetail: boolean;
  cells: Array<{
    row: number;
    col: number;
    rowSpan: number;
    colSpan: number;
    primaryRegionId?: string;
    isMerged: boolean;
  }>;
}

export interface FrontendLayoutPage {
  pageNumber: number;
  width: number;
  height: number;
  rawObjectCount: number;
  regions: FrontendLayoutRegion[];
  bands: FrontendBand[];
  vectorPrimitives?: FrontendVectorPrimitive[];
  rasterPreviewBase64?: string;
}

export interface FrontendTablixRegion {
  id: string;
  name: string;
  pageNumber: number;
  sourcePageIndex?: number;
  bandKind: string;
  containerKey?: string;
  solverStrategy?: SolverStrategy;
  geometricSignature?: ContainerGeometricSignature;
  topIn: number;
  leftIn: number;
  widthIn: number;
  heightIn: number;
  isRepeatingDetail: boolean;
  columnWidthsIn: number[];
  rows: Array<{
    heightIn: number;
    isDetailRow: boolean;
    pageBreakBefore?: boolean;
    cells: Array<{
      colIndex: number;
      rowIndex: number;
      colSpan: number;
      rowSpan: number;
      skipBecauseMerged: boolean;
      content: {
        kind: string;
        name: string;
        value?: string;
        isExpression?: boolean;
        tablix?: FrontendTablixRegion;
        textboxes?: Array<{ name: string; text?: string }>;
        images?: Array<{ name: string }>;
      };
    }>;
  }>;
}

export interface CompilerWeights {
  baselineYTolPt: number;
  justifyGapRatio: number;
  markerGapRatio: number;
  spaceGapRatio: number;
  bannerLuminanceMax: number;
  fullWidthBannerRatio: number;
  minCenterGutterPt: number;
  hDividerMinWidthRatio: number;
  xClusterTolPt: number;
  yRowClusterTolPt: number;
  paragraphLeadingRatio: number;
  leftAnchorTolPt: number;
  charWidthFactor: number;
  lineHeightMultiplier: number;
  cellPadVerticalPt: number;
  cellPadHorizontalPt: number;
  sectionGapPt: number;
}

export const DEFAULT_FRONTEND_WEIGHTS: CompilerWeights = {
  baselineYTolPt: 1.5,
  justifyGapRatio: 1.8,
  markerGapRatio: 0.35,
  spaceGapRatio: 0.18,
  bannerLuminanceMax: 242,
  fullWidthBannerRatio: 0.7,
  minCenterGutterPt: 6,
  hDividerMinWidthRatio: 0.85,
  xClusterTolPt: 4,
  yRowClusterTolPt: 3.5,
  paragraphLeadingRatio: 1.65,
  leftAnchorTolPt: 5,
  charWidthFactor: 0.5,
  lineHeightMultiplier: 1.4,
  cellPadVerticalPt: 4,
  cellPadHorizontalPt: 4,
  sectionGapPt: 6,
};

export interface ContainerStrategyOverride {
  containerKey: string;
  pageNumber: number;
  strategy: SolverStrategy;
  xRangePt?: [number, number];
  yRangePt?: [number, number];
  reason?: string;
}

export type PageSpilloverCause =
  | 'NARROW_COLUMN_WRAP'
  | 'OVER_SPLIT_ROWS'
  | 'EXCESS_ROW_HEIGHT';

export interface PageParityDiagnostic {
  pageNumber: number;
  tablixName: string;
  containerKey?: string;
  cause: PageSpilloverCause;
  detail: string;
  renderedPageSpan?: number;
  compiledHeightPt?: number;
  availableBodyHeightPt?: number;
  repaired?: boolean;
}

export interface PageDensityOverride {
  pageNumber: number;
  cellPadVerticalPt?: number;
  lineHeightMultiplier?: number;
  minRowHeightPt?: number;
  sectionGapPt?: number;
  mergeOverSplitRows?: boolean;
  extendTrailingColSpan?: boolean;
}

export interface CalibrationConstraints {
  forbidColumnSplits: Array<{
    pageNumber: number;
    xMinPt: number;
    xMaxPt: number;
    yMinPt: number;
    yMaxPt: number;
  }>;
  forceTablixSplitsY: Array<{ pageNumber: number; yPt: number }>;
  forceRowSplitsY: Array<{ pageNumber: number; yPt: number }>;
  strategyOverrides?: ContainerStrategyOverride[];
  pageOverrides?: PageDensityOverride[];
  splitTwinSubTables?: Array<{
    pageNumber: number;
    yMinPt: number;
    yMaxPt: number;
    gutterXPt: number;
  }>;
  forceUnifiedTableBands?: Array<{
    pageNumber: number;
    yMinPt: number;
    yMaxPt: number;
  }>;
}

export interface CalibrationLossBreakdown {
  totalLoss: number;
  overlapCount: number;
  clippedRowCount: number;
  slicedTextCount: number;
  columnBleedCount: number;
  rowOverlapCount: number;
  pageSpilloverCount?: number;
  meanDeltaY: number;
  meanLineCountDelta: number;
  pixelDiffRatio: number;
  validationErrorsCount: number;
  pageParityDiagnostics?: PageParityDiagnostic[];
}

export interface CalibrationRoundTrace {
  round: number;
  totalLoss: number;
  jointLoss: number;
  deltaLoss: number;
  overlapCount: number;
  clippedRowCount: number;
  slicedTextCount: number;
  meanDeltaY: number;
  meanLineCountDelta: number;
  pixelDiffRatio: number;
  switchedStrategies?: ContainerStrategyOverride[];
  actionSummary: string;
}

export interface CalibrationRunSummary {
  converged: boolean;
  iterationsRun: number;
  initialLoss: number;
  finalLoss: number;
  initialJointLoss: number;
  finalJointLoss: number;
  weights: CompilerWeights;
  constraints: CalibrationConstraints;
  lossBreakdown: CalibrationLossBreakdown;
  rounds: CalibrationRoundTrace[];
}

export interface PinnedCalibrationDoc {
  id: string;
  documentName: string;
  pinnedAt: string;
  pageCount: number;
  lastLoss: number;
  layoutModel: FrontendPipelineResult['layoutModel'];
}

export interface CalibrationCheckpoint {
  version: number;
  updatedAt: string;
  weights: CompilerWeights;
  constraints: CalibrationConstraints;
  pinnedCorpus: Array<{
    id: string;
    documentName: string;
    pinnedAt: string;
    pageCount: number;
    lastLoss: number;
  }>;
}

export type MismatchCategory =
  | 'Missing Content'
  | 'Extra Content'
  | 'Position Shift'
  | 'Size Difference'
  | 'Text Difference'
  | 'Font Difference'
  | 'Alignment Difference'
  | 'Wrapping Difference'
  | 'Clipping'
  | 'Border Difference'
  | 'Color Difference'
  | 'Image Difference'
  | 'Spacing Difference'
  | 'Unknown';

export type MismatchSeverity = 'high' | 'medium' | 'low';

export type ClassificationBasis =
  | 'exact_measurement'
  | 'heuristic'
  | 'insufficient_evidence';

export interface BoundsRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FontMetaInfo {
  fontFamily: string;
  fontName?: string;
  fontSizePt: number;
  isBold: boolean;
  isItalic: boolean;
}

export interface RootCauseHint {
  observedDifference: string;
  suggestedArea: string;
  basis: ClassificationBasis;
  linkedStage?: string;
  linkedElement?: string;
}

export interface MismatchRegion {
  regionId: string;
  pageNumber: number;
  bounds: BoundsRect;
  boundsPt: BoundsRect;
  boundsNormalized: BoundsRect;
  mismatchedPixels: number;
  regionArea: number;
  mismatchDensity: number;
  percentOfPageMismatches: number;
  severity: MismatchSeverity;
  category: MismatchCategory;
  secondaryCategories: MismatchCategory[];
  classificationBasis: ClassificationBasis;
  evidenceSummary: string[];
  linkedTextDiffIds: string[];
  linkedGeometryDiffIds: string[];
  investigationHints: RootCauseHint[];
}

export interface TextDifferenceRecord {
  diffId: string;
  pageNumber: number;
  type:
    | 'MISSING_CONTENT'
    | 'EXTRA_CONTENT'
    | 'TEXT_DIFFERENCE'
    | 'POSITION_SHIFT'
    | 'FONT_DIFFERENCE'
    | 'WRAPPING_DIFFERENCE'
    | 'ALIGNMENT_DIFFERENCE'
    | 'SIZE_DIFFERENCE';
  category: MismatchCategory;
  classificationBasis: ClassificationBasis;
  originalText: string | null;
  generatedText: string | null;
  originalBounds: BoundsRect | null;
  generatedBounds: BoundsRect | null;
  originalBoundsPx: BoundsRect | null;
  generatedBoundsPx: BoundsRect | null;
  originalFont?: FontMetaInfo | null;
  generatedFont?: FontMetaInfo | null;
  deltaPt?: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
  originalLineCount?: number;
  generatedLineCount?: number;
  textSimilarity?: number;
  detail: string;
}

export interface GeometryDifferenceRecord {
  diffId: string;
  pageNumber: number;
  elementType: 'TEXT' | 'IMAGE' | 'BORDER' | 'LINE_OR_FILL';
  label?: string;
  originalBounds: BoundsRect;
  generatedBounds: BoundsRect;
  originalBoundsPx: BoundsRect;
  generatedBoundsPx: BoundsRect;
  delta: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
  deltaPx: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
  iou: number;
  relativeDisplacementPt: number;
  alignmentChange?: string;
  category: MismatchCategory;
  classificationBasis: ClassificationBasis;
}

export interface ComparisonDiagnosticsSummary {
  totalRegions: number;
  highSeverityCount: number;
  mediumSeverityCount: number;
  lowSeverityCount: number;
  missingContentCount: number;
  extraContentCount: number;
  positionShiftCount: number;
  textDifferenceCount: number;
  fontDifferenceCount: number;
  wrappingDifferenceCount: number;
  alignmentDifferenceCount: number;
  sizeDifferenceCount: number;
  borderDifferenceCount: number;
  imageDifferenceCount: number;
  colorDifferenceCount: number;
  spacingDifferenceCount: number;
  clippingWarningsCount: number;
  unknownCount: number;
}

export interface ComparisonDiagnosticsBundle {
  schemaVersion: string;
  sessionId: string;
  runId?: string;
  timestamp: string;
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
  summary: ComparisonDiagnosticsSummary & {
    overallSimilarity: number;
    overallParityPercent: number;
    meanAbsoluteError: number;
    sourcePageCount: number;
    generatedPageCount: number;
    totalMismatchedPixels: number;
    totalPixels: number;
  };
  pageMetrics: Array<{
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
    regionCount: number;
    textDifferenceCount: number;
    geometryDifferenceCount: number;
  }>;
  regions: MismatchRegion[];
  textDifferences: Array<{
    pageNumber: number;
    differences: TextDifferenceRecord[];
  }>;
  geometryDifferences: Array<{
    pageNumber: number;
    differences: GeometryDifferenceRecord[];
  }>;
  rootCauseHints: RootCauseHint[];
  pipelineContext?: {
    rdlcSchemaVersion?: '2008' | '2016';
    rdlcSha256?: string;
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
  };
}

export interface FrontendPipelineResult {
  runId: string;
  documentName: string;
  layoutModel: {
    document: {
      name: string;
      pageCount: number;
      pageWidth: number;
      pageHeight: number;
      unit: string;
      extractedAt: string;
    };
    pages: FrontendLayoutPage[];
  };
  existingPattern?: {
    sourceFiles: string[];
    dataSourceName: string;
    dataSetName: string;
    fields: string[];
    parameters: string[];
    vbClassName?: string;
    vbNamespace?: string;
    vbFunctions: Array<{ name: string; signature: string; bodyPreview: string }>;
    conventions: string[];
  };
  rdlcSha256?: string;
  rdlcSchemaVersion?: '2008' | '2016';
  conversionMetrics?: {
    textboxes: number;
    tablixes: number;
    nestedTablixes?: number;
    layer0Pages: number;
    glyphFallbacks: number;
    deduplicatedFakeBold: number;
    parameters: number;
    sectionsCount?: number;
    dualColumnSections?: number;
    printOnFirstPage?: boolean;
    nativeHeaderPresent?: boolean;
    nativeFooterPresent?: boolean;
    collisionsCount?: number;
    clippedRowsCount?: number;
    renderedPageCount?: number;
    sourcePageCount?: number;
    pageSpilloverCount?: number;
    pageParityDiagnostics?: PageParityDiagnostic[];
  };
  reportDefinition: {
    reportName: string;
    dataSourceName: string;
    dataSetName: string;
    pageWidthIn: number;
    pageHeightIn: number;
    marginsIn?: { top: number; right: number; bottom: number; left: number };
    fields: Array<{ name: string; dataType: string; sampleValue: string | number; isCalculated: boolean }>;
    parameters: Array<{ name: string; dataType: string; prompt: string; defaultValue?: string; matchedPattern?: string; pageNumber?: number }>;
    calculations: Array<{ functionName: string; targetField: string; expressionSummary: string }>;
    tablixRegions: FrontendTablixRegion[];
    bodyTablixes?: FrontendTablixRegion[];
    hierarchy?: {
      mode: 'v3-full-tablix-single-rdlc' | 'v2-hierarchical-single-rdlc';
      pageHeader?: {
        heightIn: number;
        printOnFirstPage: boolean;
        printOnLastPage: boolean;
        assetCount: number;
        textLabels: string[];
      };
      pageFooter?: {
        heightIn: number;
        printOnFirstPage: boolean;
        printOnLastPage: boolean;
        assetCount: number;
        textLabels: string[];
      };
      sections: Array<{
        name: string;
        slug: string;
        pageNumber: number;
        pageBreakStart: boolean;
        topIn: number;
        leftIn: number;
        widthIn: number;
        heightIn: number;
        layoutType:
          | 'Single-Column'
          | 'Dual-Column'
          | 'Multi-Column'
          | 'Tablix'
          | 'Clause-List'
          | 'Hybrid-Callout';
        containerKey?: string;
        solverStrategy?: SolverStrategy;
        geometricSignature?: ContainerGeometricSignature;
        rowCount?: number;
        colCount?: number;
        hasNestedTablixes?: boolean;
        columnCount?: number;
        hasHeaderBand: boolean;
        hasLeftColumn: boolean;
        hasRightColumn: boolean;
        hasFooterBand: boolean;
        childItemCount: number;
      }>;
    };
    bodySections?: Array<{
      name: string;
      leftIn: number;
      topIn: number;
      widthIn: number;
      heightIn: number;
      pageNumber?: number;
      role?: string;
      children?: {
        rectangles: Array<{
          name: string;
          leftIn: number;
          topIn: number;
          widthIn: number;
          heightIn: number;
          role?: string;
        }>;
      };
    }>;
  };
  rdlcXml: string;
  vbCode: string;
  dummyJson: Record<string, unknown>;
  rdlcValidation: {
    valid: boolean;
    checkedRules: number;
    errors: Array<{ ruleId: string; severity: string; message: string; location?: string }>;
    warnings: Array<{ ruleId: string; severity: string; message: string; location?: string }>;
  };
  logicTests: {
    status: 'PASS' | 'FAIL' | 'SKIPPED';
    total: number;
    passed: number;
    failed: number;
    ambiguousOracleWarnings: string[];
    cases: Array<{
      scenario: string;
      functionName: string;
      inputs: Record<string, number | string>;
      expected: number;
      actual: number;
      tolerance: number;
      passed: boolean;
      error?: string;
    }>;
  };
  renderStatus: {
    executed: boolean;
    engine: string;
    status: string;
    message: string;
  };
  visualDiff?: {
    available: boolean;
    sessionId?: string;
    originalFilename?: string;
    generatedFilename?: string;
    dpi?: number;
    threshold?: number;
    targetSimilarity: number;
    overallSimilarity: number;
    overallParityPercent?: number;
    meanAbsoluteError?: number;
    note: string;
    diagnosticsSummary?: ComparisonDiagnosticsSummary;
    pages: Array<{
      page: number;
      similarity: number;
      parityPercent?: number;
      meanAbsoluteError?: number;
      mismatchPixels: number;
      totalPixels: number;
      imageWidth?: number;
      imageHeight?: number;
      pageWidthPt?: number;
      pageHeightPt?: number;
      rotationDeg?: number;
      filteredNoisePixels?: number;
      diffImageBase64?: string;
      originalImageBase64?: string;
      comparedImageBase64?: string;
      overlayImageBase64?: string;
      regionsImageBase64?: string;
      regions?: MismatchRegion[];
    }>;
  };
  logs: FrontendLogEntry[];
  finalized: boolean;
  agentIterations: number;
  calibrationSummary?: CalibrationRunSummary;
  sectioningResult?: FrontendSectioningResult;
}

export interface FrontendSectioningResult {
  enabled: boolean;
  documentName: string;
  schemaVersion: '2008' | '2016';
  providerMetadata: {
    mode: string;
    providerId: string;
    modelId: string;
    isMockProvider: boolean;
    liveLlmExecuted: boolean;
    note: string;
  };
  sharedChrome: {
    headerRegionIds: string[];
    footerRegionIds: string[];
    rdlcFileName: string;
    rdlcRelativePath: string;
    rdlcXml: string;
    rdlcSha256: string;
    rdlcValidation: {
      valid: boolean;
      checkedRules: number;
      errors: Array<{ ruleId: string; severity: string; message: string; location?: string }>;
      warnings: Array<{ ruleId: string; severity: string; message: string; location?: string }>;
    };
  };
  sections: Array<{
    sectionId: string;
    sectionTitle: string;
    sectionType: string;
    parentSectionId?: string;
    track: string;
    pageNumbers: number[];
    confidence: number;
    isGreenAnchored?: boolean;
  }>;
  generatedSections: Array<{
    sectionId: string;
    sectionTitle: string;
    sectionType: string;
    parentSectionId?: string;
    pageNumbers: number[];
    fileName: string;
    relativePath: string;
    rdlcXml: string;
    rdlcSha256: string;
    rdlcValidation: {
      valid: boolean;
      checkedRules: number;
      errors: Array<{ ruleId: string; severity: string; message: string; location?: string }>;
      warnings: Array<{ ruleId: string; severity: string; message: string; location?: string }>;
    };
  }>;
  validation: {
    valid: boolean;
    totalSections: number;
    totalAssignedRegions: number;
    totalBodyRegions: number;
    sharedChromeRegions: number;
    missingContentRegionIds: string[];
    duplicateRegionIds: string[];
    overlapPairs: Array<{ pageNumber: number; sectionA: string; sectionB: string; intersectionAreaIn2: number }>;
    outOfBoundsRegionIds: string[];
    chromeLeakRegionIds: string[];
    issues: Array<{ issueId: string; kind: string; severity: string; pageNumber: number; message: string }>;
  };
}

export interface MlTrainingEpoch {
  epoch: number;
  ssimParityPercent: number;
  boxIouPercent: number;
  sourcePageCount: number;
  renderedPageCount: number;
  overlapCount: number;
  clippedRowCount: number;
  loss: number;
  action: string;
}

export interface MlEngineStatus {
  available: boolean;
  installedPackages: Record<string, boolean>;
  missingPackages: string[];
  checkpointPath?: string;
  checkpointExists: boolean;
  historyCount?: number;
  recentHistory?: MlTrainingEpoch[];
  error?: string;
}

export interface MlRunSummary {
  mode: string;
  converged: boolean;
  continualAdapted?: boolean;
  checkpointLoaded?: boolean;
  targetSsim: number;
  bestSsim: number;
  bestLoss: number;
  epochsRun: number;
  epochs: MlTrainingEpoch[];
  ocrEngine?: string;
  pipelineResult?: FrontendPipelineResult;
}

export type PipelineStageId =
  | 'queued'
  | 'analyze_pdf'
  | 'reconstruct_grid'
  | 'llm_sectioning'
  | 'section_bounds'
  | 'continuation_resolve'
  | 'section_validation'
  | 'parity_calibration'
  | 'compile_artifacts'
  | 'overlay_render'
  | 'logic_tests'
  | 'render_pdf'
  | 'visual_diff'
  | 'final_gate'
  | 'completed'
  | 'failed';

export interface PipelineStageState {
  id: PipelineStageId;
  label: string;
  status: 'pending' | 'active' | 'done' | 'failed';
}

export interface FrontendPipelineJobStatus {
  jobId: string;
  documentName: string;
  status: 'queued' | 'running' | 'completed' | 'failed';
  percent: number;
  stage: PipelineStageId;
  stageLabel: string;
  detail: string;
  pageCurrent?: number;
  pageTotal?: number;
  startedAt: number;
  updatedAt: number;
  elapsedMs: number;
  estimatedRemainingMs: number | null;
  estimatedTotalMs: number | null;
  stages: PipelineStageState[];
  result?: FrontendPipelineResult;
  error?: string;
}


