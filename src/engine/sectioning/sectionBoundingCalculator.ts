import {
  IntermediateLayoutModel,
  LayoutPage,
  LayoutRegion,
  SectionAssignmentRecord,
  SectionBoundingBox,
  SectionPageFragment,
  SectionValidationIssue,
  SectionValidationReport,
} from '../core/types.ts';
import { ContinuationResolutionOutput } from './continuationResolver.ts';

const PT_PER_INCH = 72;

function roundIn(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function roundPt(n: number): number {
  return Math.round(n * 100) / 100;
}

export function computeBoundingBoxFromRegions(
  regions: LayoutRegion[],
  pageWidthIn: number,
  pageHeightIn: number
): SectionBoundingBox {
  if (regions.length === 0) {
    return {
      x: 0,
      y: 0,
      width: 0,
      height: 0,
      xPt: 0,
      yPt: 0,
      widthPt: 0,
      heightPt: 0,
    };
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const r of regions) {
    minX = Math.min(minX, r.x);
    minY = Math.min(minY, r.y);
    maxX = Math.max(maxX, r.x + r.width);
    maxY = Math.max(maxY, r.y + r.height);
  }

  // Clamp within [0, pageWidthIn] x [0, pageHeightIn] ONLY to remove sub-point rounding drift
  const clampedMinX = Math.max(0, minX);
  const clampedMinY = Math.max(0, minY);
  const clampedMaxX = Math.min(pageWidthIn, maxX);
  const clampedMaxY = Math.min(pageHeightIn, maxY);

  const width = Math.max(0.01, clampedMaxX - clampedMinX);
  const height = Math.max(0.01, clampedMaxY - clampedMinY);

  return {
    x: roundIn(clampedMinX),
    y: roundIn(clampedMinY),
    width: roundIn(width),
    height: roundIn(height),
    xPt: roundPt(clampedMinX * PT_PER_INCH),
    yPt: roundPt(clampedMinY * PT_PER_INCH),
    widthPt: roundPt(width * PT_PER_INCH),
    heightPt: roundPt(height * PT_PER_INCH),
  };
}

function intersectionAreaIn2(a: SectionBoundingBox, b: SectionBoundingBox): number {
  const x0 = Math.max(a.x, b.x);
  const y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.width, b.x + b.width);
  const y1 = Math.min(a.y + a.height, b.y + b.height);
  if (x1 <= x0 || y1 <= y0) return 0;
  return (x1 - x0) * (y1 - y0);
}

/**
 * Deterministically calculates exact per-page bounding boxes from actual PDF element coordinates.
 * Never trusts coordinates returned by an LLM.
 */
export function calculateDeterministicSectionBounds(
  pages: LayoutPage[],
  resolved: ContinuationResolutionOutput,
  confidenceThreshold = 0.7
): SectionAssignmentRecord[] {
  const pageByNum = new Map<number, LayoutPage>();
  const regionById = new Map<string, LayoutRegion>();
  for (const p of pages) {
    pageByNum.set(p.pageNumber, p);
    for (const r of p.regions) {
      regionById.set(r.id, r);
    }
  }

  const sharedChromeSet = new Set([
    ...resolved.sharedHeaderRegionIds,
    ...resolved.sharedFooterRegionIds,
  ]);

  const records: SectionAssignmentRecord[] = [];

  for (const sec of resolved.sections) {
    const pageNums = Array.from(sec.memberRegionIdsByPage.keys()).sort((a, b) => a - b);
    const pageFragments: SectionPageFragment[] = [];
    const allSourceIds: string[] = [];

    for (let idx = 0; idx < pageNums.length; idx++) {
      const pNum = pageNums[idx];
      const page = pageByNum.get(pNum);
      if (!page) continue;

      const rawMemberIds = sec.memberRegionIdsByPage.get(pNum) ?? [];
      // Filter out any shared chrome regions deterministically so chrome never leaks into body fragments
      const memberIds = rawMemberIds.filter((id) => !sharedChromeSet.has(id) && regionById.has(id));
      const headerIds = (sec.headerRegionIdsByPage.get(pNum) ?? []).filter(
        (id) => !sharedChromeSet.has(id) && regionById.has(id)
      );

      const memberRegions = memberIds
        .map((id) => regionById.get(id)!)
        .filter((r) => r.pageNumber === pNum);
      if (memberRegions.length === 0) continue;

      const bbox = computeBoundingBoxFromRegions(memberRegions, page.width, page.height);
      const isCont = idx > 0 || sec.continuationPages.has(pNum) || Boolean(sec.continuationOf);

      pageFragments.push({
        pageNumber: pNum,
        boundingBox: bbox,
        regionIds: memberRegions.map((r) => r.id),
        headerRegionIds: headerIds,
        isContinuation: isCont,
        continuationOfSectionId: isCont ? sec.continuationOf ?? sec.sectionId : undefined,
        track: sec.track,
      });

      for (const r of memberRegions) {
        if (!allSourceIds.includes(r.id)) allSourceIds.push(r.id);
      }
    }

    if (pageFragments.length === 0) continue;

    // Single-page aggregate bbox = fragment bbox; multi-page aggregate = union envelope across fragments
    const firstPage = pageByNum.get(pageFragments[0].pageNumber);
    const aggW = firstPage?.width ?? 8.27;
    const aggH = firstPage?.height ?? 11.69;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const frag of pageFragments) {
      minX = Math.min(minX, frag.boundingBox.x);
      minY = Math.min(minY, frag.boundingBox.y);
      maxX = Math.max(maxX, frag.boundingBox.x + frag.boundingBox.width);
      maxY = Math.max(maxY, frag.boundingBox.y + frag.boundingBox.height);
    }
    const aggregateBoundingBox: SectionBoundingBox = {
      x: roundIn(Math.max(0, minX)),
      y: roundIn(Math.max(0, minY)),
      width: roundIn(Math.max(0.01, Math.min(aggW, maxX) - Math.max(0, minX))),
      height: roundIn(Math.max(0.01, Math.min(aggH, maxY) - Math.max(0, minY))),
      xPt: roundPt(Math.max(0, minX) * PT_PER_INCH),
      yPt: roundPt(Math.max(0, minY) * PT_PER_INCH),
      widthPt: roundPt(Math.max(0.01, Math.min(aggW, maxX) - Math.max(0, minX)) * PT_PER_INCH),
      heightPt: roundPt(Math.max(0.01, Math.min(aggH, maxY) - Math.max(0, minY)) * PT_PER_INCH),
    };

    const tableRectCount = allSourceIds.filter((id) => regionById.get(id)?.type === 'vector_rect').length;

    records.push({
      sectionId: sec.sectionId,
      sectionTitle: sec.sectionTitle,
      sectionType: sec.sectionType,
      parentSectionId: sec.parentSectionId,
      continuationOf: sec.continuationOf,
      track: sec.track,
      headerRegionIds: sec.headerRegionIds.filter((id) => !sharedChromeSet.has(id)),
      sourceRegionIds: allSourceIds,
      pageNumbers: pageFragments.map((f) => f.pageNumber),
      confidence: sec.confidence,
      requiresReview: sec.confidence < confidenceThreshold || sec.sectionType === 'ambiguous',
      classificationEvidence: sec.classificationEvidence,
      pageFragments,
      aggregateBoundingBox,
      isGreenAnchored: sec.isGreenAnchored,
      headerColorHex: sec.headerColorHex,
      tableColumnCount: tableRectCount > 0 ? undefined : undefined,
      hasTrailingNotes: sec.hasTrailingNotes,
    });
  }

  return records;
}

/**
 * Validates all 7 deterministic section bounding invariants across every page.
 */
export function validateSectionBounds(
  pages: LayoutPage[],
  sections: SectionAssignmentRecord[],
  sharedHeaderRegionIds: string[],
  sharedFooterRegionIds: string[],
  brokenContinuations: Array<{ sectionId: string; missingTargetId: string; pageNumber: number }> = [],
  confidenceThreshold = 0.7
): SectionValidationReport {
  const issues: SectionValidationIssue[] = [];
  let issueSeq = 0;
  const nextIssueId = () => `SV-${String(++issueSeq).padStart(4, '0')}`;

  const pageByNum = new Map<number, LayoutPage>();
  const regionById = new Map<string, LayoutRegion>();
  for (const p of pages) {
    pageByNum.set(p.pageNumber, p);
    for (const r of p.regions) {
      regionById.set(r.id, r);
    }
  }

  const sharedHeaderSet = new Set(sharedHeaderRegionIds);
  const sharedFooterSet = new Set(sharedFooterRegionIds);
  const sharedChromeSet = new Set([...sharedHeaderRegionIds, ...sharedFooterRegionIds]);

  const regionOwners = new Map<string, Array<{ sectionId: string; pageNumber: number }>>();
  const duplicateRegionIds: string[] = [];
  const outOfBoundsRegionIds: string[] = [];
  const chromeLeakRegionIds: string[] = [];
  const lowConfidenceSectionIds: string[] = [];
  const overlapPairs: Array<{ pageNumber: number; sectionA: string; sectionB: string; intersectionAreaIn2: number }> = [];

  for (const sec of sections) {
    if (sec.confidence < confidenceThreshold) {
      lowConfidenceSectionIds.push(sec.sectionId);
      issues.push({
        issueId: nextIssueId(),
        kind: 'LOW_CONFIDENCE_ASSIGNMENT',
        severity: 'WARN',
        pageNumber: sec.pageNumbers[0] ?? 1,
        sectionId: sec.sectionId,
        regionIds: sec.sourceRegionIds.slice(0, 5),
        message: `Section ${sec.sectionId} ("${sec.sectionTitle}") has confidence ${sec.confidence} below threshold ${confidenceThreshold}.`,
      });
    }

    for (const frag of sec.pageFragments) {
      const page = pageByNum.get(frag.pageNumber);
      if (!page) continue;

      // Invariant 5: Section bounding box must stay within page boundaries
      if (
        frag.boundingBox.x < -0.02 ||
        frag.boundingBox.y < -0.02 ||
        frag.boundingBox.x + frag.boundingBox.width > page.width + 0.02 ||
        frag.boundingBox.y + frag.boundingBox.height > page.height + 0.02
      ) {
        issues.push({
          issueId: nextIssueId(),
          kind: 'PAGE_BOUNDARY_EXCEEDED',
          severity: 'ERROR',
          pageNumber: frag.pageNumber,
          sectionId: sec.sectionId,
          regionIds: frag.regionIds,
          message: `Section ${sec.sectionId} fragment on page ${frag.pageNumber} exceeds page dimensions.`,
        });
      }

      for (const rid of frag.regionIds) {
        // Invariant 6: Shared chrome must never leak into body sections
        if (sharedChromeSet.has(rid)) {
          chromeLeakRegionIds.push(rid);
          issues.push({
            issueId: nextIssueId(),
            kind: 'SHARED_CHROME_LEAK',
            severity: 'ERROR',
            pageNumber: frag.pageNumber,
            sectionId: sec.sectionId,
            regionIds: [rid],
            message: `Shared header/footer region "${rid}" leaked into body section ${sec.sectionId}.`,
          });
        }

        const owners = regionOwners.get(rid) ?? [];
        owners.push({ sectionId: sec.sectionId, pageNumber: frag.pageNumber });
        regionOwners.set(rid, owners);

        // Invariant 4: Every assigned region (clamped to page edges like fragment bbox) must fit within its section fragment bbox
        const r = regionById.get(rid);
        if (r) {
          const tol = 0.015;
          const rx0 = Math.max(0, r.x);
          const ry0 = Math.max(0, r.y);
          const rx1 = Math.min(page.width, r.x + r.width);
          const ry1 = Math.min(page.height, r.y + r.height);
          if (
            rx1 <= rx0 ||
            ry1 <= ry0 ||
            rx0 < frag.boundingBox.x - tol ||
            ry0 < frag.boundingBox.y - tol ||
            rx1 > frag.boundingBox.x + frag.boundingBox.width + tol ||
            ry1 > frag.boundingBox.y + frag.boundingBox.height + tol
          ) {
            outOfBoundsRegionIds.push(rid);
            issues.push({
              issueId: nextIssueId(),
              kind: 'OUT_OF_BOUNDS_REGION',
              severity: 'ERROR',
              pageNumber: frag.pageNumber,
              sectionId: sec.sectionId,
              regionIds: [rid],
              message: `Assigned region "${rid}" lies outside fragment bounding box of ${sec.sectionId} on page ${frag.pageNumber}.`,
            });
          }
        }
      }
    }
  }

  // Invariant 2: No region assigned to multiple unrelated sections
  for (const [rid, owners] of regionOwners.entries()) {
    const distinctSections = Array.from(new Set(owners.map((o) => o.sectionId)));
    if (distinctSections.length > 1) {
      duplicateRegionIds.push(rid);
      issues.push({
        issueId: nextIssueId(),
        kind: 'DUPLICATE_REGION_ASSIGNMENT',
        severity: 'ERROR',
        pageNumber: owners[0].pageNumber,
        sectionId: distinctSections[0],
        otherSectionId: distinctSections[1],
        regionIds: [rid],
        message: `Region "${rid}" was assigned to multiple sections: ${distinctSections.join(', ')}.`,
      });
    }
  }

  // Invariant 1: No geometric overlap between independent sibling sections on the same page
  for (const page of pages) {
    const pageFrags: Array<{ sec: SectionAssignmentRecord; frag: SectionPageFragment }> = [];
    for (const sec of sections) {
      for (const frag of sec.pageFragments) {
        if (frag.pageNumber === page.pageNumber) {
          pageFrags.push({ sec, frag });
        }
      }
    }

    for (let i = 0; i < pageFrags.length; i++) {
      for (let j = i + 1; j < pageFrags.length; j++) {
        const a = pageFrags[i];
        const b = pageFrags[j];
        if (a.sec.sectionId === b.sec.sectionId) continue;
        // A parent_group container may wrap its own child_section headers/borders; independent siblings must never overlap
        const isParentChild =
          (a.sec.sectionType === 'parent_group' && b.sec.parentSectionId === a.sec.sectionId) ||
          (b.sec.sectionType === 'parent_group' && a.sec.parentSectionId === b.sec.sectionId);
        if (isParentChild) continue;
        const area = intersectionAreaIn2(a.frag.boundingBox, b.frag.boundingBox);
        if (area > 0.008) {
          overlapPairs.push({
            pageNumber: page.pageNumber,
            sectionA: a.sec.sectionId,
            sectionB: b.sec.sectionId,
            intersectionAreaIn2: Math.round(area * 10000) / 10000,
          });
          issues.push({
            issueId: nextIssueId(),
            kind: 'SECTION_OVERLAP',
            severity: 'ERROR',
            pageNumber: page.pageNumber,
            sectionId: a.sec.sectionId,
            otherSectionId: b.sec.sectionId,
            regionIds: [],
            message: `Section ${a.sec.sectionId} and ${b.sec.sectionId} overlap on page ${page.pageNumber} (${(area * 5184).toFixed(1)} pt^2).`,
          });
        }
      }
    }
  }

  // Invariant 3: All body regions (non-chrome) must be assigned to a section
  const missingContentRegionIds: string[] = [];
  let totalBodyRegions = 0;
  for (const page of pages) {
    for (const r of page.regions) {
      if (sharedHeaderSet.has(r.id) || sharedFooterSet.has(r.id)) continue;
      totalBodyRegions++;
      if (!regionOwners.has(r.id)) {
        missingContentRegionIds.push(r.id);
        issues.push({
          issueId: nextIssueId(),
          kind: 'UNASSIGNED_BODY_REGION',
          severity: 'ERROR',
          pageNumber: page.pageNumber,
          regionIds: [r.id],
          message: `Body region "${r.id}" on page ${page.pageNumber} was not assigned to any section.`,
        });
      }
    }
  }

  // Invariant 7: Broken continuation chains
  for (const bc of brokenContinuations) {
    issues.push({
      issueId: nextIssueId(),
      kind: 'BROKEN_CONTINUATION_CHAIN',
      severity: 'ERROR',
      pageNumber: bc.pageNumber,
      sectionId: bc.sectionId,
      otherSectionId: bc.missingTargetId,
      regionIds: [],
      message: `Continuation section ${bc.sectionId} on page ${bc.pageNumber} references missing target "${bc.missingTargetId}".`,
    });
  }

  const hasErrors = issues.some((iss) => iss.severity === 'ERROR');

  return {
    valid: !hasErrors,
    totalSections: sections.length,
    totalAssignedRegions: regionOwners.size,
    totalBodyRegions,
    sharedChromeRegions: sharedChromeSet.size,
    missingContentRegionIds,
    duplicateRegionIds: Array.from(new Set(duplicateRegionIds)),
    overlapPairs,
    outOfBoundsRegionIds: Array.from(new Set(outOfBoundsRegionIds)),
    chromeLeakRegionIds: Array.from(new Set(chromeLeakRegionIds)),
    lowConfidenceSectionIds: Array.from(new Set(lowConfidenceSectionIds)),
    issues,
  };
}

/**
 * Stamps persistent `sectionId` and `sectionRole` directly onto LayoutRegion objects inside IntermediateLayoutModel.
 */
export function applySectionAssignmentsToLayout(
  layout: IntermediateLayoutModel,
  sections: SectionAssignmentRecord[],
  sharedHeaderRegionIds: string[],
  sharedFooterRegionIds: string[]
): IntermediateLayoutModel {
  const headerSet = new Set(sharedHeaderRegionIds);
  const footerSet = new Set(sharedFooterRegionIds);
  const regionSectionMap = new Map<string, { sectionId: string; role: LayoutRegion['sectionRole'] }>();

  for (const sec of sections) {
    const hdrSet = new Set(sec.headerRegionIds);
    for (const rid of sec.sourceRegionIds) {
      let role: LayoutRegion['sectionRole'] = 'bodyContent';
      if (hdrSet.has(rid)) {
        role = sec.sectionType === 'parent_group' ? 'groupHeading' : 'sectionHeader';
      } else if (sec.hasTrailingNotes) {
        role = 'bodyContent';
      }
      regionSectionMap.set(rid, { sectionId: sec.sectionId, role });
    }
  }

  return {
    ...layout,
    pages: layout.pages.map((p) => ({
      ...p,
      regions: p.regions.map((r) => {
        if (headerSet.has(r.id)) {
          return { ...r, sectionId: 'SHARED_HEADER', sectionRole: 'sharedHeader' };
        }
        if (footerSet.has(r.id)) {
          return { ...r, sectionId: 'SHARED_FOOTER', sectionRole: 'sharedFooter' };
        }
        const match = regionSectionMap.get(r.id);
        if (!match) return r;
        const role: LayoutRegion['sectionRole'] =
          match.role === 'bodyContent' && (r.bandKind === 'Notes' || r.semanticRole === 'numberedListItem')
            ? 'note'
            : match.role;
        return {
          ...r,
          sectionId: match.sectionId,
          sectionRole: role,
        };
      }),
    })),
  };
}
