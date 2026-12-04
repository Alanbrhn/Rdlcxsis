import {
  LayoutPage,
  LayoutRegion,
  LlmSectioningBatchResponse,
  LlmSectioningProposalItem,
  SectionTrack,
  SectionType,
} from '../core/types.ts';

export interface ResolvedLogicalSection {
  sectionId: string;
  sectionTitle: string;
  sectionType: SectionType;
  parentSectionId?: string;
  continuationOf?: string;
  track: SectionTrack;
  isGreenAnchored: boolean;
  headerColorHex?: string;
  hasTrailingNotes?: boolean;
  confidence: number;
  classificationEvidence: string[];
  headerRegionIds: string[];
  memberRegionIdsByPage: Map<number, string[]>;
  headerRegionIdsByPage: Map<number, string[]>;
  continuationPages: Set<number>;
  brokenContinuationTarget?: string;
}

export interface ContinuationResolutionOutput {
  sharedHeaderRegionIds: string[];
  sharedFooterRegionIds: string[];
  ambiguousRegionIds: string[];
  sections: ResolvedLogicalSection[];
  brokenContinuations: Array<{ sectionId: string; missingTargetId: string; pageNumber: number }>;
}

/**
 * Merges multi-batch LLM section proposals into persistent logical sections across PDF pages,
 * preserving original sectionId on continuations and resolving track-consistent cross-page links.
 */
export function resolveSectionContinuations(
  pages: LayoutPage[],
  batchResponses: LlmSectioningBatchResponse[]
): ContinuationResolutionOutput {
  const regionById = new Map<string, LayoutRegion>();
  for (const p of pages) {
    for (const r of p.regions) {
      regionById.set(r.id, r);
    }
  }

  const sharedHeaderSet = new Set<string>();
  const sharedFooterSet = new Set<string>();
  const ambiguousSet = new Set<string>();
  const rawItems: LlmSectioningProposalItem[] = [];

  for (const resp of batchResponses) {
    resp.sharedHeaderRegionIds.forEach((id) => sharedHeaderSet.add(id));
    resp.sharedFooterRegionIds.forEach((id) => sharedFooterSet.add(id));
    resp.ambiguousRegionIds.forEach((id) => ambiguousSet.add(id));
    rawItems.push(...resp.sections);
  }

  // Sort items deterministically by pageNumber, then earliest Y position of member/header regions
  const minYForItem = (item: LlmSectioningProposalItem): number => {
    const ids = [...item.headerRegionIds, ...item.memberRegionIds];
    let minY = Infinity;
    for (const id of ids) {
      const r = regionById.get(id);
      if (r) minY = Math.min(minY, r.y);
    }
    return Number.isFinite(minY) ? minY : 0;
  };
  const minXForItem = (item: LlmSectioningProposalItem): number => {
    const ids = [...item.headerRegionIds, ...item.memberRegionIds];
    let minX = Infinity;
    for (const id of ids) {
      const r = regionById.get(id);
      if (r) minX = Math.min(minX, r.x);
    }
    return Number.isFinite(minX) ? minX : 0;
  };

  rawItems.sort((a, b) => {
    if (a.pageNumber !== b.pageNumber) return a.pageNumber - b.pageNumber;
    const ay = minYForItem(a);
    const by = minYForItem(b);
    if (Math.abs(ay - by) > 0.12) return ay - by;
    return minXForItem(a) - minXForItem(b);
  });

  const resolvedMap = new Map<string, ResolvedLogicalSection>();
  const orderedIds: string[] = [];
  const brokenContinuations: Array<{ sectionId: string; missingTargetId: string; pageNumber: number }> = [];

  // Track last active section per track on each page to bridge cross-batch continuations cleanly
  const lastSectionByPageAndTrack = new Map<string, ResolvedLogicalSection>();

  for (const item of rawItems) {
    let targetId = item.continuationOf || item.sectionId;
    let isCont = item.sectionType === 'continuation' || Boolean(item.continuationOf);

    // If batch boundary omitted continuationOf on a continuation item, match previous page + same track
    if (isCont && !resolvedMap.has(targetId) && item.pageNumber > 1) {
      const prevTrackKey = `${item.pageNumber - 1}:${item.track}`;
      const prevFullKey = `${item.pageNumber - 1}:full`;
      const candidate =
        lastSectionByPageAndTrack.get(prevTrackKey) ?? lastSectionByPageAndTrack.get(prevFullKey);
      if (candidate) {
        targetId = candidate.sectionId;
      }
    }

    if (item.continuationOf && !resolvedMap.has(item.continuationOf)) {
      // Explicit continuation pointing to unknown sectionId
      brokenContinuations.push({
        sectionId: item.sectionId,
        missingTargetId: item.continuationOf,
        pageNumber: item.pageNumber,
      });
    }

    const existing = resolvedMap.get(targetId);
    if (existing) {
      // Merge into existing persistent section
      const pageMembers = existing.memberRegionIdsByPage.get(item.pageNumber) ?? [];
      for (const rid of item.memberRegionIds) {
        if (!pageMembers.includes(rid)) pageMembers.push(rid);
      }
      existing.memberRegionIdsByPage.set(item.pageNumber, pageMembers);

      const pageHeaders = existing.headerRegionIdsByPage.get(item.pageNumber) ?? [];
      for (const hid of item.headerRegionIds) {
        if (!pageHeaders.includes(hid)) pageHeaders.push(hid);
        if (!existing.headerRegionIds.includes(hid)) existing.headerRegionIds.push(hid);
      }
      if (pageHeaders.length > 0) {
        existing.headerRegionIdsByPage.set(item.pageNumber, pageHeaders);
      }

      if (!existing.memberRegionIdsByPage.has(item.pageNumber) || existing.memberRegionIdsByPage.size > 1) {
        existing.continuationPages.add(item.pageNumber);
      } else if (isCont) {
        existing.continuationPages.add(item.pageNumber);
      }

      existing.confidence = Math.round(((existing.confidence + item.confidence) / 2) * 1000) / 1000;
      for (const ev of item.classificationEvidence) {
        if (!existing.classificationEvidence.includes(ev)) {
          existing.classificationEvidence.push(ev);
        }
      }
      if (item.hasTrailingNotes) existing.hasTrailingNotes = true;
      lastSectionByPageAndTrack.set(`${item.pageNumber}:${existing.track}`, existing);
    } else {
      const canonicalId = item.sectionId;
      const memberMap = new Map<number, string[]>();
      memberMap.set(item.pageNumber, Array.from(new Set(item.memberRegionIds)));

      const headerMap = new Map<number, string[]>();
      if (item.headerRegionIds.length > 0) {
        headerMap.set(item.pageNumber, Array.from(new Set(item.headerRegionIds)));
      }

      const sec: ResolvedLogicalSection = {
        sectionId: canonicalId,
        sectionTitle: item.sectionTitle,
        sectionType: item.sectionType,
        parentSectionId: item.parentSectionId,
        continuationOf: item.continuationOf,
        track: item.track,
        isGreenAnchored: Boolean(item.isGreenAnchored),
        headerColorHex: item.headerColorHex,
        hasTrailingNotes: item.hasTrailingNotes,
        confidence: item.confidence,
        classificationEvidence: [...item.classificationEvidence],
        headerRegionIds: Array.from(new Set(item.headerRegionIds)),
        memberRegionIdsByPage: memberMap,
        headerRegionIdsByPage: headerMap,
        continuationPages: new Set<number>(isCont ? [item.pageNumber] : []),
        brokenContinuationTarget:
          item.continuationOf && !resolvedMap.has(item.continuationOf) ? item.continuationOf : undefined,
      };
      resolvedMap.set(canonicalId, sec);
      orderedIds.push(canonicalId);
      lastSectionByPageAndTrack.set(`${item.pageNumber}:${sec.track}`, sec);
    }
  }

  return {
    sharedHeaderRegionIds: Array.from(sharedHeaderSet),
    sharedFooterRegionIds: Array.from(sharedFooterSet),
    ambiguousRegionIds: Array.from(ambiguousSet),
    sections: orderedIds.map((id) => resolvedMap.get(id)!),
    brokenContinuations,
  };
}
