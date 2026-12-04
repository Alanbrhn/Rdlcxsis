import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { ReportGenConfig, resolveSafeSubpath } from '../core/config.ts';
import {
  BandKind,
  GeneratedSectionRdlcArtifact,
  IntermediateLayoutModel,
  LayoutPage,
  LayoutRegion,
  SectionAssignmentRecord,
  SectionOverlayPageArtifact,
  SectionValidationReport,
  StructuredLogger,
} from '../core/types.ts';
import { RdlcGenerator } from '../rdlc/rdlcGenerator.ts';
import { RdlcValidator } from '../rdlc/rdlcValidator.ts';
import { TablixBuilder } from '../rdlc/tablixBuilder.ts';
import { VbGenerator } from '../vb/vbGenerator.ts';

function slugifyTitle(raw: string, fallback: string): string {
  const cleaned = raw
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 36);
  return cleaned || fallback;
}

function sha256Hex(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf-8').digest('hex');
}

function normalizeBodyBandKind(bk: BandKind): BandKind {
  if (bk === 'Header' || bk === 'Footer') return 'Detail';
  return bk;
}

export interface CompiledSectionedRdlcArtifacts {
  sharedChrome: {
    headerRegionIds: string[];
    footerRegionIds: string[];
    rdlcFileName: string;
    rdlcRelativePath: string;
    rdlcXml: string;
    rdlcSha256: string;
    rdlcValidation: ReturnType<RdlcValidator['validate']>;
  };
  generatedSections: GeneratedSectionRdlcArtifact[];
}

export function compileSectionedRdlcArtifacts(options: {
  layout: IntermediateLayoutModel;
  sections: SectionAssignmentRecord[];
  sharedHeaderRegionIds: string[];
  sharedFooterRegionIds: string[];
  schemaVersion: '2008' | '2016';
  tablixBuilder: TablixBuilder;
  rdlcGenerator: RdlcGenerator;
  vbGenerator: VbGenerator;
  logger: StructuredLogger;
}): CompiledSectionedRdlcArtifacts {
  const {
    layout,
    sections,
    sharedHeaderRegionIds,
    sharedFooterRegionIds,
    schemaVersion,
    tablixBuilder,
    rdlcGenerator,
    vbGenerator,
    logger,
  } = options;
  const is2008 = schemaVersion === '2008';
  const validator = new RdlcValidator(logger);

  const regionById = new Map<string, LayoutRegion>();
  for (const p of layout.pages) {
    for (const r of p.regions) {
      regionById.set(r.id, r);
    }
  }

  // 1. Build canonical SharedHeaderFooter.rdlc ONCE from shared chrome regions
  const headerRegionsRaw = sharedHeaderRegionIds
    .map((id) => regionById.get(id))
    .filter((r): r is LayoutRegion => Boolean(r));
  const footerRegionsRaw = sharedFooterRegionIds
    .map((id) => regionById.get(id))
    .filter((r): r is LayoutRegion => Boolean(r));

  const firstHeaderPage = headerRegionsRaw[0]?.pageNumber ?? 1;
  const firstFooterPage = footerRegionsRaw[0]?.pageNumber ?? 1;
  const canonicalHeaders = headerRegionsRaw
    .filter((r) => r.pageNumber === firstHeaderPage)
    .map((r) => ({ ...r, pageNumber: 1, bandKind: 'Header' as const }));
  const canonicalFooters = footerRegionsRaw
    .filter((r) => r.pageNumber === firstFooterPage)
    .map((r) => ({ ...r, pageNumber: 1, bandKind: 'Footer' as const }));

  const bodyPlaceholderRegion: LayoutRegion = {
    id: 'shared_chrome_body_slot',
    pageNumber: 1,
    type: 'text',
    x: 0.3,
    y: Math.min(layout.document.pageHeight * 0.45, 2.0),
    width: Math.max(2.0, layout.document.pageWidth - 0.6),
    height: 0.22,
    text: 'Shared Header/Footer Body Slot',
    style: {
      fontFamily: 'Arial',
      fontSizePt: 8,
      bold: false,
      italic: true,
      color: '#64748B',
      textAlign: 'Left',
      verticalAlign: 'Top',
      paddingPt: { top: 2, right: 2, bottom: 2, left: 2 },
    },
    semanticRole: 'paragraph',
    confidence: 1,
    bandKind: 'Detail',
    isAmbiguous: false,
    sourceObjectRefs: ['shared_chrome_body_slot'],
  };

  const sharedLayout: IntermediateLayoutModel = {
    document: {
      ...layout.document,
      name: `${layout.document.name}_SharedHeaderFooter`,
      pageCount: 1,
    },
    pages: [
      {
        pageNumber: 1,
        width: layout.document.pageWidth,
        height: layout.document.pageHeight,
        rawObjectCount: canonicalHeaders.length + canonicalFooters.length + 1,
        regions: [...canonicalHeaders, bodyPlaceholderRegion, ...canonicalFooters],
        bands: [],
      },
    ],
  };

  const sharedDef = tablixBuilder.buildReportDefinition(sharedLayout, undefined, { schemaVersion });
  const sharedVb = vbGenerator.generate(sharedDef);
  const sharedXml = rdlcGenerator.generate(sharedDef, sharedVb.embeddedRdlcCode, { schemaVersion });
  const sharedValidation = validator.validate(sharedXml, { requireRdlc2008: is2008 });

  // 2. Build one valid RDLC per persistent logical section (excluding shared chrome)
  const pageByNum = new Map<number, LayoutPage>();
  for (const p of layout.pages) {
    pageByNum.set(p.pageNumber, p);
  }

  const generatedSections: GeneratedSectionRdlcArtifact[] = [];
  const usedFileNames = new Set<string>();

  for (const sec of sections) {
    const scopedPages: LayoutPage[] = [];
    for (let idx = 0; idx < sec.pageFragments.length; idx++) {
      const frag = sec.pageFragments[idx];
      const srcPage = pageByNum.get(frag.pageNumber);
      if (!srcPage) continue;

      const fragRegions = frag.regionIds
        .map((id) => regionById.get(id))
        .filter((r): r is LayoutRegion => Boolean(r))
        .map((r) => ({
          ...r,
          pageNumber: idx + 1,
          bandKind: normalizeBodyBandKind(r.bandKind),
          sectionId: sec.sectionId,
        }));

      if (fragRegions.length === 0) continue;

      const bx = frag.boundingBox;
      const scopedPrims = (srcPage.vectorPrimitives ?? []).filter(
        (vp) =>
          vp.x + vp.width >= bx.x - 0.05 &&
          vp.x <= bx.x + bx.width + 0.05 &&
          vp.y + vp.height >= bx.y - 0.05 &&
          vp.y <= bx.y + bx.height + 0.05
      );

      scopedPages.push({
        pageNumber: idx + 1,
        width: srcPage.width,
        height: srcPage.height,
        rawObjectCount: fragRegions.length,
        regions: fragRegions,
        bands: [],
        vectorPrimitives: scopedPrims,
      });
    }

    if (scopedPages.length === 0) continue;

    const slug = slugifyTitle(sec.sectionTitle, sec.sectionId);
    let baseName = `Section_${sec.sectionId}_${slug}`;
    if (usedFileNames.has(baseName)) {
      baseName = `${baseName}_${generatedSections.length + 1}`;
    }
    usedFileNames.add(baseName);
    const fileName = `${baseName}.rdlc`;

    const scopedLayout: IntermediateLayoutModel = {
      document: {
        ...layout.document,
        name: baseName,
        pageCount: scopedPages.length,
      },
      pages: scopedPages,
    };

    const secDef = tablixBuilder.buildReportDefinition(scopedLayout, undefined, { schemaVersion });
    const secVb = vbGenerator.generate(secDef);
    const secXml = rdlcGenerator.generate(secDef, secVb.embeddedRdlcCode, { schemaVersion });
    const secVal = validator.validate(secXml, { requireRdlc2008: is2008 });

    generatedSections.push({
      sectionId: sec.sectionId,
      sectionTitle: sec.sectionTitle,
      sectionType: sec.sectionType,
      parentSectionId: sec.parentSectionId,
      pageNumbers: sec.pageNumbers,
      fileName,
      relativePath: `sections/${fileName}`,
      rdlcXml: secXml,
      rdlcSha256: sha256Hex(secXml),
      rdlcValidation: secVal,
      reportDefinition: secDef,
    });
  }

  return {
    sharedChrome: {
      headerRegionIds: sharedHeaderRegionIds,
      footerRegionIds: sharedFooterRegionIds,
      rdlcFileName: 'SharedHeaderFooter.rdlc',
      rdlcRelativePath: 'shared/SharedHeaderFooter.rdlc',
      rdlcXml: sharedXml,
      rdlcSha256: sha256Hex(sharedXml),
      rdlcValidation: sharedValidation,
    },
    generatedSections,
  };
}

export function writeSectionedArtifactsToDisk(options: {
  outputDir: string;
  documentName: string;
  schemaVersion: '2008' | '2016';
  providerMetadata: Record<string, unknown>;
  compiled: CompiledSectionedRdlcArtifacts;
  sections: SectionAssignmentRecord[];
  validation: SectionValidationReport;
  overlays: SectionOverlayPageArtifact[];
  config: ReportGenConfig;
}): string[] {
  const {
    outputDir,
    documentName,
    schemaVersion,
    providerMetadata,
    compiled,
    sections,
    validation,
    overlays,
  } = options;

  const baseResolved = path.resolve(outputDir);
  fs.mkdirSync(baseResolved, { recursive: true });
  const written: string[] = [];

  const writeSafeText = (relPath: string, content: string) => {
    const abs = resolveSafeSubpath(baseResolved, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf-8');
    written.push(abs);
  };

  const writeSafeBuffer = (relPath: string, buf: Buffer) => {
    const abs = resolveSafeSubpath(baseResolved, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, buf);
    written.push(abs);
  };

  // 1. SharedHeaderFooter.rdlc
  writeSafeText(compiled.sharedChrome.rdlcRelativePath, compiled.sharedChrome.rdlcXml);

  // 2. Per-section RDLC files
  for (const sec of compiled.generatedSections) {
    writeSafeText(sec.relativePath, sec.rdlcXml);
  }

  // 3. Analysis JSON artifacts
  writeSafeText(
    'analysis/section-analysis.json',
    JSON.stringify(
      {
        schemaVersion: '1.0',
        generatedAt: new Date().toISOString(),
        documentName,
        rdlcSchemaVersion: schemaVersion,
        providerMetadata,
        sharedChrome: {
          rdlcRelativePath: compiled.sharedChrome.rdlcRelativePath,
          rdlcSha256: compiled.sharedChrome.rdlcSha256,
          rdlcValid: compiled.sharedChrome.rdlcValidation.valid,
          headerRegionIds: compiled.sharedChrome.headerRegionIds,
          footerRegionIds: compiled.sharedChrome.footerRegionIds,
        },
        sectionCount: sections.length,
        generatedSectionRdlcCount: compiled.generatedSections.length,
        sections: sections.map((s) => ({
          sectionId: s.sectionId,
          sectionTitle: s.sectionTitle,
          sectionType: s.sectionType,
          parentSectionId: s.parentSectionId,
          continuationOf: s.continuationOf,
          track: s.track,
          pageNumbers: s.pageNumbers,
          confidence: s.confidence,
          requiresReview: s.requiresReview,
          classificationEvidence: s.classificationEvidence,
          isGreenAnchored: s.isGreenAnchored,
        })),
      },
      null,
      2
    )
  );

  writeSafeText(
    'analysis/section-assignments.json',
    JSON.stringify(
      {
        schemaVersion: '1.0',
        documentName,
        sharedHeaderRegionIds: compiled.sharedChrome.headerRegionIds,
        sharedFooterRegionIds: compiled.sharedChrome.footerRegionIds,
        assignments: sections.map((s) => ({
          sectionId: s.sectionId,
          sectionTitle: s.sectionTitle,
          sectionType: s.sectionType,
          parentSectionId: s.parentSectionId,
          continuationOf: s.continuationOf,
          track: s.track,
          headerRegionIds: s.headerRegionIds,
          sourceRegionIds: s.sourceRegionIds,
          pageNumbers: s.pageNumbers,
        })),
      },
      null,
      2
    )
  );

  writeSafeText(
    'analysis/section-bounds.json',
    JSON.stringify(
      {
        schemaVersion: '1.0',
        documentName,
        bounds: sections.map((s) => ({
          sectionId: s.sectionId,
          sectionTitle: s.sectionTitle,
          aggregateBoundingBox: s.aggregateBoundingBox,
          pageFragments: s.pageFragments,
        })),
      },
      null,
      2
    )
  );

  writeSafeText('analysis/section-validation.json', JSON.stringify(validation, null, 2));

  // 4. Visual PNG overlays
  for (const ov of overlays) {
    writeSafeBuffer(ov.relativePath, Buffer.from(ov.pngBase64, 'base64'));
  }

  return written;
}
