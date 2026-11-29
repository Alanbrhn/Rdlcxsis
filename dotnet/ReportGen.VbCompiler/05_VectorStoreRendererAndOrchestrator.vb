Option Strict On
Option Explicit On

Imports System
Imports System.Collections.Generic
Imports System.Data
Imports System.IO
Imports System.Linq
Imports System.Security.Cryptography
Imports System.Text
Imports System.Text.Json
Imports Microsoft.Reporting.NETCore
Imports ReportGen.VbCompiler.Contracts
Imports ReportGen.VbCompiler.Emitter
Imports ReportGen.VbCompiler.Solver
Imports ReportGen.VbCompiler.ValueFill

Namespace ReportGen.VbCompiler.Runtime

    ''' <summary>
    ''' Section 5A: Assistive Vector Artifact Database ([R-ARCH-01]).
    ''' Stores test artifacts and scan-coordinate snapshots with 16-feature geometric embeddings
    ''' strictly for similar-layout lookup, regression inspection, and diagnostic diffing.
    ''' NEVER overwrites active document coordinates or bypasses deterministic solver rules.
    ''' </summary>
    Public NotInheritable Class AssistiveVectorArtifactStore
        Private Const VectorDim As Integer = 16
        Private ReadOnly _storePath As String
        Private ReadOnly _records As New List(Of VectorArtifactRecord)()

        Public Sub New(ByVal storeFilePath As String)
            Dim fullRoot As String = Path.GetFullPath(Path.Combine(Directory.GetCurrentDirectory(), "output"))
            Dim candidate As String = Path.GetFullPath(storeFilePath)
            If Not candidate.StartsWith(fullRoot & Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase) AndAlso
               Not String.Equals(candidate, fullRoot, StringComparison.OrdinalIgnoreCase) Then
                Throw New InvalidOperationException("Vector store path must remain confined inside the output directory.")
            End If
            _storePath = candidate
            LoadExisting()
        End Sub

        Public Function RecordSnapshot(ByVal state As PipelineState) As VectorArtifactRecord
            If state Is Nothing Then Throw New ArgumentNullException(NameOf(state))
            Dim firstPage = If(state.SourceDocument.Pages.Count > 0, state.SourceDocument.Pages(0), New LayoutPageIr())

            Dim hasDualTrack As Boolean = state.CompiledTablixes.Any(Function(t) t.IsRightTrack) OrElse state.AppliedRules.Contains("[R-DUAL-TRACK]")
            Dim hasNested As Boolean = state.CompiledTablixes.Any(Function(t) t.Strategy = SolverStrategyKind.ParentNestedBannerGrid)
            Dim hasStaircase As Boolean = state.CompiledTablixes.Any(Function(t) t.Strategy = SolverStrategyKind.IndentationClauseSolver)

            Dim rawFeatures = Build16FeatureVector(state, firstPage, hasDualTrack, hasNested, hasStaircase)
            Dim embedding = NormalizeL2(rawFeatures)

            Dim containers = state.CompiledTablixes.Select(Function(t) New GeometricContainerSnapshot With {
                .ContainerKey = t.Name,
                .Strategy = t.Strategy.ToString(),
                .TopPt = t.TopPt,
                .LeftPt = t.LeftPt,
                .WidthPt = t.WidthPt,
                .HeightPt = t.HeightPt,
                .ColCount = t.ColumnWidthsPt.Count,
                .RowCount = t.Rows.Count,
                .ColumnWidthsPt = New List(Of Double)(t.ColumnWidthsPt)
            }).ToList()

            Dim rec As New VectorArtifactRecord With {
                .Id = $"vec_{Guid.NewGuid().ToString("N").Substring(0, 12)}",
                .Metadata = New VectorArtifactMetadata With {
                    .DocumentTemplate = If(String.IsNullOrWhiteSpace(state.DocumentTemplate), state.SourceDocument.DocumentTemplate, state.DocumentTemplate),
                    .PageIndex = firstPage.PageIndex,
                    .GateStage = state.CurrentGate.ToString(),
                    .AppliedRules = state.AppliedRules.OrderBy(Function(r) r).ToList(),
                    .HasDualTrackStream = hasDualTrack,
                    .HasNestedTablix = hasNested,
                    .HasStaircaseIndent = hasStaircase,
                    .XsdValidationPassed = state.XsdValidationPassed,
                    .RenderedPageCount = state.RenderedPageCount,
                    .SourcePageCount = Math.Max(1, state.SourceDocument.PageCount)
                },
                .Embedding = embedding,
                .RawFeatures = rawFeatures,
                .Containers = containers,
                .Diagnostics = New List(Of String)(state.ValidationErrors),
                .CreatedAtIso = DateTimeOffset.UtcNow.ToString("O")
            }

            _records.Add(rec)
            Persist()
            Return rec
        End Function

        Public Function FindSimilarLayouts(ByVal queryEmbedding As List(Of Double), Optional ByVal topK As Integer = 5) As List(Of VectorSearchResult)
            Dim clampedK As Integer = Math.Clamp(topK, 1, 50)
            Return _records.
                Select(Function(r) New VectorSearchResult With {.Artifact = r, .Similarity = CosineSimilarity(queryEmbedding, r.Embedding)}).
                OrderByDescending(Function(x) x.Similarity).
                Take(clampedK).
                ToList()
        End Function

        Public Function DiffSnapshots(ByVal baselineId As String, ByVal candidateId As String) As RegressionDiffReport
            Dim baseline = _records.FirstOrDefault(Function(r) r.Id = baselineId)
            Dim candidate = _records.FirstOrDefault(Function(r) r.Id = candidateId)
            If baseline Is Nothing OrElse candidate Is Nothing Then
                Throw New KeyNotFoundException("Baseline or candidate vector artifact not found.")
            End If

            Dim baseRules = New HashSet(Of String)(baseline.Metadata.AppliedRules, StringComparer.Ordinal)
            Dim candRules = New HashSet(Of String)(candidate.Metadata.AppliedRules, StringComparer.Ordinal)

            Return New RegressionDiffReport With {
                .BaselineId = baseline.Id,
                .CandidateId = candidate.Id,
                .PageParityDelta = (candidate.Metadata.RenderedPageCount - candidate.Metadata.SourcePageCount) - (baseline.Metadata.RenderedPageCount - baseline.Metadata.SourcePageCount),
                .TablixCountDelta = candidate.Containers.Count - baseline.Containers.Count,
                .XsdRegressed = baseline.Metadata.XsdValidationPassed AndAlso Not candidate.Metadata.XsdValidationPassed,
                .AddedRules = candRules.Where(Function(r) Not baseRules.Contains(r)).ToList(),
                .RemovedRules = baseRules.Where(Function(r) Not candRules.Contains(r)).ToList(),
                .EmbeddingCosineSimilarity = CosineSimilarity(baseline.Embedding, candidate.Embedding),
                .Notes = New List(Of String) From {"Assistive diagnostic diff only; deterministic solver outputs unchanged."}
            }
        End Function

        Private Shared Function Build16FeatureVector(
            ByVal state As PipelineState,
            ByVal page As LayoutPageIr,
            ByVal hasDual As Boolean,
            ByVal hasNested As Boolean,
            ByVal hasStaircase As Boolean) As List(Of Double)

            Dim srcPages As Double = Math.Max(1.0, state.SourceDocument.PageCount)
            Dim rndPages As Double = Math.Max(0.0, state.RenderedPageCount)
            Return New List(Of Double) From {
                0.0,
                0.0,
                1.0,
                1.0,
                Math.Min(1.0, page.BodySpans.Count / 200.0),
                Math.Min(1.0, page.HLines.Count / 60.0),
                Math.Min(1.0, page.VLines.Count / 30.0),
                Math.Min(1.0, page.FillBanners.Count / 10.0),
                Math.Min(1.0, page.RowFills.Count / 40.0),
                0.25,
                If(hasDual, 1.0, 0.0),
                If(hasNested, 1.0, 0.0),
                If(hasStaircase, 1.0, 0.0),
                If(state.XsdValidationPassed, 1.0, 0.0),
                Math.Min(2.0, rndPages / srcPages),
                Math.Min(1.0, state.CompiledTablixes.Count / 20.0)
            }
        End Function

        Private Shared Function NormalizeL2(ByVal vals As List(Of Double)) As List(Of Double)
            Dim sumSq As Double = vals.Sum(Function(v) v * v)
            Dim norm As Double = Math.Sqrt(sumSq)
            If norm <= 0.000000001 Then Return New List(Of Double)(vals)
            Return vals.Select(Function(v) Math.Round(v / norm, 6)).ToList()
        End Function

        Private Shared Function CosineSimilarity(ByVal a As List(Of Double), ByVal b As List(Of Double)) As Double
            Dim n As Integer = Math.Min(VectorDim, Math.Min(a.Count, b.Count))
            If n = 0 Then Return 0.0
            Dim dot As Double = 0.0, na As Double = 0.0, nb As Double = 0.0
            For i As Integer = 0 To n - 1
                dot += a(i) * b(i)
                na += a(i) * a(i)
                nb += b(i) * b(i)
            Next
            Dim denom As Double = Math.Sqrt(na) * Math.Sqrt(nb)
            Return If(denom <= 0.000000001, 0.0, Math.Round(dot / denom, 6))
        End Function

        Private Sub LoadExisting()
            If Not File.Exists(_storePath) Then Return
            Try
                Dim jsonText As String = File.ReadAllText(_storePath)
                Dim loaded = JsonSerializer.Deserialize(Of List(Of VectorArtifactRecord))(jsonText)
                If loaded IsNot Nothing Then _records.AddRange(loaded)
            Catch
                _records.Clear()
            End Try
        End Sub

        Private Sub Persist()
            Dim dir = Path.GetDirectoryName(_storePath)
            If Not String.IsNullOrWhiteSpace(dir) Then Directory.CreateDirectory(dir)
            Dim opts As New JsonSerializerOptions With {.WriteIndented = True}
            File.WriteAllText(_storePath, JsonSerializer.Serialize(_records, opts), Encoding.UTF8)
        End Sub
    End Class

    ''' <summary>
    ''' Section 5B: Real LocalReport.Render("PDF") Renderer + 1:1 Compaction Loop + CLI Orchestrator.
    ''' </summary>
    Public NotInheritable Class LocalReportRendererAndOrchestrator
        Public Shared Sub RenderWithParityCompaction(ByVal state As PipelineState, ByVal rdlcPath As String, ByVal outPdfPath As String)
            Dim emitter As New Rdlc2008EmitterAndValidator()
            Dim sourcePages As Integer = Math.Max(1, state.SourceDocument.PageCount)

            For attempt As Integer = 0 To 6
                emitter.EmitAndValidate(state)
                If Not state.XsdValidationPassed Then
                    Throw New InvalidOperationException($"RDLC 2008 validation failed: {String.Join("; ", state.ValidationErrors)}")
                End If

                Dim rdlcDir As String = Path.GetDirectoryName(rdlcPath)
                If Not String.IsNullOrWhiteSpace(rdlcDir) Then Directory.CreateDirectory(rdlcDir)
                File.WriteAllText(rdlcPath, state.RdlcXml, Encoding.UTF8)

                Dim pdfBytes As Byte()
                Using rpt As New LocalReport()
                    rpt.ReportPath = rdlcPath
                    Dim dt As DataTable = If(state.LogicalFillResult IsNot Nothing,
                        LogicalValueFiller.ToReportDataTable(state.LogicalFillResult),
                        CreateDummyDataTable())
                    rpt.DataSources.Add(New ReportDataSource("dsReport", dt))
                    pdfBytes = rpt.Render("PDF")
                End Using

                Dim outDir As String = Path.GetDirectoryName(outPdfPath)
                If Not String.IsNullOrWhiteSpace(outDir) Then Directory.CreateDirectory(outDir)
                File.WriteAllBytes(outPdfPath, pdfBytes)
                state.RenderedPdfPath = outPdfPath
                state.RenderedPageCount = CountPdfPages(pdfBytes)
                state.CurrentGate = GateStage.Gate6ParityRender

                If state.RenderedPageCount = sourcePages Then
                    state.TraceLog.Add($"Gate6: 1:1 page parity verified ({state.RenderedPageCount}/{sourcePages}) on attempt {attempt + 1}.")
                    Exit Sub
                End If

                If attempt < 6 Then
                    ' Compact vertical padding & row heights using region-aware multi-track compaction
                    Dim compRatio As Double = Math.Max(0.78, (CDbl(sourcePages) / Math.Max(1, state.RenderedPageCount)) * 0.98)
                    CompactVerticalHeights(state, compRatio)
                Else
                    state.TraceLog.Add($"Gate6 WARNING: Page parity not reached after 7 attempts ({state.RenderedPageCount}/{sourcePages}).")
                End If
            Next
        End Sub

        Private Shared Sub CompactVerticalHeights(ByVal state As PipelineState, ByVal ratio As Double)
            Dim clampedRatio As Double = Math.Clamp(ratio, 0.72, 1.0)
            Dim pageGroups = state.CompiledTablixes.
                GroupBy(Function(t) t.SourcePageIndex).
                OrderBy(Function(g) g.Key).
                ToList()
            If pageGroups.Count = 0 Then Return

            Dim pageBudgets As New List(Of (PageIndex As Integer, Tablixes As List(Of CompiledTablix), BodyOriginY As Double, PrintableBodyH As Double, CurrentMaxBottom As Double, Utilization As Double))()
            For Each pg In pageGroups
                Dim ordered = pg.OrderBy(Function(t) t.TopPt).ThenBy(Function(t) t.LeftPt).ToList()
                Dim srcPage As LayoutPageIr = If(state.SourceDocument IsNot Nothing AndAlso state.SourceDocument.Pages IsNot Nothing,
                    state.SourceDocument.Pages.FirstOrDefault(Function(p) p.PageIndex = pg.Key),
                    Nothing)
                Dim bodyOriginY As Double = ComputeSourceBodyOriginY(state, srcPage)
                Dim printableBodyH As Double = ComputePagePrintableBodyHeight(state, srcPage, bodyOriginY)
                Dim currentMaxBottom As Double = If(ordered.Count > 0, ordered.Max(Function(t) t.TopPt + t.HeightPt), 0.0)
                Dim utilization As Double = currentMaxBottom / Math.Max(72.0, printableBodyH)
                pageBudgets.Add((pg.Key, ordered, bodyOriginY, printableBodyH, currentMaxBottom, utilization))
            Next

            Dim hasTightOrOverflowPage As Boolean = pageBudgets.Any(Function(pb) pb.Utilization >= 0.88)
            Dim compactedPages As Integer = 0
            Dim maxTrackCount As Integer = 1

            For Each pb In pageBudgets
                Dim pageRatio As Double
                If pb.CurrentMaxBottom > pb.PrintableBodyH Then
                    Dim fitRatio As Double = (pb.PrintableBodyH - 2.0) / Math.Max(72.0, pb.CurrentMaxBottom)
                    pageRatio = Math.Clamp(Math.Min(clampedRatio, fitRatio), 0.72, 1.0)
                ElseIf pb.Utilization >= 0.88 OrElse Not hasTightOrOverflowPage Then
                    pageRatio = clampedRatio
                Else
                    Continue For
                End If

                If pageRatio >= 0.999 Then Continue For
                compactedPages += 1

                Dim regions = PartitionPageIntoVerticalRegions(pb.Tablixes)
                Dim hasPrevRegion As Boolean = False
                Dim prevRegionOrigBottom As Double = 0.0
                Dim prevRegionMaxNewBottom As Double = 0.0

                For Each region In regions
                    Dim regionOrigTop As Double = region.Min(Function(t) t.TopPt)
                    Dim regionOrigBottom As Double = region.Max(Function(t) t.TopPt + t.HeightPt)
                    Dim regionNewTop As Double
                    If Not hasPrevRegion Then
                        regionNewTop = Math.Round(Math.Max(0.0, regionOrigTop * pageRatio), 2)
                    Else
                        Dim origRegionGap As Double = Math.Max(0.0, regionOrigTop - prevRegionOrigBottom)
                        Dim scaledRegionGap As Double = Math.Max(Math.Min(origRegionGap, 1.5), Math.Round(origRegionGap * pageRatio, 2))
                        regionNewTop = Math.Round(prevRegionMaxNewBottom + scaledRegionGap, 2)
                    End If

                    Dim tracks = PartitionIntoIndependentTracks(region)
                    maxTrackCount = Math.Max(maxTrackCount, tracks.Count)
                    Dim regionMaxNewBottom As Double = regionNewTop

                    For Each track In tracks
                        Dim lanePlaced As New List(Of (Left As Double, Right As Double, OrigBottom As Double, NewBottom As Double))()
                        For Each tbl In track
                            Dim origTop As Double = tbl.TopPt
                            Dim origBottom As Double = tbl.TopPt + tbl.HeightPt

                            CompactSingleTablix(tbl, pageRatio)

                            Dim tblLeft As Double = tbl.LeftPt
                            Dim tblRight As Double = tbl.LeftPt + tbl.WidthPt
                            Dim overlapping = lanePlaced.Where(Function(p) Math.Min(p.Right, tblRight) - Math.Max(p.Left, tblLeft) > 2.0).ToList()

                            If overlapping.Count = 0 Then
                                Dim leadGap As Double = Math.Max(0.0, origTop - regionOrigTop)
                                Dim scaledLeadGap As Double = Math.Round(leadGap * pageRatio, 2)
                                tbl.TopPt = Math.Round(regionNewTop + scaledLeadGap, 2)
                            Else
                                Dim reqTop As Double = overlapping.Max(Function(p)
                                                                           Dim origGap As Double = Math.Max(0.0, origTop - p.OrigBottom)
                                                                           Dim scaledGap As Double = Math.Max(Math.Min(origGap, 1.5), Math.Round(origGap * pageRatio, 2))
                                                                           Return p.NewBottom + scaledGap
                                                                       End Function)
                                tbl.TopPt = Math.Round(reqTop, 2)
                            End If

                            Dim newBottom As Double = tbl.TopPt + tbl.HeightPt
                            lanePlaced.Add((tblLeft, tblRight, origBottom, newBottom))
                            If newBottom > regionMaxNewBottom Then regionMaxNewBottom = newBottom
                        Next
                    Next

                    hasPrevRegion = True
                    prevRegionOrigBottom = regionOrigBottom
                    prevRegionMaxNewBottom = regionMaxNewBottom
                Next
            Next

            If compactedPages > 0 Then
                state.TraceLog.Add($"Gate6: Region-aware compaction adjusted {compactedPages}/{pageBudgets.Count} page(s) (maxTracks={maxTrackCount}, ratio={clampedRatio:0.###}).")
            End If
        End Sub

        Private Shared Function ComputeSourceBodyOriginY(ByVal state As PipelineState, ByVal page As LayoutPageIr) As Double
            If page Is Nothing Then
                Dim fallbackMaxY As Double = state.MarginTopPt + state.HeaderHeightPt
                If state.Furniture IsNot Nothing AndAlso state.Furniture.HasHeaderLogo AndAlso state.Furniture.HeaderLogoRect IsNot Nothing Then
                    fallbackMaxY = Math.Max(fallbackMaxY, state.MarginTopPt + state.Furniture.HeaderLogoRect.Y1 + 1.0)
                End If
                Return Math.Max(state.MarginTopPt, fallbackMaxY)
            End If

            Dim effectiveBodyMinY As Double = ComputeEffectiveBodyMinY(page, state.MarginTopPt)
            Dim headerMaxY As Double = state.MarginTopPt + state.HeaderHeightPt

            If page.HeaderSpans.Count > 0 Then
                headerMaxY = Math.Max(headerMaxY, page.HeaderSpans.Max(Function(s) s.Y1) + 1.5)
            End If
            For Each hl In page.HLines
                If hl.Y0 >= state.MarginTopPt - 6.0 AndAlso hl.Y0 < effectiveBodyMinY - 1.0 Then
                    headerMaxY = Math.Max(headerMaxY, hl.Y1 + 1.0)
                End If
            Next

            Dim hasPageLogo As Boolean = page.HeaderLogoRect IsNot Nothing AndAlso
                                         page.HeaderLogoRect.Height > 0.0 AndAlso
                                         page.HeaderLogoRect.Width > 0.0 AndAlso
                                         (Not String.IsNullOrWhiteSpace(page.HeaderLogoBase64) OrElse (state.Furniture IsNot Nothing AndAlso state.Furniture.HasHeaderLogo))
            If hasPageLogo Then
                Dim logoBottomY As Double = page.HeaderLogoRect.Y1
                If logoBottomY <= effectiveBodyMinY - 1.0 OrElse (page.HeaderSpans.Count = 0 AndAlso logoBottomY <= effectiveBodyMinY + 2.0) Then
                    headerMaxY = Math.Max(headerMaxY, logoBottomY + 1.0)
                End If
            ElseIf state.Furniture IsNot Nothing AndAlso state.Furniture.HasHeaderLogo AndAlso state.Furniture.HeaderLogoRect IsNot Nothing Then
                Dim furnLogoBottomY As Double = state.MarginTopPt + state.Furniture.HeaderLogoRect.Y1
                If furnLogoBottomY <= effectiveBodyMinY - 1.0 Then
                    headerMaxY = Math.Max(headerMaxY, furnLogoBottomY + 1.0)
                End If
            End If

            If page.BodySpans.Count > 0 OrElse page.FillBanners.Count > 0 Then
                Return Math.Max(state.MarginTopPt, Math.Min(effectiveBodyMinY - 0.5, headerMaxY))
            End If
            Return Math.Max(state.MarginTopPt, headerMaxY)
        End Function

        Private Shared Function ComputeEffectiveBodyMinY(ByVal page As LayoutPageIr, ByVal marginTopPt As Double) As Double
            Dim minY As Double = If(page.BodySpans.Count > 0, page.BodySpans.Min(Function(s) s.Y0), page.HeightPt)
            Dim headerMaxTextY As Double = If(page.HeaderSpans.Count > 0, page.HeaderSpans.Max(Function(s) s.Y1), marginTopPt)

            For Each b In page.FillBanners
                If b.Y0 >= Math.Max(marginTopPt, headerMaxTextY + 2.0) AndAlso b.Y0 < minY Then
                    If b.Y1 <= minY + 24.0 OrElse page.BodySpans.Any(Function(s) s.CenterY >= b.Y0 - 2.0 AndAlso s.CenterY <= b.Y1 + 2.0) Then
                        minY = Math.Min(minY, b.Y0)
                    End If
                End If
            Next

            For Each hl In page.HLines
                If hl.Y0 >= Math.Max(marginTopPt, headerMaxTextY + 2.0) AndAlso hl.Y0 < minY AndAlso minY - hl.Y0 <= 12.0 Then
                    Dim hasHeaderRuleAbove As Boolean = page.HLines.Any(Function(above) above.Y0 >= headerMaxTextY - 2.0 AndAlso above.Y0 < hl.Y0 - 0.8 AndAlso above.Width >= page.WidthPt * 0.5)
                    If hasHeaderRuleAbove OrElse page.VLines.Any(Function(v) Math.Abs(v.Y0 - hl.Y0) <= 2.5 AndAlso v.Y1 > minY) Then
                        minY = Math.Min(minY, hl.Y0)
                    End If
                End If
            Next

            Return minY
        End Function

        Private Shared Function ComputePagePrintableBodyHeight(ByVal state As PipelineState, ByVal page As LayoutPageIr, ByVal bodyOriginY As Double) As Double
            Dim pageHeightPt As Double = If(page IsNot Nothing AndAlso page.HeightPt > 0.0, page.HeightPt, 841.92)
            Dim rdlcHeaderH As Double = If(state.Furniture IsNot Nothing AndAlso state.Furniture.HasConsistentHeader, state.Furniture.HeaderHeightPt, state.HeaderHeightPt)
            Dim rdlcFooterH As Double = If(state.Furniture IsNot Nothing AndAlso state.Furniture.HasConsistentFooter, state.Furniture.FooterHeightPt, state.FooterHeightPt)
            Dim rdlcPrintableH As Double = Math.Max(72.0, pageHeightPt - state.MarginTopPt - state.MarginBottomPt - rdlcHeaderH - rdlcFooterH)

            If page Is Nothing Then Return rdlcPrintableH
            Dim footerMinY As Double = If(page.FooterSpans.Count > 0, page.FooterSpans.Min(Function(s) s.Y0), pageHeightPt - state.MarginBottomPt)
            Dim sourceRegionH As Double = Math.Max(72.0, footerMinY - bodyOriginY)
            Return Math.Min(rdlcPrintableH, sourceRegionH)
        End Function

        Private Shared Function PartitionPageIntoVerticalRegions(ByVal orderedTablixes As List(Of CompiledTablix)) As List(Of List(Of CompiledTablix))
            Dim regions As New List(Of List(Of CompiledTablix))()
            If orderedTablixes Is Nothing OrElse orderedTablixes.Count = 0 Then Return regions

            Dim currentRegion As New List(Of CompiledTablix) From {orderedTablixes(0)}
            Dim regionMaxBottom As Double = orderedTablixes(0).TopPt + orderedTablixes(0).HeightPt

            For i As Integer = 1 To orderedTablixes.Count - 1
                Dim tbl = orderedTablixes(i)
                If tbl.TopPt < regionMaxBottom - 0.5 Then
                    currentRegion.Add(tbl)
                    regionMaxBottom = Math.Max(regionMaxBottom, tbl.TopPt + tbl.HeightPt)
                Else
                    regions.Add(currentRegion)
                    currentRegion = New List(Of CompiledTablix) From {tbl}
                    regionMaxBottom = tbl.TopPt + tbl.HeightPt
                End If
            Next

            regions.Add(currentRegion)
            Return regions
        End Function

        Private Shared Function PartitionIntoIndependentTracks(ByVal regionTablixes As List(Of CompiledTablix)) As List(Of List(Of CompiledTablix))
            Dim tracks As New List(Of List(Of CompiledTablix))()
            If regionTablixes Is Nothing OrElse regionTablixes.Count = 0 Then Return tracks

            Dim laneBounds As New List(Of (Left As Double, Right As Double))()
            For Each tbl In regionTablixes
                Dim tLeft As Double = tbl.LeftPt
                Dim tRight As Double = tbl.LeftPt + tbl.WidthPt
                Dim matchedIndices As New List(Of Integer)()

                For idx As Integer = 0 To laneBounds.Count - 1
                    Dim lb = laneBounds(idx)
                    If Math.Min(lb.Right, tRight) - Math.Max(lb.Left, tLeft) > 2.0 Then
                        matchedIndices.Add(idx)
                    End If
                Next

                If matchedIndices.Count = 0 Then
                    laneBounds.Add((tLeft, tRight))
                    tracks.Add(New List(Of CompiledTablix) From {tbl})
                Else
                    Dim primaryIdx As Integer = matchedIndices(0)
                    Dim mergedLeft As Double = Math.Min(laneBounds(primaryIdx).Left, tLeft)
                    Dim mergedRight As Double = Math.Max(laneBounds(primaryIdx).Right, tRight)

                    For m As Integer = matchedIndices.Count - 1 To 1 Step -1
                        Dim remIdx As Integer = matchedIndices(m)
                        mergedLeft = Math.Min(mergedLeft, laneBounds(remIdx).Left)
                        mergedRight = Math.Max(mergedRight, laneBounds(remIdx).Right)
                        tracks(primaryIdx).AddRange(tracks(remIdx))
                        tracks.RemoveAt(remIdx)
                        laneBounds.RemoveAt(remIdx)
                    Next

                    laneBounds(primaryIdx) = (mergedLeft, mergedRight)
                    tracks(primaryIdx).Add(tbl)
                End If
            Next

            Dim orderedPairs = tracks.
                Select(Function(tr, idx) (Left:=laneBounds(idx).Left, Items:=tr.OrderBy(Function(t) t.TopPt).ThenBy(Function(t) t.LeftPt).ToList())).
                OrderBy(Function(p) p.Left).
                Select(Function(p) p.Items).
                ToList()
            Return orderedPairs
        End Function

        Private Shared Sub CompactSingleTablix(ByVal tbl As CompiledTablix, ByVal ratio As Double)
            For Each row In tbl.Rows
                Dim nestedCells = row.Cells.Where(Function(c) c.IsNestedTablix AndAlso c.NestedTablix IsNot Nothing).ToList()
                If nestedCells.Count > 0 Then
                    Dim maxNestedH As Double = 10.5
                    For Each nc In nestedCells
                        CompactSingleTablix(nc.NestedTablix, ratio)
                        maxNestedH = Math.Max(maxNestedH, nc.NestedTablix.HeightPt)
                    Next
                    row.MinContentHeightPt = Math.Max(row.MinContentHeightPt, maxNestedH)
                    row.HeightPt = Math.Max(row.MinContentHeightPt, Math.Round(maxNestedH, 2))
                Else
                    For Each cell In row.Cells
                        cell.PadTopPt = Math.Max(0.25, Math.Round(cell.PadTopPt * ratio, 2))
                        cell.PadBottomPt = Math.Max(0.25, Math.Round(cell.PadBottomPt * ratio, 2))
                        cell.LineHeightPt = Math.Max(Math.Round(cell.FontSizePt * 1.15, 2), Math.Round(cell.LineHeightPt * ratio, 2))
                    Next

                    Dim minSafeH As Double = Math.Max(
                        row.MinContentHeightPt,
                        GeometryAndLayoutSolver.EstimateRowHeightPt(row.Cells, tbl.ColumnWidthsPt, useMinPadding:=True))
                    Dim wrappedH As Double = GeometryAndLayoutSolver.EstimateRowHeightPt(row.Cells, tbl.ColumnWidthsPt, useMinPadding:=False)
                    Dim scaledH As Double = Math.Round(row.HeightPt * ratio, 2)

                    row.MinContentHeightPt = minSafeH
                    row.HeightPt = Math.Max(minSafeH, Math.Min(row.HeightPt, Math.Max(scaledH, wrappedH)))
                End If
            Next
            tbl.HeightPt = Math.Max(10.5, Math.Round(tbl.Rows.Sum(Function(r) r.HeightPt), 2))
        End Sub

        Private Shared Function CountPdfPages(ByVal pdfBytes As Byte()) As Integer
            Dim txt As String = Encoding.ASCII.GetString(pdfBytes)
            Dim matches = System.Text.RegularExpressions.Regex.Matches(txt, "/Type\s*/Page(?!s)\b")
            Return Math.Max(1, matches.Count)
        End Function

        Private Shared Function CreateDummyDataTable() As DataTable
            Dim dt As New DataTable("dsReport")
            dt.Columns.Add("DocumentTitle", GetType(String))
            Dim row = dt.NewRow()
            row("DocumentTitle") = String.Empty
            dt.Rows.Add(row)
            Return dt
        End Function
    End Class

    Public Module Program
        Public Sub Main(ByVal args As String())
            If args.Length < 3 Then
                Console.Error.WriteLine("Usage: ReportGen.VbCompiler <layout_ir.json> <output.rdlc> <output.pdf> [logical_fill.json]")
                Environment.Exit(2)
            End If

            Dim irPath As String = Path.GetFullPath(args(0))
            Dim outRdlc As String = Path.GetFullPath(args(1))
            Dim outPdf As String = Path.GetFullPath(args(2))

            Dim irDoc = JsonSerializer.Deserialize(Of LayoutIrDocument)(File.ReadAllText(irPath))
            If irDoc Is Nothing Then Throw New InvalidOperationException("Failed to deserialize layout_ir.json.")

            Dim state As New PipelineState With {
                .DocumentTemplate = Path.GetFileNameWithoutExtension(irPath),
                .SourceDocument = irDoc
            }

            Dim solver As New GeometryAndLayoutSolver()
            solver.SolveDocument(state)

            Dim fillInput As LogicalFillRuleInput = If(args.Length >= 4 AndAlso File.Exists(args(3)),
                JsonSerializer.Deserialize(Of LogicalFillRuleInput)(File.ReadAllText(args(3))),
                New LogicalFillRuleInput())
            Dim filler As New LogicalValueFiller()
            filler.FillLogicalValues(state, If(fillInput, New LogicalFillRuleInput()))

            LocalReportRendererAndOrchestrator.RenderWithParityCompaction(state, outRdlc, outPdf)

            Dim storePath As String = Path.Combine(Directory.GetCurrentDirectory(), "output", "vector-store", "vb-artifacts.json")
            Dim vectorStore As New AssistiveVectorArtifactStore(storePath)
            Dim saved = vectorStore.RecordSnapshot(state)

            Console.WriteLine($"VB_COMPILER_OK | Template={saved.Metadata.DocumentTemplate} | Pages={state.RenderedPageCount}/{irDoc.PageCount} | XSD={state.XsdValidationPassed} | ArtifactId={saved.Id}")
        End Sub
    End Module

End Namespace
