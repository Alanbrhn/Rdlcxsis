import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { ReportGenAgent } from '../src/engine/agent/reportGenAgent.ts';
import { loadConfig } from '../src/engine/core/config.ts';
import { LayoutPage, SectionAssignmentRecord } from '../src/engine/core/types.ts';
import { createReportGenServices } from '../src/engine/mcp/mcpTools.ts';
import { resolveSectionContinuations } from '../src/engine/sectioning/continuationResolver.ts';
import {
  calculateDeterministicSectionBounds,
  validateSectionBounds,
} from '../src/engine/sectioning/sectionBoundingCalculator.ts';

async function buildComprehensiveSectioningFixturePdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const fontReg = await doc.embedFont(StandardFonts.Helvetica);
  const fontBold = await doc.embedFont(StandardFonts.HelveticaBold);

  const W = 595.28; // A4 width pt
  const H = 841.89; // A4 height pt
  const GREEN = rgb(0 / 255, 135 / 255, 85 / 255); // #008755
  const LIGHT_MINT = rgb(230 / 255, 245 / 255, 238 / 255); // non-header light row shade
  const DARK = rgb(15 / 255, 23 / 255, 42 / 255);
  const WHITE = rgb(1, 1, 1);
  const BORDER = rgb(203 / 255, 213 / 255, 225 / 255);

  const drawSharedChrome = (page: ReturnType<typeof doc.addPage>, pageNum: number, totalPages: number) => {
    // Shared Header (top 0..55pt)
    page.drawText('INSURANCE PRODUCT SUMMARY - OFFICIAL REPORT', {
      x: 36,
      y: H - 30,
      size: 9,
      font: fontBold,
      color: DARK,
    });
    page.drawLine({
      start: { x: 36, y: H - 40 },
      end: { x: W - 36, y: H - 40 },
      thickness: 0.75,
      color: BORDER,
    });

    // Shared Footer (bottom 24..50pt)
    page.drawLine({
      start: { x: 36, y: 46 },
      end: { x: W - 36, y: 46 },
      thickness: 0.75,
      color: BORDER,
    });
    page.drawText(`Confidential Product Disclosure | Page ${pageNum} of ${totalPages}`, {
      x: 36,
      y: 30,
      size: 8,
      font: fontReg,
      color: DARK,
    });
  };

  // ================= PAGE 1 =================
  // Demonstrates:
  // - Shared Header & Footer
  // - Parent Group Heading (large bold, non-green) above Side-by-Side green sections (Left & Right)
  // - Non-header small green icon dot inside left section (must NOT start new section)
  // - Full-width Table + Trailing Notes section starting on Page 1
  const p1 = doc.addPage([W, H]);
  drawSharedChrome(p1, 1, 2);

  // Parent Group Heading
  p1.drawText('GROUP A: POLICYHOLDER & PLAN DETAILS', {
    x: 36,
    y: H - 80,
    size: 13,
    font: fontBold,
    color: DARK,
  });

  // Side-by-side Section A (Left: x=36..282) & Section B (Right: x=312..559)
  p1.drawRectangle({ x: 36, y: H - 122, width: 246, height: 22, color: GREEN });
  p1.drawText('SECTION A: INSURED PROFILE', { x: 44, y: H - 115, size: 9.5, font: fontBold, color: WHITE });
  // Small green decorative bullet dot inside Section A (non-header green object)
  p1.drawRectangle({ x: 44, y: H - 144, width: 7, height: 7, color: GREEN });
  p1.drawText('Policyholder Name: Alex Tan', { x: 58, y: H - 145, size: 9, font: fontReg, color: DARK });
  p1.drawText('Policy Term: 10 Years', { x: 44, y: H - 163, size: 9, font: fontReg, color: DARK });
  p1.drawText('Currency: IDR', { x: 44, y: H - 181, size: 9, font: fontReg, color: DARK });

  p1.drawRectangle({ x: 312, y: H - 122, width: 247, height: 22, color: GREEN });
  p1.drawText('SECTION B: PREMIUM SUMMARY', { x: 320, y: H - 115, size: 9.5, font: fontBold, color: WHITE });
  p1.drawText('Annual Premium: 12,000,000', { x: 320, y: H - 145, size: 9, font: fontReg, color: DARK });
  p1.drawText('Payment Frequency: Annual', { x: 320, y: H - 163, size: 9, font: fontReg, color: DARK });
  p1.drawText('Sum Assured: 250,000,000', { x: 320, y: H - 181, size: 9, font: fontReg, color: DARK });

  // Full-width Section C: Schedule Table that continues onto Page 2
  p1.drawRectangle({ x: 36, y: H - 236, width: 523, height: 22, color: GREEN });
  p1.drawText('SECTION C: BENEFIT SCHEDULE (MULTI-PAGE)', { x: 44, y: H - 229, size: 9.5, font: fontBold, color: WHITE });

  // Table rows on Page 1 with light mint row shading (non-header green tint)
  const drawTableRow = (
    page: ReturnType<typeof doc.addPage>,
    yTopFromTop: number,
    c1: string,
    c2: string,
    c3: string,
    shaded: boolean
  ) => {
    const yBottomPdf = H - yTopFromTop - 22;
    if (shaded) {
      page.drawRectangle({ x: 36, y: yBottomPdf, width: 523, height: 22, color: LIGHT_MINT });
    }
    page.drawRectangle({
      x: 36,
      y: yBottomPdf,
      width: 523,
      height: 22,
      borderColor: BORDER,
      borderWidth: 0.75,
    });
    page.drawText(c1, { x: 44, y: yBottomPdf + 7, size: 8.5, font: fontReg, color: DARK });
    page.drawText(c2, { x: 210, y: yBottomPdf + 7, size: 8.5, font: fontReg, color: DARK });
    page.drawText(c3, { x: 430, y: yBottomPdf + 7, size: 8.5, font: fontReg, color: DARK });
  };

  drawTableRow(p1, 250, 'Policy Year', 'Guaranteed Benefit', 'Surrender Value', true);
  for (let r = 1; r <= 18; r++) {
    drawTableRow(
      p1,
      250 + r * 24,
      `Year ${r}`,
      `${(r * 1500000).toLocaleString('en-US')}`,
      `${(r * 1200000).toLocaleString('en-US')}`,
      r % 2 === 0
    );
  }

  // ================= PAGE 2 =================
  // Demonstrates:
  // - Continuation of Section C at top of Page 2 BEFORE any new green header
  // - New Section D (green header) mid-page with Table + Trailing Notes below table
  const p2 = doc.addPage([W, H]);
  drawSharedChrome(p2, 2, 2);

  // Continuation rows of Section C
  for (let r = 19; r <= 24; r++) {
    const rowIdx = r - 19;
    drawTableRow(
      p2,
      74 + rowIdx * 24,
      `Year ${r}`,
      `${(r * 1500000).toLocaleString('en-US')}`,
      `${(r * 1200000).toLocaleString('en-US')}`,
      r % 2 === 0
    );
  }

  // New Section D with Table + Trailing Notes
  p2.drawRectangle({ x: 36, y: H - 270, width: 523, height: 22, color: GREEN });
  p2.drawText('SECTION D: FEES & EXCLUSION NOTES', { x: 44, y: H - 263, size: 9.5, font: fontBold, color: WHITE });
  drawTableRow(p2, 284, 'Administration Fee', '25,000 / month', 'Deducted monthly', true);
  drawTableRow(p2, 308, 'Withdrawal Charge', '2.0% Year 1-3', '0% after Year 3', false);

  // Trailing explanatory notes belonging to Section D
  p2.drawText('Catatan: Biaya administrasi dapat berubah dengan pemberitahuan tertulis 30 hari sebelumnya.', {
    x: 36,
    y: H - 355,
    size: 8.5,
    font: fontReg,
    color: DARK,
  });
  p2.drawText('* Nilai tunai bersifat ilustratif dan tidak dijamin kecuali dinyatakan dalam polis.', {
    x: 36,
    y: H - 372,
    size: 8.5,
    font: fontReg,
    color: DARK,
  });

  return doc.save();
}

async function runSectioningTests() {
  console.log('=== PDF Sectioning Engine Functional & Invariant Verification ===');
  const config = loadConfig();
  const services = createReportGenServices(config, false);
  const agent = new ReportGenAgent(services);

  // 1. Test synthetic comprehensive fixture across all 10 scenarios + 7 bounding invariants
  const fixturePdf = await buildComprehensiveSectioningFixturePdf();
  const tmpOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rg-section-fixture-'));

  try {
    const progressStages = new Set<string>();
    const res = await agent.execute({
      documentName: 'SectioningFixture',
      pdfBytes: fixturePdf,
      schemaVersion: '2008',
      sectioning: {
        enabled: true,
        writeOutputDir: tmpOutDir,
      },
      onProgress: (ev) => {
        progressStages.add(ev.stage);
      },
    });

    assert.ok(res.sectioningResult, 'PipelineRunResult must attach sectioningResult when enabled');
    const sr = res.sectioningResult;

    // Verify expected progress stages fired
    for (const st of [
      'analyze_pdf',
      'llm_sectioning',
      'continuation_resolve',
      'section_bounds',
      'section_validation',
      'overlay_render',
    ]) {
      assert.ok(progressStages.has(st), `Expected pipeline progress stage "${st}" to fire`);
    }

    // Verify honest provider metadata
    assert.strictEqual(sr.providerMetadata.isMockProvider, true);
    assert.strictEqual(sr.providerMetadata.liveLlmExecuted, false);

    // Verify shared chrome separated cleanly & SharedHeaderFooter.rdlc generated & valid
    assert.ok(sr.sharedChrome.headerRegionIds.length >= 1, 'Must extract shared header regions');
    assert.ok(sr.sharedChrome.footerRegionIds.length >= 1, 'Must extract shared footer regions');
    assert.strictEqual(sr.sharedChrome.rdlcValidation.valid, true, 'SharedHeaderFooter.rdlc must validate cleanly');
    assert.strictEqual(sr.validation.chromeLeakRegionIds.length, 0, 'Zero shared chrome leakage into body sections');

    // Verify Parent Group Heading detected & linked
    const parentGroup = sr.sections.find((s) => s.sectionType === 'parent_group');
    assert.ok(parentGroup, 'Must detect parent_group heading');

    // Verify Side-by-side Left & Right sections isolated cleanly with zero overlap
    const leftSec = sr.sections.find((s) => s.sectionType === 'left_column');
    const rightSec = sr.sections.find((s) => s.sectionType === 'right_column');
    assert.ok(leftSec && rightSec, 'Must detect independent left_column and right_column sections');
    assert.ok(
      leftSec.sectionTitle.includes('SECTION A') && rightSec.sectionTitle.includes('SECTION B'),
      `Expected SECTION A on left and SECTION B on right, got "${leftSec.sectionTitle}" and "${rightSec.sectionTitle}"`
    );
    assert.strictEqual(leftSec.parentSectionId, parentGroup.sectionId, 'Left child section should reference parent group');
    assert.strictEqual(rightSec.parentSectionId, parentGroup.sectionId, 'Right child section should reference parent group');
    assert.strictEqual(sr.validation.overlapPairs.length, 0, `Zero section overlap allowed: ${JSON.stringify(sr.validation.overlapPairs)}`);

    // Verify Multi-page Section C continuation preserves original sectionId across page 1 -> page 2
    const multiPageSec = sr.sections.find((s) => s.sectionTitle.includes('SECTION C'));
    assert.ok(multiPageSec, 'Must detect SECTION C');
    assert.deepStrictEqual(
      multiPageSec.pageNumbers,
      [1, 2],
      `SECTION C must span pages [1, 2], got ${JSON.stringify(multiPageSec.pageNumbers)}`
    );
    assert.strictEqual(multiPageSec.pageFragments.length, 2, 'SECTION C must have 2 pageFragments');
    assert.strictEqual(multiPageSec.pageFragments[1].isContinuation, true, 'Page 2 fragment must be flagged isContinuation');

    // Verify Section D with table + trailing notes kept together
    const secD = sr.sections.find((s) => s.sectionTitle.includes('SECTION D'));
    assert.ok(secD, 'Must detect SECTION D');
    assert.strictEqual(secD.hasTrailingNotes, true, 'SECTION D must associate trailing notes below table');

    // Verify non-header green objects did not create extra bogus sections
    const bogusSections = sr.sections.filter((s) =>
      /Policyholder Name|Policy Year|Year \d+/i.test(s.sectionTitle)
    );
    assert.strictEqual(bogusSections.length, 0, 'Non-header green dots or light mint rows must NOT create sections');

    // Verify all 7 bounding invariants passed
    assert.strictEqual(sr.validation.valid, true, `Validation failed: ${JSON.stringify(sr.validation.issues)}`);
    assert.strictEqual(sr.validation.duplicateRegionIds.length, 0);
    assert.strictEqual(sr.validation.missingContentRegionIds.length, 0);
    assert.strictEqual(sr.validation.outOfBoundsRegionIds.length, 0);

    // Verify multi-RDLC files & overlays written on disk
    assert.ok(fs.existsSync(path.join(tmpOutDir, 'shared', 'SharedHeaderFooter.rdlc')));
    assert.ok(fs.existsSync(path.join(tmpOutDir, 'analysis', 'section-analysis.json')));
    assert.ok(fs.existsSync(path.join(tmpOutDir, 'analysis', 'section-assignments.json')));
    assert.ok(fs.existsSync(path.join(tmpOutDir, 'analysis', 'section-bounds.json')));
    assert.ok(fs.existsSync(path.join(tmpOutDir, 'analysis', 'section-validation.json')));
    assert.ok(fs.existsSync(path.join(tmpOutDir, 'preview', 'page-001-overlay.png')));
    assert.ok(fs.existsSync(path.join(tmpOutDir, 'preview', 'page-002-overlay.png')));
    for (const g of sr.generatedSections) {
      assert.strictEqual(
        g.rdlcValidation.valid,
        true,
        `Generated section RDLC ${g.fileName} must validate cleanly: ${JSON.stringify(g.rdlcValidation.errors)}`
      );
      assert.ok(fs.existsSync(path.join(tmpOutDir, g.relativePath)));
    }
    console.log(
      `[PASS] Synthetic multi-page fixture: ${sr.sections.length} sections, ${sr.generatedSections.length} section RDLCs + SharedHeaderFooter.rdlc, 0 validation errors`
    );

    // 2. Test SectionBoundingCalculator validation directly catches overlap, chrome leak, duplicate, & broken chain
    const mockPages: LayoutPage[] = res.layoutModel.pages;
    const p1Regions = mockPages[0].regions.filter((r) => r.bandKind !== 'Header' && r.bandKind !== 'Footer');
    const syntheticBrokenResolved = resolveSectionContinuations(mockPages, [
      {
        schemaVersion: '1.0',
        batchPageNumbers: [1],
        sharedHeaderRegionIds: sr.sharedChrome.headerRegionIds.filter((id) =>
          mockPages[0].regions.some((r) => r.id === id)
        ),
        sharedFooterRegionIds: sr.sharedChrome.footerRegionIds.filter((id) =>
          mockPages[0].regions.some((r) => r.id === id)
        ),
        ambiguousRegionIds: [],
        sections: [
          {
            sectionId: 'BAD_1',
            sectionTitle: 'Bad Section 1',
            sectionType: 'continuation',
            continuationOf: 'MISSING_SEC',
            track: 'full',
            headerRegionIds: [],
            memberRegionIds: p1Regions.slice(0, 3).map((r) => r.id),
            pageNumber: 1,
            confidence: 0.5,
            classificationEvidence: ['Test'],
          },
          {
            sectionId: 'BAD_2',
            sectionTitle: 'Bad Section 2',
            sectionType: 'full_width',
            track: 'full',
            headerRegionIds: [],
            memberRegionIds: p1Regions.slice(1, 5).map((r) => r.id), // overlaps & duplicates region
            pageNumber: 1,
            confidence: 0.9,
            classificationEvidence: ['Test'],
          },
        ],
      },
    ]);
    const badRecords: SectionAssignmentRecord[] = calculateDeterministicSectionBounds(
      [mockPages[0]],
      syntheticBrokenResolved,
      0.7
    );
    const badVal = validateSectionBounds(
      [mockPages[0]],
      badRecords,
      syntheticBrokenResolved.sharedHeaderRegionIds,
      syntheticBrokenResolved.sharedFooterRegionIds,
      syntheticBrokenResolved.brokenContinuations,
      0.7
    );
    assert.strictEqual(badVal.valid, false, 'Negative validation check must flag invalid overlapping/broken sections');
    assert.ok(badVal.duplicateRegionIds.length > 0, 'Must catch duplicate region assignments');
    assert.ok(badVal.overlapPairs.length > 0, 'Must catch overlapping sibling sections');
    assert.ok(badVal.missingContentRegionIds.length > 0, 'Must catch unassigned body regions');
    assert.ok(badVal.lowConfidenceSectionIds.includes('BAD_1'), 'Must flag low-confidence section');
    assert.ok(
      badVal.issues.some((i) => i.kind === 'BROKEN_CONTINUATION_CHAIN'),
      'Must flag broken continuation chain'
    );
    console.log('[PASS] Negative invariant validator checks (overlap, duplicate, unassigned, broken chain, low confidence) verified');
  } finally {
    fs.rmSync(tmpOutDir, { recursive: true, force: true });
  }

  // 3. Real multi-page PPRU PDF verification & artifact inspection output
  const realPdfPath = path.resolve(
    process.cwd(),
    'public',
    'assets',
    'aistudio',
    'Proteksi_Prima_Rencana_Utama_-_Ringkasan_Informasi_Produk_dan_Layanan_Versi_Umum_42008f5a.pdf'
  );
  if (fs.existsSync(realPdfPath)) {
    const ppruBytes = new Uint8Array(fs.readFileSync(realPdfPath));
    const ppruOutDir = path.resolve(process.cwd(), 'output', 'PPRU_Sectioned');
    fs.rmSync(ppruOutDir, { recursive: true, force: true });

    const rawPages = await services.pdfAnalyzer.analyzeBuffer(ppruBytes, 'PPRU_Sectioned');
    const reconstructedLayout = services.gridReconstructor.reconstruct(rawPages);
    const { result: sr } = await services.pdfSectioningEngine.execute({
      pdfBytes: ppruBytes,
      layoutModel: reconstructedLayout,
      documentName: 'PPRU_Sectioned',
      schemaVersion: '2008',
      config,
      logger: services.logger,
      tablixBuilder: services.tablixBuilder,
      rdlcGenerator: services.rdlcGenerator,
      vbGenerator: services.vbGenerator,
      visualDiff: services.visualDiff,
      writeOutputDir: ppruOutDir,
    });

    assert.ok(sr.sections.length >= 10, `Expected >= 10 sections in real PPRU PDF, got ${sr.sections.length}`);
    assert.strictEqual(sr.overlays.length, reconstructedLayout.document.pageCount, 'Overlays must cover every PDF page');
    assert.strictEqual(sr.sharedChrome.rdlcValidation.valid, true, 'PPRU SharedHeaderFooter.rdlc must validate cleanly');
    assert.strictEqual(sr.validation.chromeLeakRegionIds.length, 0, 'PPRU must have 0 shared chrome leaks');
    assert.strictEqual(sr.validation.duplicateRegionIds.length, 0, `PPRU must have 0 duplicate region assignments: ${JSON.stringify(sr.validation.duplicateRegionIds)}`);
    assert.strictEqual(sr.validation.missingContentRegionIds.length, 0, `PPRU must have 0 missing content regions: ${JSON.stringify(sr.validation.missingContentRegionIds.slice(0, 10))}`);
    assert.strictEqual(sr.validation.outOfBoundsRegionIds.length, 0, `PPRU must have 0 out-of-bounds regions: ${JSON.stringify(sr.validation.outOfBoundsRegionIds)}`);
    assert.strictEqual(sr.validation.overlapPairs.length, 0, `PPRU must have 0 sibling section overlaps: ${JSON.stringify(sr.validation.overlapPairs.slice(0, 10))}`);
    assert.strictEqual(sr.validation.valid, true, `PPRU section validation must pass: ${JSON.stringify(sr.validation.issues.slice(0, 10))}`);

    for (const g of sr.generatedSections) {
      assert.strictEqual(
        g.rdlcValidation.valid,
        true,
        `PPRU generated section RDLC ${g.fileName} must validate cleanly: ${JSON.stringify(g.rdlcValidation.errors)}`
      );
    }

    // Verify key multi-page continuations & side-by-side structures matching PPRU layout
    const biayaSec = sr.sections.find((s) => s.sectionTitle === 'BIAYA');
    const danaSec = sr.sections.find((s) => s.sectionTitle === 'PILIHAN DANA INVESTASI');
    assert.ok(biayaSec && biayaSec.pageNumbers.includes(4) && biayaSec.pageNumbers.includes(5), 'BIAYA must continue across pages 4-5');
    assert.ok(danaSec && danaSec.pageNumbers.includes(4) && danaSec.pageNumbers.includes(5), 'PILIHAN DANA INVESTASI must continue across pages 4-5');

    const simulasiSec = sr.sections.find((s) => /SIMULASI/i.test(s.sectionTitle));
    assert.ok(
      simulasiSec && simulasiSec.pageNumbers.includes(7) && simulasiSec.pageNumbers.includes(8) && simulasiSec.pageNumbers.includes(9),
      `SIMULASI must span pages [7, 8, 9], got ${JSON.stringify(simulasiSec?.pageNumbers)}`
    );

    const kinerjaSec = sr.sections.find((s) => /KINERJA HISTORIS/i.test(s.sectionTitle));
    assert.ok(
      kinerjaSec && kinerjaSec.pageNumbers.includes(11) && kinerjaSec.pageNumbers.includes(12),
      `KINERJA HISTORIS must span pages [11, 12], got ${JSON.stringify(kinerjaSec?.pageNumbers)}`
    );

    const page6Sections = sr.sections.filter((s) => s.pageNumbers.includes(6));
    assert.strictEqual(
      page6Sections.length,
      3,
      `Page 6 must have exactly 3 sections (parent_group + left_column + right_column), got ${JSON.stringify(page6Sections.map((s) => s.sectionTitle))}`
    );
    assert.ok(
      page6Sections.some((s) => s.sectionType === 'parent_group' && /PERSYARATAN DAN TATA CARA/i.test(s.sectionTitle)) &&
        page6Sections.some((s) => s.sectionType === 'left_column' && /PENGAJUAN ASURANSI/i.test(s.sectionTitle)) &&
        page6Sections.some((s) => s.sectionType === 'right_column' && /PENGADUAN KELUHAN/i.test(s.sectionTitle)),
      `Page 6 sections mismatch: ${JSON.stringify(page6Sections.map((s) => ({ title: s.sectionTitle, type: s.sectionType })))}`
    );

    const infoTambahanSec = sr.sections.find((s) => /INFORMASI TAMBAHAN/i.test(s.sectionTitle));
    assert.deepStrictEqual(
      infoTambahanSec?.pageNumbers,
      [13, 14, 15, 16, 17],
      `INFORMASI TAMBAHAN must span pages [13..17] without absorbing Page 18, got ${JSON.stringify(infoTambahanSec?.pageNumbers)}`
    );

    const penafianSec = sr.sections.find((s) => /PENAFIAN\/DISCLAIMER/i.test(s.sectionTitle));
    assert.ok(
      penafianSec && penafianSec.pageNumbers.length === 1 && penafianSec.pageNumbers[0] === 18,
      `PENAFIAN/DISCLAIMER must be detected cleanly on Page 18, got ${JSON.stringify(penafianSec?.pageNumbers)}`
    );

    console.log(
      `[PASS] Real PPRU PDF (${reconstructedLayout.document.pageCount} pages): sections=${sr.sections.length}, generatedRDLCs=${sr.generatedSections.length}, overlaps=${sr.validation.overlapPairs.length}, duplicates=${sr.validation.duplicateRegionIds.length}, missing=${sr.validation.missingContentRegionIds.length}, artifacts=${ppruOutDir}`
    );
  }

  console.log('=== ALL SECTIONING ENGINE TESTS PASSED ===');
}

runSectioningTests().catch((err) => {
  console.error('SECTIONING TEST FAILED:', err);
  process.exit(1);
});
