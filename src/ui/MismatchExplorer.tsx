import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  FileCode2,
  FileSpreadsheet,
  FileText,
  Search,
  ZoomIn,
} from 'lucide-react';
import {
  BoundsRect,
  ComparisonDiagnosticsBundle,
  MismatchRegion,
  MismatchSeverity,
} from './types.ts';

interface MismatchExplorerProps {
  visualDiff: NonNullable<import('./types.ts').FrontendPipelineResult['visualDiff']>;
}

interface RegionCropResponse {
  region: MismatchRegion;
  cropBounds: BoundsRect;
  originalCropBase64?: string;
  generatedCropBase64?: string;
  diffCropBase64?: string;
  overlayCropBase64?: string;
}

type CanvasMode = 'diff' | 'orig' | 'gen' | 'overlay';
type DetailTab = 'region' | 'text' | 'geometry' | 'hints';

function triggerDownload(url: string, fallbackFilename?: string) {
  const a = document.createElement('a');
  a.href = url;
  if (fallbackFilename) a.download = fallbackFilename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
}

function severityBadgeClass(sev: MismatchSeverity): string {
  if (sev === 'high') return 'bg-red-50 text-red-700 border-red-200';
  if (sev === 'medium') return 'bg-amber-50 text-amber-800 border-amber-200';
  return 'bg-blue-50 text-blue-700 border-blue-200';
}

function strokeColorForSeverity(sev: MismatchSeverity): string {
  if (sev === 'high') return '#DC2626';
  if (sev === 'medium') return '#D97706';
  return '#2563EB';
}

export function MismatchExplorer({ visualDiff }: MismatchExplorerProps) {
  const sessionId = visualDiff.sessionId;
  const pages = visualDiff.pages ?? [];
  const [selectedPage, setSelectedPage] = useState<number>(pages[0]?.page ?? 1);
  const [selectedRegionId, setSelectedRegionId] = useState<string | null>(null);
  const [canvasMode, setCanvasMode] = useState<CanvasMode>('diff');
  const [showRegionBoxes, setShowRegionBoxes] = useState(true);
  const [severityFilter, setSeverityFilter] = useState<'all' | MismatchSeverity>('all');
  const [detailTab, setDetailTab] = useState<DetailTab>('region');
  const [cropZoom, setCropZoom] = useState<1 | 2 | 3>(2);

  const [bundle, setBundle] = useState<ComparisonDiagnosticsBundle | null>(null);
  const [loadingBundle, setLoadingBundle] = useState(false);
  const [bundleError, setBundleError] = useState<string | null>(null);

  const [cropData, setCropData] = useState<RegionCropResponse | null>(null);
  const [loadingCrop, setLoadingCrop] = useState(false);

  useEffect(() => {
    setSelectedPage(pages[0]?.page ?? 1);
    setSelectedRegionId(null);
    setCropData(null);
    setBundle(null);
    setBundleError(null);
  }, [sessionId, pages.length]);

  useEffect(() => {
    if (!sessionId) return;
    let cancelled = false;
    setLoadingBundle(true);
    setBundleError(null);
    fetch(`/api/comparison/${encodeURIComponent(sessionId)}/diagnostics`)
      .then(async (r) => {
        const data = await r.json();
        if (!r.ok) throw new Error(data.error ?? 'Failed to load diagnostic bundle');
        return data as ComparisonDiagnosticsBundle;
      })
      .then((data) => {
        if (!cancelled) setBundle(data);
      })
      .catch((err) => {
        if (!cancelled) setBundleError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoadingBundle(false);
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId]);

  const currentPageDiff = useMemo(
    () => pages.find((p) => p.page === selectedPage) ?? pages[0],
    [pages, selectedPage]
  );

  const pageRegions = useMemo(() => {
    const raw =
      bundle?.regions.filter((r) => r.pageNumber === selectedPage) ??
      currentPageDiff?.regions ??
      [];
    if (severityFilter === 'all') return raw;
    return raw.filter((r) => r.severity === severityFilter);
  }, [bundle, currentPageDiff, selectedPage, severityFilter]);

  useEffect(() => {
    if (pageRegions.length === 0) {
      setSelectedRegionId(null);
      setCropData(null);
      return;
    }
    if (!selectedRegionId || !pageRegions.some((r) => r.regionId === selectedRegionId)) {
      setSelectedRegionId(pageRegions[0].regionId);
    }
  }, [pageRegions, selectedRegionId]);

  const selectedRegion = useMemo(
    () => pageRegions.find((r) => r.regionId === selectedRegionId) ?? null,
    [pageRegions, selectedRegionId]
  );

  useEffect(() => {
    if (!sessionId || !selectedRegion) {
      setCropData(null);
      return;
    }
    let cancelled = false;
    setLoadingCrop(true);
    fetch(
      `/api/comparison/${encodeURIComponent(sessionId)}/crop/${selectedPage}/${encodeURIComponent(
        selectedRegion.regionId
      )}?padding=18`
    )
      .then(async (r) => {
        const data = await r.json();
        if (!r.ok) throw new Error(data.error ?? 'Failed to load region crops');
        return data as RegionCropResponse;
      })
      .then((data) => {
        if (!cancelled) setCropData(data);
      })
      .catch(() => {
        if (!cancelled) setCropData(null);
      })
      .finally(() => {
        if (!cancelled) setLoadingCrop(false);
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, selectedPage, selectedRegion?.regionId]);

  const pageTextDiffs = useMemo(
    () => bundle?.textDifferences.find((p) => p.pageNumber === selectedPage)?.differences ?? [],
    [bundle, selectedPage]
  );

  const pageGeomDiffs = useMemo(
    () => bundle?.geometryDifferences.find((p) => p.pageNumber === selectedPage)?.differences ?? [],
    [bundle, selectedPage]
  );

  const linkedTextDiffs = useMemo(() => {
    if (!selectedRegion) return [];
    const ids = new Set(selectedRegion.linkedTextDiffIds);
    return pageTextDiffs.filter((d) => ids.has(d.diffId));
  }, [selectedRegion, pageTextDiffs]);

  const linkedGeomDiffs = useMemo(() => {
    if (!selectedRegion) return [];
    const ids = new Set(selectedRegion.linkedGeometryDiffIds);
    return pageGeomDiffs.filter((d) => ids.has(d.diffId));
  }, [selectedRegion, pageGeomDiffs]);

  const summary = bundle?.summary ?? visualDiff.diagnosticsSummary;

  if (!sessionId) {
    return null;
  }

  const pageImgSrc = (() => {
    if (canvasMode === 'orig' && currentPageDiff?.originalImageBase64) {
      return `data:image/png;base64,${currentPageDiff.originalImageBase64}`;
    }
    if (canvasMode === 'gen' && currentPageDiff?.comparedImageBase64) {
      return `data:image/png;base64,${currentPageDiff.comparedImageBase64}`;
    }
    if (canvasMode === 'diff' && currentPageDiff?.diffImageBase64) {
      return `data:image/png;base64,${currentPageDiff.diffImageBase64}`;
    }
    return `/api/comparison/${encodeURIComponent(sessionId)}/image/${canvasMode}/${selectedPage}`;
  })();

  const imgW = currentPageDiff?.imageWidth || 1240;
  const imgH = currentPageDiff?.imageHeight || 1754;

  return (
    <div className="space-y-6 border-t border-slate-200 pt-5">
      {/* Machine-Readable Exports (JSON & CSV) */}
      <div className="bg-slate-50 border border-slate-200 rounded-lg px-4 py-3 flex flex-wrap items-center gap-1.5 text-[11px]">
        <span className="font-bold tracking-wider uppercase text-slate-700 mr-2">
          Diagnostic Exports
        </span>
        <span className="font-semibold text-slate-600 mr-1 inline-flex items-center gap-1">
          <FileCode2 className="w-3.5 h-3.5" /> JSON:
        </span>
          {(
            [
              'comparison-summary',
              'page-metrics',
              'mismatch-details',
              'text-differences',
              'geometry-differences',
            ] as const
          ).map((kind) => (
            <button
              key={kind}
              type="button"
              onClick={() =>
                triggerDownload(
                  `/api/comparison/${encodeURIComponent(sessionId)}/export/json/${kind}`,
                  `${kind}.json`
                )
              }
              className="px-2 py-1 rounded border border-slate-200 bg-white text-slate-700 hover:bg-slate-100 font-mono"
            >
              {kind}.json
            </button>
          ))}
          <span className="font-semibold text-slate-600 ml-2 mr-1 inline-flex items-center gap-1">
            <FileSpreadsheet className="w-3.5 h-3.5" /> CSV:
          </span>
          {(['mismatch-regions', 'page-metrics', 'text-differences'] as const).map((kind) => (
          <button
            key={kind}
            type="button"
            onClick={() =>
              triggerDownload(
                `/api/comparison/${encodeURIComponent(sessionId)}/export/csv/${kind}`,
                `${kind}.csv`
              )
            }
            className="px-2 py-1 rounded border border-slate-200 bg-white text-slate-700 hover:bg-slate-100 font-mono"
          >
            {kind}.csv
          </button>
        ))}
      </div>

      {/* Feature D1: Mismatch Analysis Summary */}
      {summary && (
        <div className="space-y-2">
          <h4 className="text-xs font-bold tracking-wider uppercase text-slate-800">
            Mismatch Analysis
          </h4>
          <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2.5">
            <div className="bg-white border border-slate-200 rounded-md p-2.5">
              <div className="text-[11px] text-slate-500">Total Regions</div>
              <div className="text-lg font-mono font-semibold tabular-nums text-slate-900">
                {summary.totalRegions}
              </div>
              <div className="text-[10px] text-slate-500 font-mono">
                H:{summary.highSeverityCount} M:{summary.mediumSeverityCount} L:{summary.lowSeverityCount}
              </div>
            </div>
            <div className="bg-white border border-slate-200 rounded-md p-2.5">
              <div className="text-[11px] text-slate-500">Missing Content</div>
              <div className="text-lg font-mono font-semibold tabular-nums text-red-700">
                {summary.missingContentCount}
              </div>
            </div>
            <div className="bg-white border border-slate-200 rounded-md p-2.5">
              <div className="text-[11px] text-slate-500">Extra Content</div>
              <div className="text-lg font-mono font-semibold tabular-nums text-amber-700">
                {summary.extraContentCount}
              </div>
            </div>
            <div className="bg-white border border-slate-200 rounded-md p-2.5">
              <div className="text-[11px] text-slate-500">Position Shifts</div>
              <div className="text-lg font-mono font-semibold tabular-nums text-blue-700">
                {summary.positionShiftCount}
              </div>
            </div>
            <div className="bg-white border border-slate-200 rounded-md p-2.5">
              <div className="text-[11px] text-slate-500">Text Diffs</div>
              <div className="text-lg font-mono font-semibold tabular-nums text-slate-900">
                {summary.textDifferenceCount}
              </div>
            </div>
            <div className="bg-white border border-slate-200 rounded-md p-2.5">
              <div className="text-[11px] text-slate-500">Clipping</div>
              <div className="text-lg font-mono font-semibold tabular-nums text-rose-700">
                {summary.clippingWarningsCount}
              </div>
            </div>
            <div className="bg-white border border-slate-200 rounded-md p-2.5">
              <div className="text-[11px] text-slate-500">Unknown</div>
              <div className="text-lg font-mono font-semibold tabular-nums text-slate-600">
                {summary.unknownCount}
              </div>
            </div>
          </div>
        </div>
      )}

      {bundleError && (
        <div className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-md p-2.5">
          Diagnostic bundle error: {bundleError}
        </div>
      )}

      {/* Feature D3: Interactive Mismatch Explorer */}
      <div className="border border-slate-200 rounded-lg bg-white p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 pb-3">
          <div className="flex flex-wrap items-center gap-3">
            <h4 className="text-xs font-bold tracking-wider uppercase text-slate-900 inline-flex items-center gap-1.5">
              <Search className="w-3.5 h-3.5" /> Mismatch Explorer
            </h4>
            <div className="flex items-center gap-1.5 text-xs">
              <label className="text-slate-600 font-medium">Page:</label>
              <select
                value={selectedPage}
                onChange={(e) => setSelectedPage(Number(e.target.value))}
                className="border border-slate-300 rounded px-2 py-1 text-xs font-mono bg-white"
              >
                {pages.map((p) => (
                  <option key={p.page} value={p.page}>
                    Page {p.page} ({(p.parityPercent ?? p.similarity * 100).toFixed(2)}% · {p.regions?.length ?? 0} regions)
                  </option>
                ))}
              </select>
            </div>
            <div className="flex items-center gap-1.5 text-xs">
              <label className="text-slate-600 font-medium">Severity:</label>
              <select
                value={severityFilter}
                onChange={(e) => setSeverityFilter(e.target.value as 'all' | MismatchSeverity)}
                className="border border-slate-300 rounded px-2 py-1 text-xs bg-white"
              >
                <option value="all">All</option>
                <option value="high">High</option>
                <option value="medium">Medium</option>
                <option value="low">Low</option>
              </select>
            </div>
          </div>

          {/* Per-Page Artifact Downloads */}
          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            <button
              type="button"
              onClick={() =>
                triggerDownload(
                  `/api/comparison/${encodeURIComponent(sessionId)}/image/diff/${selectedPage}?download=1`,
                  `page-${String(selectedPage).padStart(3, '0')}-diff.png`
                )
              }
              className="px-2.5 py-1 rounded border border-slate-300 bg-white text-slate-700 hover:bg-slate-50"
            >
              Page {selectedPage} Diff PNG
            </button>
            <button
              type="button"
              onClick={() =>
                triggerDownload(
                  `/api/comparison/${encodeURIComponent(sessionId)}/image/overlay/${selectedPage}?download=1`,
                  `page-${String(selectedPage).padStart(3, '0')}-overlay.png`
                )
              }
              className="px-2.5 py-1 rounded border border-slate-300 bg-white text-slate-700 hover:bg-slate-50"
            >
              Page {selectedPage} Overlay PNG
            </button>
            <button
              type="button"
              onClick={() =>
                triggerDownload(
                  `/api/comparison/${encodeURIComponent(sessionId)}/image/regions/${selectedPage}?download=1`,
                  `page-${String(selectedPage).padStart(3, '0')}-regions.png`
                )
              }
              className="px-2.5 py-1 rounded border border-slate-300 bg-white text-slate-700 hover:bg-slate-50"
            >
              Page {selectedPage} Regions PNG
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          {/* Left: Interactive Page Canvas with Clickable Region Bounding Boxes */}
          <div className="lg:col-span-6 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="inline-flex rounded-md border border-slate-200 bg-slate-100 p-0.5 text-[11px] font-medium">
                {(
                  [
                    { id: 'diff', label: 'Pixel Diff' },
                    { id: 'overlay', label: 'Overlay' },
                    { id: 'orig', label: 'Original' },
                    { id: 'gen', label: 'Generated' },
                  ] as const
                ).map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => setCanvasMode(m.id)}
                    className={`px-2.5 py-1 rounded transition-colors ${
                      canvasMode === m.id
                        ? 'bg-slate-900 text-white'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
              <label className="inline-flex items-center gap-1.5 text-xs text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={showRegionBoxes}
                  onChange={(e) => setShowRegionBoxes(e.target.checked)}
                  className="rounded border-slate-300"
                />
                Highlight Regions ({pageRegions.length})
              </label>
            </div>

            {canvasMode === 'overlay' && (
              <div className="text-[11px] text-slate-600 bg-slate-50 border border-slate-200 rounded px-2.5 py-1.5 flex flex-wrap gap-3">
                <span>
                  <span className="inline-block w-2.5 h-2.5 rounded-xs bg-sky-600 mr-1 align-middle" />
                  Original-only
                </span>
                <span>
                  <span className="inline-block w-2.5 h-2.5 rounded-xs bg-red-600 mr-1 align-middle" />
                  Generated-only
                </span>
                <span>
                  <span className="inline-block w-2.5 h-2.5 rounded-xs bg-amber-600 mr-1 align-middle" />
                  Color diff
                </span>
              </div>
            )}

            <div className="relative border border-slate-200 rounded-md overflow-hidden bg-slate-100">
              <img
                src={pageImgSrc}
                alt={`Page ${selectedPage} ${canvasMode}`}
                className="w-full h-auto block select-none"
              />
              {showRegionBoxes && pageRegions.length > 0 && (
                <svg
                  viewBox={`0 0 ${imgW} ${imgH}`}
                  className="absolute inset-0 w-full h-full"
                  preserveAspectRatio="none"
                >
                  {pageRegions.map((reg) => {
                    const isSelected = reg.regionId === selectedRegionId;
                    const stroke = strokeColorForSeverity(reg.severity);
                    return (
                      <g
                        key={reg.regionId}
                        onClick={() => {
                          setSelectedRegionId(reg.regionId);
                          setDetailTab('region');
                        }}
                        className="cursor-pointer"
                      >
                        <rect
                          x={reg.bounds.x}
                          y={reg.bounds.y}
                          width={reg.bounds.width}
                          height={reg.bounds.height}
                          fill={isSelected ? `${stroke}38` : `${stroke}16`}
                          stroke={stroke}
                          strokeWidth={isSelected ? 4 : 2}
                        />
                        <rect
                          x={reg.bounds.x}
                          y={Math.max(0, reg.bounds.y - 22)}
                          width={Math.max(66, reg.regionId.length * 10 + 10)}
                          height={22}
                          fill={stroke}
                        />
                        <text
                          x={reg.bounds.x + 5}
                          y={Math.max(15, reg.bounds.y - 6)}
                          fill="#FFFFFF"
                          fontSize="14"
                          fontFamily="monospace"
                          fontWeight="bold"
                        >
                          {reg.regionId}
                        </text>
                      </g>
                    );
                  })}
                </svg>
              )}
            </div>
          </div>

          {/* Right: Region Table + Selected Region Crops & Deep Diagnostics */}
          <div className="lg:col-span-6 space-y-4">
            {/* Mismatch Region List */}
            <div className="border border-slate-200 rounded-md overflow-hidden">
              <div className="bg-slate-50 px-3 py-2 border-b border-slate-200 flex items-center justify-between text-xs">
                <span className="font-semibold text-slate-800">
                  Detected Regions — Page {selectedPage} ({pageRegions.length})
                </span>
                {loadingBundle && <span className="text-slate-500">Loading diagnostics...</span>}
              </div>
              {pageRegions.length === 0 ? (
                <div className="p-4 text-xs text-slate-500">
                  No mismatch regions detected above noise threshold on Page {selectedPage}.
                </div>
              ) : (
                <div className="max-h-56 overflow-y-auto">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead className="bg-slate-50 sticky top-0 border-b border-slate-200 text-slate-500">
                      <tr>
                        <th className="py-1.5 px-2.5 font-medium">Region ID</th>
                        <th className="py-1.5 px-2.5 font-medium">Type</th>
                        <th className="py-1.5 px-2.5 font-medium">Severity</th>
                        <th className="py-1.5 px-2.5 font-medium text-right">Mismatched Px</th>
                        <th className="py-1.5 px-2.5 font-medium text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {pageRegions.map((r) => {
                        const active = r.regionId === selectedRegionId;
                        return (
                          <tr
                            key={r.regionId}
                            onClick={() => {
                              setSelectedRegionId(r.regionId);
                              setDetailTab('region');
                            }}
                            className={`cursor-pointer transition-colors ${
                              active ? 'bg-blue-50/70' : 'hover:bg-slate-50'
                            }`}
                          >
                            <td className="py-1.5 px-2.5 font-mono font-semibold text-slate-900">
                              {r.regionId}
                            </td>
                            <td className="py-1.5 px-2.5 text-slate-700">{r.category}</td>
                            <td className="py-1.5 px-2.5">
                              <span
                                className={`inline-block px-1.5 py-0.5 text-[10px] font-semibold uppercase rounded border ${severityBadgeClass(
                                  r.severity
                                )}`}
                              >
                                {r.severity}
                              </span>
                            </td>
                            <td className="py-1.5 px-2.5 font-mono text-right tabular-nums text-slate-700">
                              {r.mismatchedPixels.toLocaleString()} ({r.percentOfPageMismatches.toFixed(1)}%)
                            </td>
                            <td className="py-1.5 px-2.5 text-right">
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setSelectedRegionId(r.regionId);
                                  setDetailTab('region');
                                }}
                                className="text-[11px] font-medium text-blue-700 hover:underline"
                              >
                                {active ? 'Selected' : 'Select Region'}
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            {/* Deep Inspection Tabs */}
            <div className="border border-slate-200 rounded-md overflow-hidden">
              <div className="bg-slate-50 px-3 py-2 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1 text-xs">
                  {(
                    [
                      { id: 'region', label: 'Selected Region & Crops' },
                      { id: 'text', label: `Text Diffs (${pageTextDiffs.length})` },
                      { id: 'geometry', label: `Geometry (${pageGeomDiffs.length})` },
                      { id: 'hints', label: `Hints (${bundle?.rootCauseHints.length ?? 0})` },
                    ] as const
                  ).map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => setDetailTab(t.id)}
                      className={`px-2.5 py-1 rounded text-xs font-medium transition-colors ${
                        detailTab === t.id
                          ? 'bg-slate-900 text-white'
                          : 'text-slate-600 hover:bg-slate-200/70'
                      }`}
                    >
                      {t.label}
                    </button>
                  ))}
                </div>
                {detailTab === 'region' && selectedRegion && (
                  <div className="flex items-center gap-1 text-[11px] text-slate-600">
                    <ZoomIn className="w-3.5 h-3.5" />
                    {([1, 2, 3] as const).map((z) => (
                      <button
                        key={z}
                        type="button"
                        onClick={() => setCropZoom(z)}
                        className={`px-1.5 py-0.5 rounded font-mono ${
                          cropZoom === z
                            ? 'bg-slate-900 text-white'
                            : 'bg-white border border-slate-200 text-slate-700'
                        }`}
                      >
                        {z}x
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <div className="p-3 space-y-3">
                {detailTab === 'region' && !selectedRegion && (
                  <p className="text-xs text-slate-500">
                    Select a mismatch region from the canvas or table to inspect synchronized crops and diagnostic evidence.
                  </p>
                )}

                {detailTab === 'region' && selectedRegion && (
                  <div className="space-y-3">
                    {/* Synchronized Region Crops */}
                    {loadingCrop ? (
                      <div className="text-xs text-slate-500 py-4 text-center">
                        Extracting region crops...
                      </div>
                    ) : cropData ? (
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                        {cropData.originalCropBase64 && (
                          <div className="border border-slate-200 rounded p-2 bg-slate-50">
                            <p className="text-[10px] font-semibold uppercase text-slate-500 mb-1">
                              Original Crop
                            </p>
                            <div className="overflow-auto max-h-44 bg-white border border-slate-200 p-1">
                              <img
                                src={`data:image/png;base64,${cropData.originalCropBase64}`}
                                alt="Original Crop"
                                style={{ width: `${cropZoom * 100}%`, maxWidth: 'none' }}
                                className="h-auto block"
                              />
                            </div>
                          </div>
                        )}
                        {cropData.generatedCropBase64 && (
                          <div className="border border-slate-200 rounded p-2 bg-slate-50">
                            <p className="text-[10px] font-semibold uppercase text-slate-500 mb-1">
                              Generated Crop
                            </p>
                            <div className="overflow-auto max-h-44 bg-white border border-slate-200 p-1">
                              <img
                                src={`data:image/png;base64,${cropData.generatedCropBase64}`}
                                alt="Generated Crop"
                                style={{ width: `${cropZoom * 100}%`, maxWidth: 'none' }}
                                className="h-auto block"
                              />
                            </div>
                          </div>
                        )}
                        {cropData.diffCropBase64 && (
                          <div className="border border-slate-200 rounded p-2 bg-slate-50">
                            <p className="text-[10px] font-semibold uppercase text-slate-500 mb-1">
                              Pixel Diff Crop
                            </p>
                            <div className="overflow-auto max-h-44 bg-white border border-slate-200 p-1">
                              <img
                                src={`data:image/png;base64,${cropData.diffCropBase64}`}
                                alt="Diff Crop"
                                style={{ width: `${cropZoom * 100}%`, maxWidth: 'none' }}
                                className="h-auto block"
                              />
                            </div>
                          </div>
                        )}
                      </div>
                    ) : null}

                    {/* Diagnostic Details */}
                    <div className="bg-slate-50 border border-slate-200 rounded p-3 space-y-2 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-semibold text-slate-900 font-mono">
                          {selectedRegion.regionId} · {selectedRegion.category}
                        </span>
                        <span className="text-[11px] font-mono text-slate-600">
                          Basis: {selectedRegion.classificationBasis}
                        </span>
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 font-mono text-[11px] text-slate-700">
                        <div>
                          Pixels: ({selectedRegion.bounds.x}, {selectedRegion.bounds.y}) {selectedRegion.bounds.width}×{selectedRegion.bounds.height}px
                        </div>
                        <div>
                          PDF Pts: ({selectedRegion.boundsPt.x}, {selectedRegion.boundsPt.y}) {selectedRegion.boundsPt.width}×{selectedRegion.boundsPt.height}pt
                        </div>
                        <div>
                          Density: {(selectedRegion.mismatchDensity * 100).toFixed(1)}% ({selectedRegion.mismatchedPixels.toLocaleString()} / {selectedRegion.regionArea.toLocaleString()} px)
                        </div>
                        <div>
                          Page Share: {selectedRegion.percentOfPageMismatches.toFixed(2)}% of Page {selectedPage} mismatches
                        </div>
                      </div>

                      {selectedRegion.evidenceSummary.length > 0 && (
                        <div className="pt-1.5 border-t border-slate-200 space-y-1">
                          <div className="text-[11px] font-semibold text-slate-700">Evidence:</div>
                          {selectedRegion.evidenceSummary.map((ev, idx) => (
                            <div key={idx} className="text-[11px] text-slate-600">
                              • {ev}
                            </div>
                          ))}
                        </div>
                      )}

                      {linkedTextDiffs.length > 0 && (
                        <div className="pt-1.5 border-t border-slate-200 space-y-1">
                          <div className="text-[11px] font-semibold text-slate-700">
                            Linked Text Differences ({linkedTextDiffs.length}):
                          </div>
                          {linkedTextDiffs.slice(0, 5).map((td) => (
                            <div key={td.diffId} className="text-[11px] bg-white border border-slate-200 rounded p-2 space-y-0.5">
                              <div className="font-mono font-semibold text-slate-800">
                                {td.diffId} · {td.type}
                              </div>
                              {td.originalText !== null && (
                                <div className="text-slate-700">
                                  <span className="font-semibold">Orig:</span> {td.originalText}
                                </div>
                              )}
                              {td.generatedText !== null && (
                                <div className="text-slate-700">
                                  <span className="font-semibold">Gen:</span> {td.generatedText}
                                </div>
                              )}
                              <div className="text-slate-500">{td.detail}</div>
                            </div>
                          ))}
                        </div>
                      )}

                      {linkedGeomDiffs.length > 0 && (
                        <div className="pt-1.5 border-t border-slate-200 space-y-1">
                          <div className="text-[11px] font-semibold text-slate-700">
                            Linked Geometry Differences ({linkedGeomDiffs.length}):
                          </div>
                          {linkedGeomDiffs.slice(0, 5).map((gd) => (
                            <div key={gd.diffId} className="text-[11px] font-mono text-slate-600">
                              • {gd.diffId} [{gd.elementType}] Δ=({gd.delta.x}, {gd.delta.y})pt IoU={gd.iou}
                            </div>
                          ))}
                        </div>
                      )}

                      {selectedRegion.investigationHints.length > 0 && (
                        <div className="pt-1.5 border-t border-slate-200 space-y-1">
                          <div className="text-[11px] font-semibold text-amber-800 inline-flex items-center gap-1">
                            <AlertTriangle className="w-3 h-3" /> Potential Investigation Areas:
                          </div>
                          {selectedRegion.investigationHints.map((h, i) => (
                            <div key={i} className="text-[11px] text-slate-700 bg-amber-50/70 border border-amber-200 rounded p-2">
                              <div>
                                <span className="font-semibold">{h.observedDifference}:</span> {h.suggestedArea}
                              </div>
                              {(h.linkedStage || h.linkedElement) && (
                                <div className="font-mono text-[10px] text-slate-500 mt-0.5">
                                  {h.linkedStage ? `Stage: ${h.linkedStage}` : ''}{' '}
                                  {h.linkedElement ? `· Element: ${h.linkedElement}` : ''}
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {detailTab === 'text' && (
                  <div className="max-h-96 overflow-y-auto space-y-2">
                    {pageTextDiffs.length === 0 ? (
                      <p className="text-xs text-slate-500">
                        No text-level differences detected on Page {selectedPage}.
                      </p>
                    ) : (
                      pageTextDiffs.map((td) => (
                        <div key={td.diffId} className="border border-slate-200 rounded p-2.5 text-xs space-y-1 bg-slate-50">
                          <div className="flex items-center justify-between font-mono text-[11px]">
                            <span className="font-semibold text-slate-900">
                              {td.diffId} · {td.type}
                            </span>
                            <span className="text-slate-500">{td.classificationBasis}</span>
                          </div>
                          {td.originalText !== null && (
                            <div className="text-slate-800">
                              <span className="font-semibold text-slate-600">Original:</span> {td.originalText}
                            </div>
                          )}
                          {td.generatedText !== null && (
                            <div className="text-slate-800">
                              <span className="font-semibold text-slate-600">Generated:</span> {td.generatedText}
                            </div>
                          )}
                          <div className="text-[11px] text-slate-600">{td.detail}</div>
                        </div>
                      ))
                    )}
                  </div>
                )}

                {detailTab === 'geometry' && (
                  <div className="max-h-96 overflow-y-auto">
                    {pageGeomDiffs.length === 0 ? (
                      <p className="text-xs text-slate-500">
                        No geometry displacements detected on Page {selectedPage}.
                      </p>
                    ) : (
                      <table className="w-full text-left border-collapse text-[11px] font-mono">
                        <thead>
                          <tr className="border-b border-slate-200 text-slate-500">
                            <th className="py-1.5 pr-2">ID</th>
                            <th className="py-1.5 pr-2">Type</th>
                            <th className="py-1.5 pr-2">Δ (x, y) pt</th>
                            <th className="py-1.5 pr-2">Δ (w, h) pt</th>
                            <th className="py-1.5 pr-2">IoU</th>
                            <th className="py-1.5">Label</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {pageGeomDiffs.map((gd) => (
                            <tr key={gd.diffId}>
                              <td className="py-1.5 pr-2 font-semibold text-slate-900">{gd.diffId}</td>
                              <td className="py-1.5 pr-2 text-slate-700">{gd.elementType}</td>
                              <td className="py-1.5 pr-2 text-slate-700">
                                ({gd.delta.x}, {gd.delta.y})
                              </td>
                              <td className="py-1.5 pr-2 text-slate-700">
                                ({gd.delta.width}, {gd.delta.height})
                              </td>
                              <td className="py-1.5 pr-2 text-slate-700">{gd.iou}</td>
                              <td className="py-1.5 text-slate-600 truncate max-w-[140px]">
                                {gd.label ?? '-'}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                  </div>
                )}

                {detailTab === 'hints' && (
                  <div className="max-h-96 overflow-y-auto space-y-2">
                    {!bundle || bundle.rootCauseHints.length === 0 ? (
                      <div className="text-xs text-slate-500 flex items-center gap-1.5">
                        <FileText className="w-3.5 h-3.5" />
                        No specific compiler investigation hints triggered for this comparison.
                      </div>
                    ) : (
                      bundle.rootCauseHints.map((h, i) => (
                        <div key={i} className="border border-amber-200 bg-amber-50/70 rounded p-2.5 text-xs space-y-1">
                          <div className="font-semibold text-amber-950">{h.observedDifference}</div>
                          <div className="text-slate-700">{h.suggestedArea}</div>
                          <div className="font-mono text-[10px] text-slate-500">
                            Basis: {h.basis}
                            {h.linkedStage ? ` · Stage: ${h.linkedStage}` : ''}
                            {h.linkedElement ? ` · Element: ${h.linkedElement}` : ''}
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
