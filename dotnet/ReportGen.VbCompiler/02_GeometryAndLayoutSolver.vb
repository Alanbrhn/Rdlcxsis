Option Strict On
Option Explicit On

Imports System
Imports System.Collections.Generic
Imports System.Linq
Imports System.Text.RegularExpressions
Imports ReportGen.VbCompiler.Contracts

Namespace ReportGen.VbCompiler.Solver

    Public NotInheritable Class GeometryAndLayoutSolver
        Private Const MinGutterPt As Double = 6.0
        Private Const DedupTolPt As Double = 2.0
        Private Const BorderMatchTolPt As Double = 2.5
        Private Const ColonClusterTolPt As Double = 2.5
        Private Const StaircaseClusterTolPt As Double = 3.0
        Private Const BoldMergeXTolPt As Double = 4.0
        Private Const BaselineQuantPt As Double = 1.5
        Private Const LeadingRatioMax As Double = 1.65

        Private Shared ReadOnly StandaloneMarkerRegex As New Regex("^(\(\d+\)|\d+(?:\.\d+)*\.|[a-z]\.|[ivxlcdm]+\.|[•\u2022\-–*])$", RegexOptions.IgnoreCase Or RegexOptions.Compiled)
        Private Shared ReadOnly InlineMarkerRegex As New Regex("^(\(\d+\)|\d+(?:\.\d+)*\.|[a-z]\.|[ivxlcdm]+\.|[•\u2022\-–*])\s+(.+)$", RegexOptions.IgnoreCase Or RegexOptions.Compiled)
        Private Shared ReadOnly InlineColonRegex As New Regex("^(.{2,42}?)\s*([:=])\s+(.+)$", RegexOptions.Compiled)
        Private Shared ReadOnly PrefixColonRegex As New Regex("^([:=])\s+(.+)$", RegexOptions.Compiled)

        Private _nameSeq As Integer = 1

        ''' <summary>
        ''' Gates 1-3: Deterministic XY-Cut segmentation, 6 Geometric Portfolio Solvers (v3.3),
        ''' physical row cuts, independent stream Y-cursors, and exact ColSpan + RemoveAt invariants.
        ''' Zero hardcoded literals, product names, or page numbers.
        ''' </summary>
        Public Sub SolveDocument(ByVal state As PipelineState)
            If state Is Nothing Then Throw New ArgumentNullException(NameOf(state))
            state.CurrentGate = GateStage.Gate2Segmentation
            state.TraceLog.Add("Gate2: Starting deterministic visual sorting and XY-Cut segmentation.")

            Dim compiled As New List(Of CompiledTablix)()
            Dim pages = If(state.SourceDocument.Pages, New List(Of LayoutPageIr)()).OrderBy(Function(p) p.PageIndex).ToList()

            ' [FIX-01 / FIX-02] Measure per-page furniture consistency and derive chrome heights before body compilation
            InspectAndDerivePageFurniture(state, pages)

            For Each page In pages
                Dim printableW As Double = Math.Max(144.0, page.WidthPt - state.MarginLeftPt - state.MarginRightPt)
                Dim effectiveBodyMinY As Double = GetEffectiveBodyMinY(page, state.MarginTopPt)
                Dim footerMinY As Double = If(page.FooterSpans.Count > 0, page.FooterSpans.Min(Function(s) s.Y0), page.HeightPt - state.MarginBottomPt)

                Dim headerMaxY As Double = state.MarginTopPt + state.HeaderHeightPt
                If page.HeaderSpans.Count > 0 Then
                    headerMaxY = Math.Max(headerMaxY, page.HeaderSpans.Max(Function(s) s.Y1) + 1.5)
                End If
                For Each hl In page.HLines
                    If hl.Y0 >= state.MarginTopPt - 6.0 AndAlso hl.Y0 < effectiveBodyMinY - 1.0 Then
                        headerMaxY = Math.Max(headerMaxY, hl.Y1 + 1.0)
                    End If
                Next
                If page.HeaderLogoRect IsNot Nothing AndAlso Not String.IsNullOrWhiteSpace(page.HeaderLogoBase64) AndAlso page.HeaderLogoRect.Y1 <= effectiveBodyMinY - 1.0 Then
                    headerMaxY = Math.Max(headerMaxY, page.HeaderLogoRect.Y1 + 1.0)
                End If

                Dim bodyOriginY As Double = If(page.BodySpans.Count > 0 OrElse page.FillBanners.Count > 0,
                    Math.Max(state.MarginTopPt, Math.Min(effectiveBodyMinY - 0.5, headerMaxY)),
                    Math.Max(state.MarginTopPt, headerMaxY))

                ' [R-ARCH-01] Sort all body spans deterministically in visual order (quantized Y then X)
                Dim relSpans = page.BodySpans.
                    Select(Function(s) ShiftSpanOrigin(s, -state.MarginLeftPt, -bodyOriginY)).
                    OrderBy(Function(s) Math.Floor(s.Y0 / BaselineQuantPt) * BaselineQuantPt).
                    ThenBy(Function(s) s.X0).
                    ToList()

                ' [FIX-01] Filter header/footer separator lines and chrome primitives out BEFORE shifting origin
                Dim relHLines = DedupSegments(
                    page.HLines.
                        Where(Function(h) h.Y0 >= bodyOriginY - 1.5 AndAlso h.Y0 < footerMinY - 1.5).
                        Select(Function(h) ShiftLineOrigin(h, -state.MarginLeftPt, -bodyOriginY)).ToList(),
                    horizontal:=True)
                Dim relVLines = DedupSegments(
                    page.VLines.
                        Where(Function(v) v.Y1 >= bodyOriginY - 1.5 AndAlso v.Y0 < footerMinY - 1.5).
                        Select(Function(v) ShiftLineOrigin(v, -state.MarginLeftPt, -bodyOriginY)).ToList(),
                    horizontal:=False)
                Dim relBanners = DeduplicateFillBanners(
                    page.FillBanners.
                        Where(Function(b) b.Y1 >= bodyOriginY - 1.5 AndAlso b.Y0 < footerMinY - 1.5).
                        Select(Function(b) ShiftFillOrigin(b, -state.MarginLeftPt, -bodyOriginY)).
                        ToList())
                Dim relRowFills = page.RowFills.
                    Where(Function(r) r.Y1 >= bodyOriginY - 1.5 AndAlso r.Y0 < footerMinY - 1.5).
                    Select(Function(r) ShiftFillOrigin(r, -state.MarginLeftPt, -bodyOriginY)).
                    ToList()

                Dim pageTablixes = CompilePageSections(
                    page.PageIndex,
                    printableW,
                    relSpans,
                    relHLines,
                    relVLines,
                    relBanners,
                    relRowFills,
                    state.AppliedRules)

                compiled.AddRange(pageTablixes)
            Next

            ' [R-PB]: PageBreak ONLY on single top-most outer Tablix (min Top) where sourcePageIndex > 0
            EnforceSinglePageBreakRule(compiled, state.AppliedRules)

            state.CompiledTablixes = compiled
            state.CurrentGate = GateStage.Gate3Solver
            state.TraceLog.Add($"Gate3: Compiled {compiled.Count} top-level Tablix containers deterministically.")
        End Sub

        Private Shared Function GetEffectiveBodyMinY(ByVal page As LayoutPageIr, ByVal marginTopPt As Double) As Double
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

        Private Shared Sub InspectAndDerivePageFurniture(ByVal state As PipelineState, ByVal pages As List(Of LayoutPageIr))
            Dim desc As New FurnitureDescriptor()
            If pages.Count = 0 Then
                state.Furniture = desc
                state.HeaderHeightPt = 0.0
                state.FooterHeightPt = 0.0
                Return
            End If

            Dim minReqPages As Integer = Math.Max(1, CInt(Math.Ceiling(pages.Count * 0.8)))
            Dim headerSigs As New List(Of String)()
            Dim headerPages As New List(Of LayoutPageIr)()
            Dim maxHeaderBottomY As Double = state.MarginTopPt
            Dim minAllowedHeaderH As Double = Double.MaxValue

            For Each p In pages
                Dim bodyMinY As Double = GetEffectiveBodyMinY(p, state.MarginTopPt)
                If p.BodySpans.Count > 0 OrElse p.FillBanners.Count > 0 Then
                    minAllowedHeaderH = Math.Min(minAllowedHeaderH, bodyMinY - state.MarginTopPt - 0.5)
                End If

                Dim hasLogo As Boolean = Not String.IsNullOrWhiteSpace(p.HeaderLogoBase64) AndAlso p.HeaderLogoRect IsNot Nothing
                Dim hdrTextSig As String = String.Join(" ", p.HeaderSpans.
                    OrderBy(Function(s) Math.Floor(s.Y0 / BaselineQuantPt) * BaselineQuantPt).
                    ThenBy(Function(s) s.X0).
                    Select(Function(s) s.Text.Trim())).Trim()

                If hasLogo OrElse Not String.IsNullOrWhiteSpace(hdrTextSig) Then
                    headerPages.Add(p)
                    headerSigs.Add(hdrTextSig)
                    Dim pageChromeBottom As Double = state.MarginTopPt
                    If p.HeaderSpans.Count > 0 Then
                        pageChromeBottom = Math.Max(pageChromeBottom, p.HeaderSpans.Max(Function(s) s.Y1))
                    End If
                    For Each hl In p.HLines
                        If hl.Y0 >= state.MarginTopPt - 6.0 AndAlso hl.Y0 < bodyMinY - 1.0 Then
                            pageChromeBottom = Math.Max(pageChromeBottom, hl.Y1)
                        End If
                    Next
                    ' Avoid oversized logo crop boxes inflating PageHeader over body start when header text/divider already bounds it
                    If hasLogo AndAlso p.HeaderLogoRect IsNot Nothing Then
                        If pageChromeBottom <= state.MarginTopPt AndAlso p.HeaderLogoRect.Y1 <= bodyMinY + 2.0 Then
                            pageChromeBottom = Math.Max(pageChromeBottom, p.HeaderLogoRect.Y1)
                        ElseIf p.HeaderLogoRect.Y1 <= bodyMinY - 1.0 Then
                            pageChromeBottom = Math.Max(pageChromeBottom, p.HeaderLogoRect.Y1)
                        End If
                    End If
                    maxHeaderBottomY = Math.Max(maxHeaderBottomY, pageChromeBottom)
                End If
            Next

            Dim distinctHeaderSigs = headerSigs.Distinct(StringComparer.Ordinal).ToList()
            If headerPages.Count >= minReqPages AndAlso distinctHeaderSigs.Count <= 1 Then
                Dim rep = headerPages(0)
                Dim repBodyMinY As Double = GetEffectiveBodyMinY(rep, state.MarginTopPt)
                Dim logoPage = headerPages.FirstOrDefault(Function(hp) Not String.IsNullOrWhiteSpace(hp.HeaderLogoBase64) AndAlso hp.HeaderLogoRect IsNot Nothing)
                Dim rawHeaderH As Double = maxHeaderBottomY - state.MarginTopPt + 1.5
                Dim boundedHeaderH As Double = If(minAllowedHeaderH >= 16.0 AndAlso minAllowedHeaderH < Double.MaxValue,
                    Math.Min(rawHeaderH, minAllowedHeaderH),
                    rawHeaderH)

                desc.HasConsistentHeader = True
                desc.HeaderHeightPt = Math.Clamp(Math.Round(boundedHeaderH, 2), 16.0, 86.0)
                If logoPage IsNot Nothing Then
                    desc.HasHeaderLogo = True
                    desc.HeaderLogoBase64 = logoPage.HeaderLogoBase64
                    desc.HeaderLogoRect = New RectBoxIr With {
                        .X0 = Math.Max(0.0, logoPage.HeaderLogoRect.X0 - state.MarginLeftPt),
                        .Y0 = Math.Max(0.0, logoPage.HeaderLogoRect.Y0 - state.MarginTopPt),
                        .X1 = Math.Max(12.0, logoPage.HeaderLogoRect.X1 - state.MarginLeftPt),
                        .Y1 = Math.Max(10.0, Math.Min(desc.HeaderHeightPt - 1.5, logoPage.HeaderLogoRect.Y1 - state.MarginTopPt))
                    }
                End If
                desc.HeaderTitleSpans = rep.HeaderSpans.
                    OrderBy(Function(s) Math.Floor(s.Y0 / BaselineQuantPt) * BaselineQuantPt).
                    ThenBy(Function(s) s.X0).
                    Select(Function(s) ShiftSpanOrigin(s, -state.MarginLeftPt, -state.MarginTopPt)).
                    ToList()
                desc.HeaderDividerLines = DedupSegments(
                    rep.HLines.
                        Where(Function(h) h.Y0 >= state.MarginTopPt - 6.0 AndAlso h.Y0 < repBodyMinY - 1.0).
                        Select(Function(h) ShiftLineOrigin(h, -state.MarginLeftPt, -state.MarginTopPt)).
                        ToList(),
                    horizontal:=True)
                state.AppliedRules.Add("[FIX-01-HEADER]")
            ElseIf headerPages.Count > 0 Then
                desc.HasConsistentHeader = False
                desc.HeaderHeightPt = 0.0
                Dim msg As String = $"FIX-01: Per-page headers differed across {distinctHeaderSigs.Count} variant(s) ({headerPages.Count}/{pages.Count} pages); global <PageHeader> suppressed to prevent cross-page mismatch."
                desc.Diagnostics.Add(msg)
                state.TraceLog.Add(msg)
            End If

            ' Footer inspection & dynamic page counter pattern detection (no hardcoded language strings)
            Dim footerPages = pages.Where(Function(p) p.FooterSpans.Count > 0).ToList()
            If footerPages.Count >= minReqPages Then
                Dim minFtrY0 As Double = footerPages.Min(Function(p) p.FooterSpans.Min(Function(s) s.Y0))
                Dim maxFtrY1 As Double = footerPages.Max(Function(p) p.FooterSpans.Max(Function(s) s.Y1))
                Dim minFtrX0 As Double = footerPages.Min(Function(p) p.FooterSpans.Min(Function(s) s.X0))
                Dim maxFtrX1 As Double = footerPages.Max(Function(p) p.FooterSpans.Max(Function(s) s.X1))

                Dim twoNumRx As New Regex("^(?<pre>.*?)(?<cur>\d+)(?<mid>.*?)(?<tot>\d+)(?<suf>.*)$", RegexOptions.Compiled)
                Dim oneNumRx As New Regex("^(?<pre>.*?)(?<cur>\d+)(?<suf>.*)$", RegexOptions.Compiled)

                Dim isTwoNumCounter As Boolean = footerPages.Count >= 2
                Dim pre2 As String = Nothing, mid2 As String = Nothing, suf2 As String = Nothing
                For Each fp In footerPages
                    Dim fTxt = String.Join(" ", fp.FooterSpans.OrderBy(Function(s) s.X0).Select(Function(s) s.Text.Trim())).Trim()
                    Dim m = twoNumRx.Match(fTxt)
                    Dim curNum As Integer = 0, totNum As Integer = 0
                    If Not m.Success OrElse Not Integer.TryParse(m.Groups("cur").Value, curNum) OrElse Not Integer.TryParse(m.Groups("tot").Value, totNum) OrElse curNum <> fp.PageIndex + 1 OrElse totNum <> pages.Count Then
                        isTwoNumCounter = False
                        Exit For
                    End If
                    If pre2 Is Nothing Then
                        pre2 = m.Groups("pre").Value
                        mid2 = m.Groups("mid").Value
                        suf2 = m.Groups("suf").Value
                    ElseIf Not String.Equals(pre2, m.Groups("pre").Value, StringComparison.Ordinal) OrElse
                           Not String.Equals(mid2, m.Groups("mid").Value, StringComparison.Ordinal) OrElse
                           Not String.Equals(suf2, m.Groups("suf").Value, StringComparison.Ordinal) Then
                        isTwoNumCounter = False
                        Exit For
                    End If
                Next

                Dim isOneNumCounter As Boolean = (Not isTwoNumCounter) AndAlso footerPages.Count >= 2
                Dim pre1 As String = Nothing, suf1 As String = Nothing
                If isOneNumCounter Then
                    For Each fp In footerPages
                        Dim fTxt = String.Join(" ", fp.FooterSpans.OrderBy(Function(s) s.X0).Select(Function(s) s.Text.Trim())).Trim()
                        Dim m = oneNumRx.Match(fTxt)
                        Dim curNum As Integer = 0
                        If Not m.Success OrElse Not Integer.TryParse(m.Groups("cur").Value, curNum) OrElse curNum <> fp.PageIndex + 1 Then
                            isOneNumCounter = False
                            Exit For
                        End If
                        If pre1 Is Nothing Then
                            pre1 = m.Groups("pre").Value
                            suf1 = m.Groups("suf").Value
                        ElseIf Not String.Equals(pre1, m.Groups("pre").Value, StringComparison.Ordinal) OrElse
                               Not String.Equals(suf1, m.Groups("suf").Value, StringComparison.Ordinal) Then
                            isOneNumCounter = False
                            Exit For
                        End If
                    Next
                End If

                Dim staticFtrTexts = footerPages.Select(Function(fp) String.Join(" ", fp.FooterSpans.OrderBy(Function(s) s.X0).Select(Function(s) s.Text.Trim())).Trim()).Distinct(StringComparer.Ordinal).ToList()

                If isTwoNumCounter OrElse isOneNumCounter Then
                    desc.HasConsistentFooter = True
                    desc.IsDynamicPageCounter = True
                    desc.FooterCounterHasTotal = isTwoNumCounter
                    desc.FooterCounterPrefix = If(isTwoNumCounter, If(pre2, String.Empty), If(pre1, String.Empty))
                    desc.FooterCounterMid = If(isTwoNumCounter, If(mid2, String.Empty), String.Empty)
                    desc.FooterCounterSuffix = If(isTwoNumCounter, If(suf2, String.Empty), If(suf1, String.Empty))
                    desc.FooterHeightPt = Math.Clamp(Math.Round((maxFtrY1 - minFtrY0) + 8.0, 2), 16.0, 48.0)
                    desc.FooterBoundsPt = New RectBoxIr With {
                        .X0 = Math.Max(0.0, minFtrX0 - state.MarginLeftPt),
                        .Y0 = 2.0,
                        .X1 = Math.Max(24.0, maxFtrX1 - state.MarginLeftPt),
                        .Y1 = Math.Max(12.0, (maxFtrY1 - minFtrY0) + 4.0)
                    }
                    desc.StaticFooterSpans = footerPages(0).FooterSpans.OrderBy(Function(s) s.X0).ToList()
                    state.AppliedRules.Add("[FIX-01-FOOTER-COUNTER]")
                ElseIf staticFtrTexts.Count = 1 Then
                    desc.HasConsistentFooter = True
                    desc.IsDynamicPageCounter = False
                    desc.FooterHeightPt = Math.Clamp(Math.Round((maxFtrY1 - minFtrY0) + 8.0, 2), 16.0, 48.0)
                    desc.FooterBoundsPt = New RectBoxIr With {
                        .X0 = Math.Max(0.0, minFtrX0 - state.MarginLeftPt),
                        .Y0 = 2.0,
                        .X1 = Math.Max(24.0, maxFtrX1 - state.MarginLeftPt),
                        .Y1 = Math.Max(12.0, (maxFtrY1 - minFtrY0) + 4.0)
                    }
                    desc.StaticFooterSpans = footerPages(0).FooterSpans.OrderBy(Function(s) s.X0).ToList()
                    state.AppliedRules.Add("[FIX-01-FOOTER-STATIC]")
                Else
                    desc.HasConsistentFooter = False
                    desc.FooterHeightPt = 0.0
                    Dim msg As String = $"FIX-01: Footer text varied across {staticFtrTexts.Count} non-counter pattern(s); global <PageFooter> suppressed."
                    desc.Diagnostics.Add(msg)
                    state.TraceLog.Add(msg)
                End If
            End If

            state.Furniture = desc
            state.HeaderHeightPt = desc.HeaderHeightPt
            state.FooterHeightPt = desc.FooterHeightPt
        End Sub

        Private Shared Function DeduplicateFillBanners(ByVal banners As List(Of FillBoxIr)) As List(Of FillBoxIr)
            If banners Is Nothing OrElse banners.Count <= 1 Then
                Return If(banners, New List(Of FillBoxIr)())
            End If

            Dim ordered = banners.
                OrderByDescending(Function(b) b.Width * b.Height).
                ThenBy(Function(b) b.Y0).
                ThenBy(Function(b) b.X0).
                ToList()
            Dim kept As New List(Of FillBoxIr)()

            For Each b In ordered
                Dim bArea As Double = Math.Max(1.0, b.Width * b.Height)
                Dim isNestedDup As Boolean = kept.Any(Function(k)
                                                          Dim ovX As Double = Math.Min(k.X1, b.X1) - Math.Max(k.X0, b.X0)
                                                          Dim ovY As Double = Math.Min(k.Y1, b.Y1) - Math.Max(k.Y0, b.Y0)
                                                          If ovX <= 0.0 OrElse ovY <= 0.0 Then Return False
                                                          Dim compatibleFill As Boolean = Math.Abs(k.Luminance - b.Luminance) <= 0.18 OrElse (k.Luminance < 0.72 AndAlso b.Luminance < 0.72)
                                                          Return compatibleFill AndAlso ((ovX * ovY) / bArea) >= 0.55
                                                      End Function)
                If Not isNestedDup Then
                    kept.Add(b)
                End If
            Next

            Return kept.OrderBy(Function(b) b.Y0).ThenBy(Function(b) b.X0).ToList()
        End Function

        Private Shared Function ExtractBannerPayload(
            ByVal banner As FillBoxIr,
            ByVal spans As List(Of TextSpanIr),
            ByVal usedSpanSet As HashSet(Of TextSpanIr)) As (Text As String, Centered As Boolean, InsideSpans As List(Of TextSpanIr))

            If banner Is Nothing Then Return (String.Empty, False, New List(Of TextSpanIr)())
            Dim insideBanner = spans.Where(Function(s) Not usedSpanSet.Contains(s) AndAlso
                                                       s.CenterY >= banner.Y0 - 2.0 AndAlso s.CenterY <= banner.Y1 + 2.0 AndAlso
                                                       s.CenterX >= banner.X0 - 3.0 AndAlso s.CenterX <= banner.X1 + 3.0).
                OrderBy(Function(s) Math.Floor(s.Y0 / BaselineQuantPt) * BaselineQuantPt).
                ThenBy(Function(s) s.X0).
                ToList()
            For Each bs In insideBanner
                usedSpanSet.Add(bs)
            Next

            Dim bannerText As String = JoinCellSpans(insideBanner)
            Dim bannerCentered As Boolean = False
            If insideBanner.Count > 0 Then
                Dim bMinX As Double = insideBanner.Min(Function(s) s.X0)
                Dim bMaxX As Double = insideBanner.Max(Function(s) s.X1)
                Dim leftPad As Double = bMinX - banner.X0
                Dim rightPad As Double = banner.X1 - bMaxX
                bannerCentered = leftPad >= 8.0 AndAlso rightPad >= 8.0 AndAlso Math.Abs(leftPad - rightPad) <= Math.Max(10.0, banner.Width * 0.08)
            End If
            Return (bannerText, bannerCentered, insideBanner)
        End Function

        Private Function CompilePageSections(
            ByVal pageIndex As Integer,
            ByVal printableW As Double,
            ByVal spans As List(Of TextSpanIr),
            ByVal hLines As List(Of LineSegmentIr),
            ByVal vLines As List(Of LineSegmentIr),
            ByVal banners As List(Of FillBoxIr),
            ByVal rowFills As List(Of FillBoxIr),
            ByVal rules As HashSet(Of String)) As List(Of CompiledTablix)

            Dim output As New List(Of CompiledTablix)()
            Dim usedSpanSet As New HashSet(Of TextSpanIr)()

            ' Partition deduplicated banners into full-width dark banners vs track/nested banners
            Dim fullBanners = banners.Where(Function(b) b.Width >= printableW * 0.85).OrderBy(Function(b) b.Y0).ToList()
            Dim trackBanners = banners.Where(Function(b) b.Width < printableW * 0.85).OrderBy(Function(b) b.Y0).ThenBy(Function(b) b.X0).ToList()
            Dim fullYBounds As New List(Of Double)()
            For Each fb In fullBanners
                fullYBounds.Add(fb.Y0)
            Next
            fullYBounds.Add(Double.PositiveInfinity)

            Dim cursorTopPt As Double = 0.0
            Dim prevCutY As Double = Double.NegativeInfinity

            For idx As Integer = 0 To fullYBounds.Count - 1
                Dim nextCutY As Double = fullYBounds(idx)
                Dim activeBanner As FillBoxIr = If(idx > 0, fullBanners(idx - 1), Nothing)
                Dim bandMinY As Double = If(activeBanner IsNot Nothing, activeBanner.Y1, prevCutY)

                Dim bannerText As String = String.Empty
                Dim bannerCentered As Boolean = False
                Dim bannerInsideSpans As List(Of TextSpanIr) = Nothing
                If activeBanner IsNot Nothing Then
                    Dim payload = ExtractBannerPayload(activeBanner, spans, usedSpanSet)
                    bannerText = payload.Text
                    bannerCentered = payload.Centered
                    bannerInsideSpans = payload.InsideSpans
                End If

                Dim bandSpans = spans.Where(Function(s) s.CenterY >= bandMinY - 1.5 AndAlso s.CenterY < nextCutY - 1.0 AndAlso Not usedSpanSet.Contains(s)).ToList()
                Dim bandBanners = trackBanners.Where(Function(b) b.Y1 >= bandMinY - 2.0 AndAlso b.Y0 < nextCutY - 1.0).ToList()
                Dim bandH = hLines.Where(Function(h) h.Y0 >= bandMinY - 2.0 AndAlso h.Y0 < nextCutY).ToList()
                Dim bandV = vLines.Where(Function(v) v.Y1 >= bandMinY - 2.0 AndAlso v.Y0 < nextCutY).ToList()
                Dim bandRF = rowFills.Where(Function(rf) rf.Y1 >= bandMinY - 2.0 AndAlso rf.Y0 < nextCutY).ToList()

                If activeBanner Is Nothing AndAlso bandSpans.Count = 0 AndAlso bandBanners.Count = 0 Then
                    prevCutY = nextCutY
                    Continue For
                End If

                ' Check [R-PARENT-NESTED]: Dark full-width banner over balanced dual-track streams
                Dim parentGutter As Double = 0.0
                If activeBanner IsNot Nothing AndAlso activeBanner.Luminance < 0.72 AndAlso TryDetectBalancedGutter(bandSpans, bandV, bandH, printableW, parentGutter) Then
                    rules.Add("[R-PARENT-NESTED]")
                    Dim nestedTbl = BuildParentNestedTablix(pageIndex, activeBanner, bannerText, bannerCentered, bannerInsideSpans, bandSpans, bandH, bandV, bandBanners, bandRF, printableW, parentGutter, cursorTopPt, rules)
                    output.Add(nestedTbl)
                    cursorTopPt = nestedTbl.TopPt + nestedTbl.HeightPt + 4.0
                    prevCutY = nextCutY
                    Continue For
                End If

                ' Check [R-DUAL-TRACK] without parent banner
                Dim dualGutter As Double = 0.0
                If activeBanner Is Nothing AndAlso TryDetectBalancedGutter(bandSpans, bandV, bandH, printableW, dualGutter) Then
                    rules.Add("[R-DUAL-TRACK]")
                    Dim pair = BuildDualTrackPair(pageIndex, bandSpans, bandH, bandV, bandBanners, bandRF, printableW, dualGutter, cursorTopPt, rules)
                    output.AddRange(pair.LeftTablixes)
                    output.AddRange(pair.RightTablixes)
                    Dim leftBottom As Double = If(pair.LeftTablixes.Count > 0, pair.LeftTablixes.Max(Function(t) t.TopPt + t.HeightPt), cursorTopPt)
                    Dim rightBottom As Double = If(pair.RightTablixes.Count > 0, pair.RightTablixes.Max(Function(t) t.TopPt + t.HeightPt), cursorTopPt)
                    cursorTopPt = Math.Max(leftBottom, rightBottom) + 4.0
                    prevCutY = nextCutY
                    Continue For
                End If

                ' Standard full-width section (handles optional sub-banners inside single track cleanly)
                If bandBanners.Count > 0 AndAlso activeBanner Is Nothing Then
                    Dim trackSeq = CompileTrackWithSubBanners(pageIndex, bandSpans, bandH, bandV, bandBanners, bandRF, 0.0, printableW, cursorTopPt, False, False, rules)
                    output.AddRange(trackSeq)
                    If trackSeq.Count > 0 Then
                        cursorTopPt = trackSeq.Max(Function(t) t.TopPt + t.HeightPt) + 4.0
                    End If
                Else
                    Dim singleTbl = CompileSingleContainer(pageIndex, activeBanner, bannerText, bannerCentered, bannerInsideSpans, bandSpans, bandH, bandV, bandRF, 0.0, printableW, cursorTopPt, False, False, False, rules)
                    output.Add(singleTbl)
                    cursorTopPt = singleTbl.TopPt + singleTbl.HeightPt + 4.0
                End If
                prevCutY = nextCutY
            Next

            Return output
        End Function

        ''' <summary>
        ''' Balanced multi-role gutter detector ([R-PARENT-NESTED] / [R-DUAL-TRACK]):
        ''' Scores candidate gutters so it picks the true track divider (both sides carry labels/operators
        ''' or >=2 VLines) instead of splitting inside a wide Label-to-Value gap.
        ''' </summary>
        Private Function TryDetectBalancedGutter(
            ByVal spans As List(Of TextSpanIr),
            ByVal vLines As List(Of LineSegmentIr),
            ByVal hLines As List(Of LineSegmentIr),
            ByVal widthPt As Double,
            ByRef gutterXPt As Double) As Boolean

            gutterXPt = widthPt / 2.0
            If spans.Count < 4 Then Return False
            If spans.Any(Function(s) s.Width >= widthPt * 0.68) OrElse hLines.Any(Function(h) h.Width >= widthPt * 0.68) Then
                Return False
            End If

            Dim intervals = spans.Select(Function(s) (X0:=s.X0, X1:=s.X1)).OrderBy(Function(iv) iv.X0).ToList()
            Dim merged As New List(Of (X0 As Double, X1 As Double)) From {intervals(0)}
            For i As Integer = 1 To intervals.Count - 1
                Dim cur = intervals(i)
                Dim last = merged(merged.Count - 1)
                If cur.X0 <= last.X1 + 3.0 Then
                    merged(merged.Count - 1) = (last.X0, Math.Max(last.X1, cur.X1))
                Else
                    merged.Add(cur)
                End If
            Next

            Dim bestScore As Double = Double.NegativeInfinity
            Dim bestCenter As Double = 0.0

            For i As Integer = 0 To merged.Count - 2
                Dim gap As Double = merged(i + 1).X0 - merged(i).X1
                Dim center As Double = (merged(i).X1 + merged(i + 1).X0) / 2.0
                If gap < MinGutterPt OrElse center < widthPt * 0.25 OrElse center > widthPt * 0.75 Then Continue For

                Dim anyCrossing As Boolean = spans.Any(Function(s) s.X0 < center - 1.5 AndAlso s.X1 > center + 1.5)
                If anyCrossing Then Continue For

                Dim leftSpans = spans.Where(Function(s) s.CenterX < center).ToList()
                Dim rightSpans = spans.Where(Function(s) s.CenterX >= center).ToList()
                If leftSpans.Count < 2 OrElse rightSpans.Count < 2 Then Continue For

                ' Require overlapping Y bands so top/bottom blocks aren't mistaken for side-by-side tracks
                Dim overlapY As Double = Math.Min(leftSpans.Max(Function(s) s.Y1), rightSpans.Max(Function(s) s.Y1)) -
                                         Math.Max(leftSpans.Min(Function(s) s.Y0), rightSpans.Min(Function(s) s.Y0))
                If overlapY <= -10.0 Then Continue For

                Dim leftV As Integer = vLines.Count(Function(v) v.X0 < center)
                Dim rightV As Integer = vLines.Count(Function(v) v.X0 > center)
                Dim leftOps = FindAlignedOperatorXs(leftSpans)
                Dim rightOps = FindAlignedOperatorXs(rightSpans)

                ' Reject intra-KV splits where rightSide starts directly at ':' without any labels left of ':'
                Dim rightStartsColonOnly As Boolean = rightOps.Count >= 1 AndAlso Not rightSpans.Any(Function(s) s.X1 <= rightOps(0) - 2.0 AndAlso Not PrefixColonRegex.IsMatch(s.Text.Trim()))
                If rightStartsColonOnly AndAlso (leftV < 2 OrElse rightV < 2) Then Continue For

                Dim hasPaired As Boolean = (leftV >= 2 AndAlso rightV >= 2) OrElse (leftOps.Count >= 1 AndAlso rightOps.Count >= 1) OrElse (leftSpans.Count >= 3 AndAlso rightSpans.Count >= 3)
                If Not hasPaired Then Continue For

                Dim score As Double = gap + (If(leftOps.Count >= 1 AndAlso rightOps.Count >= 1, 60.0, 0.0)) + (If(leftV >= 2 AndAlso rightV >= 2, 50.0, 0.0)) + Math.Min(leftSpans.Count, rightSpans.Count) * 3.0 - Math.Abs(center - widthPt / 2.0) * 1.4
                If score > bestScore Then
                    bestScore = score
                    bestCenter = center
                End If
            Next

            If bestScore > 0.0 Then
                gutterXPt = Math.Round(bestCenter, 2)
                Return True
            End If
            Return False
        End Function

        Private Function BuildParentNestedTablix(
            ByVal pageIndex As Integer,
            ByVal banner As FillBoxIr,
            ByVal bannerText As String,
            ByVal bannerCentered As Boolean,
            ByVal bannerInsideSpans As List(Of TextSpanIr),
            ByVal spans As List(Of TextSpanIr),
            ByVal hLines As List(Of LineSegmentIr),
            ByVal vLines As List(Of LineSegmentIr),
            ByVal trackBanners As List(Of FillBoxIr),
            ByVal rowFills As List(Of FillBoxIr),
            ByVal widthPt As Double,
            ByVal gutterXPt As Double,
            ByVal topPt As Double,
            ByVal rules As HashSet(Of String)) As CompiledTablix

            Dim halfGap As Double = MinGutterPt / 2.0
            Dim leftW As Double = Math.Round(Math.Clamp(gutterXPt - halfGap, 72.0, widthPt - 72.0 - MinGutterPt), 2)
            Dim rightLeft As Double = Math.Round(leftW + MinGutterPt, 2)
            Dim rightW As Double = Math.Round(Math.Max(72.0, widthPt - rightLeft), 2)

            Dim usedNested As New HashSet(Of TextSpanIr)()
            Dim leftSpans = spans.Where(Function(s) s.CenterX < gutterXPt).ToList()
            Dim leftTopBanner = trackBanners.Where(Function(b) (b.X0 + b.X1) / 2.0 < gutterXPt).OrderBy(Function(b) b.Y0).FirstOrDefault()
            Dim leftBText As String = String.Empty
            Dim leftBCentered As Boolean = False
            Dim leftBSpans As List(Of TextSpanIr) = Nothing
            If leftTopBanner IsNot Nothing Then
                Dim lp = ExtractBannerPayload(leftTopBanner, leftSpans, usedNested)
                leftBText = lp.Text
                leftBCentered = lp.Centered
                leftBSpans = lp.InsideSpans
                leftSpans = leftSpans.Where(Function(s) Not usedNested.Contains(s)).ToList()
            End If

            Dim rightSpans = spans.Where(Function(s) s.CenterX >= gutterXPt).Select(Function(s) ShiftSpanOrigin(s, -rightLeft, 0.0)).ToList()
            Dim rightTopBanner = trackBanners.Where(Function(b) (b.X0 + b.X1) / 2.0 >= gutterXPt).OrderBy(Function(b) b.Y0).Select(Function(b) ShiftFillOrigin(b, -rightLeft, 0.0)).FirstOrDefault()
            Dim rightBText As String = String.Empty
            Dim rightBCentered As Boolean = False
            Dim rightBSpans As List(Of TextSpanIr) = Nothing
            If rightTopBanner IsNot Nothing Then
                Dim rp = ExtractBannerPayload(rightTopBanner, rightSpans, usedNested)
                rightBText = rp.Text
                rightBCentered = rp.Centered
                rightBSpans = rp.InsideSpans
                rightSpans = rightSpans.Where(Function(s) Not usedNested.Contains(s)).ToList()
            End If

            Dim leftChild = CompileSingleContainer(
                pageIndex, leftTopBanner, leftBText, leftBCentered, leftBSpans,
                leftSpans,
                hLines.Where(Function(h) h.X1 <= gutterXPt + 2.0).ToList(),
                vLines.Where(Function(v) v.X0 < gutterXPt).ToList(),
                rowFills.Where(Function(r) r.X1 <= gutterXPt + 2.0).ToList(),
                0.0, leftW, 0.0, True, False, False, rules)

            Dim rightChild = CompileSingleContainer(
                pageIndex, rightTopBanner, rightBText, rightBCentered, rightBSpans,
                rightSpans,
                hLines.Where(Function(h) h.X0 >= gutterXPt - 2.0).Select(Function(h) ShiftLineOrigin(h, -rightLeft, 0.0)).ToList(),
                vLines.Where(Function(v) v.X0 >= gutterXPt).Select(Function(v) ShiftLineOrigin(v, -rightLeft, 0.0)).ToList(),
                rowFills.Where(Function(r) r.X0 >= gutterXPt - 2.0).Select(Function(r) ShiftFillOrigin(r, -rightLeft, 0.0)).ToList(),
                0.0, Math.Max(72.0, widthPt - rightLeft), 0.0, True, True, False, rules)

            Dim bannerH As Double = Math.Max(15.0, Math.Round(banner.Height, 2))
            Dim bodyH As Double = Math.Max(18.0, Math.Max(leftChild.HeightPt, rightChild.HeightPt))

            Dim r0 As New CompiledRow With {
                .HeightPt = bannerH,
                .MinContentHeightPt = bannerH,
                .IsHeaderRow = True,
                .Cells = New List(Of CompiledCell) From {BuildBannerCell(banner, bannerText, 2, bannerCentered, bannerInsideSpans)}
            }
            Dim r1 As New CompiledRow With {
                .HeightPt = bodyH,
                .MinContentHeightPt = bodyH,
                .Cells = New List(Of CompiledCell) From {
                    New CompiledCell With {.Name = NextName("NestedLeft"), .ColSpan = 1, .NestedTablix = leftChild},
                    New CompiledCell With {.Name = NextName("NestedRight"), .ColSpan = 1, .NestedTablix = rightChild}
                }
            }

            Return New CompiledTablix With {
                .Name = NextName($"Tablix_P{pageIndex + 1}_ParentNested"),
                .SourcePageIndex = pageIndex,
                .Strategy = SolverStrategyKind.ParentNestedBannerGrid,
                .BorderMode = BorderRuleKind.None,
                .TopPt = topPt,
                .LeftPt = 0.0,
                .WidthPt = widthPt,
                .HeightPt = bannerH + bodyH,
                .ColumnWidthsPt = New List(Of Double) From {leftW, rightW},
                .Rows = New List(Of CompiledRow) From {r0, r1}
            }
        End Function

        Private Function BuildDualTrackPair(
            ByVal pageIndex As Integer,
            ByVal spans As List(Of TextSpanIr),
            ByVal hLines As List(Of LineSegmentIr),
            ByVal vLines As List(Of LineSegmentIr),
            ByVal trackBanners As List(Of FillBoxIr),
            ByVal rowFills As List(Of FillBoxIr),
            ByVal widthPt As Double,
            ByVal gutterXPt As Double,
            ByVal topPt As Double,
            ByVal rules As HashSet(Of String)) As (LeftTablixes As List(Of CompiledTablix), RightTablixes As List(Of CompiledTablix))

            Dim halfGap As Double = MinGutterPt / 2.0
            Dim leftW As Double = Math.Round(Math.Clamp(gutterXPt - halfGap, 72.0, widthPt - 72.0 - MinGutterPt), 2)
            Dim rightLeft As Double = Math.Round(leftW + MinGutterPt, 2)
            Dim rightW As Double = Math.Round(Math.Max(72.0, widthPt - rightLeft), 2)

            Dim leftTablixes = CompileTrackWithSubBanners(
                pageIndex,
                spans.Where(Function(s) s.CenterX < gutterXPt).ToList(),
                hLines.Where(Function(h) h.X1 <= gutterXPt + 2.0).ToList(),
                vLines.Where(Function(v) v.X0 < gutterXPt).ToList(),
                trackBanners.Where(Function(b) (b.X0 + b.X1) / 2.0 < gutterXPt).ToList(),
                rowFills.Where(Function(r) r.X1 <= gutterXPt + 2.0).ToList(),
                0.0, leftW, topPt, isNested:=False, isRightTrack:=False, rules)

            Dim rightTablixes = CompileTrackWithSubBanners(
                pageIndex,
                spans.Where(Function(s) s.CenterX >= gutterXPt).Select(Function(s) ShiftSpanOrigin(s, -rightLeft, 0.0)).ToList(),
                hLines.Where(Function(h) h.X0 >= gutterXPt - 2.0).Select(Function(h) ShiftLineOrigin(h, -rightLeft, 0.0)).ToList(),
                vLines.Where(Function(v) v.X0 >= gutterXPt).Select(Function(v) ShiftLineOrigin(v, -rightLeft, 0.0)).ToList(),
                trackBanners.Where(Function(b) (b.X0 + b.X1) / 2.0 >= gutterXPt).Select(Function(b) ShiftFillOrigin(b, -rightLeft, 0.0)).ToList(),
                rowFills.Where(Function(r) r.X0 >= gutterXPt - 2.0).Select(Function(r) ShiftFillOrigin(r, -rightLeft, 0.0)).ToList(),
                rightLeft, rightW, topPt, isNested:=False, isRightTrack:=True, rules)

            Return (leftTablixes, rightTablixes)
        End Function

        Private Function CompileTrackWithSubBanners(
            ByVal pageIndex As Integer,
            ByVal spans As List(Of TextSpanIr),
            ByVal hLines As List(Of LineSegmentIr),
            ByVal vLines As List(Of LineSegmentIr),
            ByVal trackBanners As List(Of FillBoxIr),
            ByVal rowFills As List(Of FillBoxIr),
            ByVal leftPt As Double,
            ByVal widthPt As Double,
            ByVal startTopPt As Double,
            ByVal isNested As Boolean,
            ByVal isRightTrack As Boolean,
            ByVal rules As HashSet(Of String)) As List(Of CompiledTablix)

            Dim orderedBanners = DeduplicateFillBanners(trackBanners)
            If orderedBanners.Count = 0 Then
                Return New List(Of CompiledTablix) From {
                    CompileSingleContainer(pageIndex, Nothing, String.Empty, False, Nothing, spans, hLines, vLines, rowFills, leftPt, widthPt, startTopPt, isNested, isRightTrack, False, rules)
                }
            End If

            Dim outList As New List(Of CompiledTablix)()
            Dim usedSpanSet As New HashSet(Of TextSpanIr)()
            Dim yBounds As New List(Of Double)()
            For Each tb In orderedBanners
                yBounds.Add(tb.Y0)
            Next
            yBounds.Add(Double.PositiveInfinity)

            Dim curTop As Double = startTopPt
            Dim prevCutY As Double = Double.NegativeInfinity

            For idx As Integer = 0 To yBounds.Count - 1
                Dim nextCutY As Double = yBounds(idx)
                Dim activeBanner As FillBoxIr = If(idx > 0, orderedBanners(idx - 1), Nothing)
                Dim bandMinY As Double = If(activeBanner IsNot Nothing, activeBanner.Y1, prevCutY)

                Dim bText As String = String.Empty
                Dim bCentered As Boolean = False
                Dim bSpans As List(Of TextSpanIr) = Nothing
                If activeBanner IsNot Nothing Then
                    Dim payload = ExtractBannerPayload(activeBanner, spans, usedSpanSet)
                    bText = payload.Text
                    bCentered = payload.Centered
                    bSpans = payload.InsideSpans
                End If

                Dim subSpans = spans.Where(Function(s) s.CenterY >= bandMinY - 1.5 AndAlso s.CenterY < nextCutY - 1.0 AndAlso Not usedSpanSet.Contains(s)).ToList()
                If activeBanner Is Nothing AndAlso subSpans.Count = 0 Then
                    prevCutY = nextCutY
                    Continue For
                End If

                Dim subH = hLines.Where(Function(h) h.Y0 >= bandMinY - 2.0 AndAlso h.Y0 < nextCutY).ToList()
                Dim subV = vLines.Where(Function(v) v.Y1 >= bandMinY - 2.0 AndAlso v.Y0 < nextCutY).ToList()
                Dim subRF = rowFills.Where(Function(rf) rf.Y1 >= bandMinY - 2.0 AndAlso rf.Y0 < nextCutY).ToList()

                Dim tbl = CompileSingleContainer(pageIndex, activeBanner, bText, bCentered, bSpans, subSpans, subH, subV, subRF, leftPt, widthPt, curTop, isNested, isRightTrack, False, rules)
                outList.Add(tbl)
                curTop = tbl.TopPt + tbl.HeightPt + 4.0
                prevCutY = nextCutY
            Next

            If outList.Count = 0 Then
                outList.Add(CompileSingleContainer(pageIndex, Nothing, String.Empty, False, Nothing, spans, hLines, vLines, rowFills, leftPt, widthPt, startTopPt, isNested, isRightTrack, False, rules))
            End If
            Return outList
        End Function

        Private Function CompileSingleContainer(
            ByVal pageIndex As Integer,
            ByVal banner As FillBoxIr,
            ByVal bannerText As String,
            ByVal bannerCentered As Boolean,
            ByVal bannerSpans As List(Of TextSpanIr),
            ByVal spans As List(Of TextSpanIr),
            ByVal hLines As List(Of LineSegmentIr),
            ByVal vLines As List(Of LineSegmentIr),
            ByVal rowFills As List(Of FillBoxIr),
            ByVal leftPt As Double,
            ByVal widthPt As Double,
            ByVal topPt As Double,
            ByVal isNested As Boolean,
            ByVal isRightTrack As Boolean,
            ByVal forceFootnote As Boolean,
            ByVal rules As HashSet(Of String)) As CompiledTablix

            Dim partitioned = PartitionFrameAndInteriorVLines(vLines, hLines, spans, widthPt)
            Dim frameVLines = partitioned.FrameVLines
            Dim subTableVLines = partitioned.SubTableVLines

            Dim hasEmbeddedSubGrid As Boolean = DetectEmbeddedSubGridZones(spans, subTableVLines, hLines)
            Dim strategy As SolverStrategyKind = SelectStrategy(spans, hLines, subTableVLines, rowFills, widthPt, forceFootnote, hasEmbeddedSubGrid)
            rules.Add($"[{strategy}]")

            Dim borderMode As BorderRuleKind = ResolveBorderRule(strategy, hLines, frameVLines, subTableVLines, banner, widthPt)
            Dim built = If(strategy = SolverStrategyKind.PlanarGridSolver,
                BuildPlanarGridRows(spans, hLines, subTableVLines, rowFills, widthPt, rules),
                BuildStructuredTrackRows(strategy, spans, hLines, subTableVLines, rowFills, widthPt, rules))

            Dim colWidths = built.ColWidthsPt
            Dim rows = built.Rows

            If banner IsNot Nothing Then
                Dim bannerH As Double = Math.Max(15.0, Math.Round(banner.Height, 2))
                rows.Insert(0, New CompiledRow With {
                    .HeightPt = bannerH,
                    .MinContentHeightPt = bannerH,
                    .IsHeaderRow = True,
                    .SourceY0Pt = banner.Y0,
                    .SourceY1Pt = banner.Y1,
                    .Cells = New List(Of CompiledCell) From {BuildBannerCell(banner, bannerText, colWidths.Count, bannerCentered, bannerSpans)}
                })
                rules.Add("[R-ROW-PHYS]")
            End If

            If strategy <> SolverStrategyKind.PlanarGridSolver Then
                ConvergeProseAndKvContinuationMerge(rows, colWidths, hLines, rowFills, banner IsNot Nothing, rules)
            End If

            ApplyBorderRules(rows, colWidths, borderMode, hLines, subTableVLines, frameVLines, widthPt, banner IsNot Nothing, rules)
            EnsureRowColSpanInvariants(rows, colWidths.Count)

            Dim totalH As Double = Math.Max(14.0, rows.Sum(Function(r) r.HeightPt))
            Return New CompiledTablix With {
                .Name = NextName(If(isNested, If(isRightTrack, $"NestedRight_P{pageIndex + 1}", $"NestedLeft_P{pageIndex + 1}"), If(isRightTrack, $"Tablix_Right_P{pageIndex + 1}", $"Tablix_P{pageIndex + 1}"))),
                .SourcePageIndex = pageIndex,
                .Strategy = strategy,
                .BorderMode = borderMode,
                .IsNested = isNested,
                .IsRightTrack = isRightTrack,
                .TopPt = topPt,
                .LeftPt = leftPt,
                .WidthPt = widthPt,
                .HeightPt = totalH,
                .ColumnWidthsPt = colWidths,
                .Rows = rows
            }
        End Function

        Private Shared Function PartitionFrameAndInteriorVLines(
            ByVal vLines As List(Of LineSegmentIr),
            ByVal hLines As List(Of LineSegmentIr),
            ByVal spans As List(Of TextSpanIr),
            ByVal widthPt As Double) As (FrameVLines As List(Of LineSegmentIr), SubTableVLines As List(Of LineSegmentIr))

            Dim frameV As New List(Of LineSegmentIr)()
            Dim subV As New List(Of LineSegmentIr)()
            If vLines Is Nothing OrElse vLines.Count = 0 Then Return (frameV, subV)

            Dim contentMinY As Double = If(spans.Count > 0, spans.Min(Function(s) s.Y0), vLines.Min(Function(v) v.Y0))
            Dim contentMaxY As Double = If(spans.Count > 0, spans.Max(Function(s) s.Y1), vLines.Max(Function(v) v.Y1))
            Dim contentH As Double = Math.Max(1.0, contentMaxY - contentMinY)

            Dim xClusters = ClusterValues(vLines.Select(Function(v) v.X0).ToList(), BorderMatchTolPt)
            Dim innerClusterSpanH As Double = 0.0
            Dim innerClusterCount As Integer = 0
            Dim clusterRanges As New Dictionary(Of Double, (MinY As Double, MaxY As Double, CovH As Double))()

            For Each xc In xClusters
                Dim matching = vLines.Where(Function(v) Math.Abs(v.X0 - xc) <= BorderMatchTolPt).ToList()
                Dim minY As Double = matching.Min(Function(v) v.Y0)
                Dim maxY As Double = matching.Max(Function(v) v.Y1)
                Dim covH As Double = Math.Max(0.0, maxY - minY)
                clusterRanges(xc) = (minY, maxY, covH)
                If xc > 12.0 AndAlso xc < widthPt - 12.0 Then
                    innerClusterCount += 1
                    innerClusterSpanH = Math.Max(innerClusterSpanH, covH)
                End If
            Next

            Dim frameClusterXs As New HashSet(Of Double)()
            For Each xc In xClusters
                Dim isEdge As Boolean = (xc <= 12.0 OrElse xc >= widthPt - 12.0)
                If Not isEdge Then Continue For
                Dim rng = clusterRanges(xc)
                Dim isFullContainerFrame As Boolean = rng.CovH >= contentH * 0.65 AndAlso (innerClusterCount = 0 OrElse rng.CovH > innerClusterSpanH * 1.35)
                If isFullContainerFrame Then
                    frameClusterXs.Add(xc)
                End If
            Next

            For Each v In vLines
                Dim matchedCluster As Double = xClusters.OrderBy(Function(xc) Math.Abs(xc - v.X0)).First()
                If frameClusterXs.Contains(matchedCluster) Then
                    frameV.Add(v)
                Else
                    subV.Add(v)
                End If
            Next
            Return (frameV, subV)
        End Function

        Private Function DetectEmbeddedSubGridZones(
            ByVal spans As List(Of TextSpanIr),
            ByVal vLines As List(Of LineSegmentIr),
            ByVal hLines As List(Of LineSegmentIr)) As Boolean

            If vLines.Count < 2 OrElse spans.Count < 2 Then Return False
            Dim minVY As Double = vLines.Min(Function(v) v.Y0)
            Dim maxVY As Double = vLines.Max(Function(v) v.Y1)
            Dim outsideTextCount As Integer = spans.Count(Function(s) s.CenterY < minVY - 4.0 OrElse s.CenterY > maxVY + 4.0)
            Dim leftLabelCount As Integer = spans.Count(Function(s) s.X1 < vLines.Min(Function(v) v.X0) - 4.0)
            Return outsideTextCount >= 2 OrElse leftLabelCount >= 2
        End Function

        Private Function SelectStrategy(
            ByVal spans As List(Of TextSpanIr),
            ByVal hLines As List(Of LineSegmentIr),
            ByVal vLines As List(Of LineSegmentIr),
            ByVal rowFills As List(Of FillBoxIr),
            ByVal widthPt As Double,
            ByVal forceFootnote As Boolean,
            ByVal hasEmbeddedSubGrid As Boolean) As SolverStrategyKind

            If forceFootnote Then Return SolverStrategyKind.DensityTransitionSplitter
            If hasEmbeddedSubGrid Then Return SolverStrategyKind.KeyValueSubGridFlattener
            If vLines.Count >= 3 Then Return SolverStrategyKind.PlanarGridSolver

            Dim opXs = FindAlignedOperatorXs(spans)
            If opXs.Count >= 1 Then
                Dim hasWideH As Boolean = hLines.Any(Function(h) h.Width >= widthPt * 0.85)
                Return If(hasWideH, SolverStrategyKind.HLineOperatorSolver, SolverStrategyKind.KeyValueSubGridFlattener)
            End If

            If rowFills.Count >= 2 AndAlso vLines.Count >= 1 Then
                Return SolverStrategyKind.KeyValueSubGridFlattener
            End If

            Return SolverStrategyKind.IndentationClauseSolver
        End Function

        Private Shared Function ResolveBorderRule(
            ByVal strategy As SolverStrategyKind,
            ByVal hLines As List(Of LineSegmentIr),
            ByVal frameVLines As List(Of LineSegmentIr),
            ByVal subTableVLines As List(Of LineSegmentIr),
            ByVal banner As FillBoxIr,
            ByVal widthPt As Double) As BorderRuleKind

            If strategy = SolverStrategyKind.PlanarGridSolver Then Return BorderRuleKind.Grid
            Dim hasTopH As Boolean = (banner IsNot Nothing) OrElse hLines.Any(Function(h) h.Width >= widthPt * 0.78)
            Dim hasLeftV As Boolean = frameVLines.Any(Function(v) v.X0 <= 12.0 AndAlso v.Height >= 18.0)
            Dim hasRightV As Boolean = frameVLines.Any(Function(v) v.X0 >= widthPt - 12.0 AndAlso v.Height >= 18.0)
            If hasTopH AndAlso hasLeftV AndAlso hasRightV Then Return BorderRuleKind.Box
            If hLines.Count >= 1 AndAlso subTableVLines.Count = 0 AndAlso frameVLines.Count = 0 Then Return BorderRuleKind.HLine
            Return BorderRuleKind.None
        End Function

        Private NotInheritable Class CellSpanGroup
            Public Property Spans As List(Of TextSpanIr) = New List(Of TextSpanIr)()
            Public Property X0 As Double
            Public Property X1 As Double
            Public Property Text As String = String.Empty
            Public Property Runs As List(Of CompiledTextRun) = New List(Of CompiledTextRun)()
            Public Property Primary As TextSpanIr = New TextSpanIr()
        End Class

        Private Function BuildPlanarGridRows(
            ByVal spans As List(Of TextSpanIr),
            ByVal hLines As List(Of LineSegmentIr),
            ByVal vLines As List(Of LineSegmentIr),
            ByVal rowFills As List(Of FillBoxIr),
            ByVal widthPt As Double,
            ByVal rules As HashSet(Of String)) As (ColWidthsPt As List(Of Double), Rows As List(Of CompiledRow))

            Dim rawXs As New List(Of Double) From {0.0, widthPt}
            rawXs.AddRange(vLines.Select(Function(v) Math.Clamp(v.X0, 0.0, widthPt)))
            Dim colBounds = PruneEmptyEdgeGhostColumns(DeduplicateGridBounds(ClusterValues(rawXs, BorderMatchTolPt), 8.0, widthPt), spans, vLines, widthPt)
            Dim numCols As Integer = Math.Max(1, colBounds.Count - 1)
            Dim colWidths = Enumerable.Range(0, numCols).Select(Function(c) Math.Round(colBounds(c + 1) - colBounds(c), 2)).ToList()

            Dim wideHLines = hLines.Where(Function(h) h.Width >= widthPt * 0.78).OrderBy(Function(h) h.Y0).ToList()
            Dim rawYs As New List(Of Double)()
            If vLines.Count >= 6 AndAlso wideHLines.Count >= 2 Then
                rules.Add("[R-OUTER-LOCK]")
                rawYs.AddRange(wideHLines.Select(Function(h) h.Y0))
            Else
                rawYs.AddRange(hLines.Select(Function(h) h.Y0))
                rawYs.AddRange(rowFills.SelectMany(Function(rf) New Double() {rf.Y0, rf.Y1}))
            End If

            Dim gridYs = ClusterValues(rawYs, DedupTolPt)
            If gridYs.Count < 2 AndAlso spans.Count > 0 Then
                gridYs = New List(Of Double) From {spans.Min(Function(s) s.Y0) - 2.0, spans.Max(Function(s) s.Y1) + 2.0}
            End If

            Dim colAnchorX0(numCols - 1) As Double
            Dim colFlushLeft(numCols - 1) As Boolean
            For c As Integer = 0 To numCols - 1
                Dim cx0 As Double = colBounds(c)
                Dim cx1 As Double = colBounds(c + 1)
                Dim cSpans = spans.Where(Function(s) s.CenterX >= cx0 - 2.0 AndAlso s.CenterX <= cx1 + 2.0).ToList()
                colAnchorX0(c) = If(cSpans.Count > 0, cSpans.Min(Function(s) s.X0), -1.0)
                If cSpans.Count >= 3 Then
                    Dim lineGroups = cSpans.GroupBy(Function(s) Math.Floor(s.Y0 / 2.0)).ToList()
                    If lineGroups.Count >= 2 Then
                        Dim lineMinXs = lineGroups.Select(Function(lg) lg.Min(Function(s) s.X0)).ToList()
                        Dim lineMaxXs = lineGroups.Select(Function(lg) lg.Max(Function(s) s.X1)).ToList()
                        Dim dominantX0 As Double = lineMinXs.OrderBy(Function(v) v).ElementAt(lineMinXs.Count \ 2)
                        Dim leftAlignedCount As Integer = lineMinXs.Count(Function(lx) Math.Abs(lx - dominantX0) <= 3.0)
                        Dim rightSpread As Double = lineMaxXs.Max() - lineMaxXs.Min()
                        colFlushLeft(c) = (leftAlignedCount >= Math.Max(2, CInt(Math.Ceiling(lineGroups.Count * 0.65)))) AndAlso rightSpread >= 10.0
                    End If
                End If
            Next

            Dim rows As New List(Of CompiledRow)()
            For r As Integer = 0 To gridYs.Count - 2
                Dim yA As Double = gridYs(r)
                Dim yB As Double = gridYs(r + 1)
                If yB - yA < 4.0 Then Continue For
                Dim midY As Double = (yA + yB) / 2.0
                Dim rowSpans = spans.Where(Function(s) s.CenterY >= yA - 2.0 AndAlso s.CenterY <= yB + 2.0).ToList()
                Dim rowFill = rowFills.FirstOrDefault(Function(rf) midY >= rf.Y0 - 1.5 AndAlso midY <= rf.Y1 + 1.5)
                If rowSpans.Count = 0 AndAlso rowFill Is Nothing Then Continue For

                Dim activeBounds As New List(Of Integer) From {0}
                For c As Integer = 1 To numCols - 1
                    Dim bx As Double = colBounds(c)
                    If vLines.Any(Function(v) Math.Abs(v.X0 - bx) <= BorderMatchTolPt AndAlso v.Y0 - 2.0 <= midY AndAlso midY <= v.Y1 + 2.0) Then
                        activeBounds.Add(c)
                    End If
                Next
                activeBounds.Add(numCols)

                Dim cells As New List(Of CompiledCell)()
                For g As Integer = 0 To activeBounds.Count - 2
                    Dim sCol As Integer = activeBounds(g)
                    Dim eCol As Integer = activeBounds(g + 1) - 1
                    Dim spanCols As Integer = eCol - sCol + 1
                    Dim x0 As Double = colBounds(sCol)
                    Dim x1 As Double = colBounds(eCol + 1)
                    Dim cellSpans = rowSpans.Where(Function(s) s.CenterX >= x0 - 2.0 AndAlso s.CenterX <= x1 + 2.0).
                        OrderBy(Function(s) Math.Floor(s.Y0 / BaselineQuantPt) * BaselineQuantPt).
                        ThenBy(Function(s) s.X0).
                        ToList()
                    Dim primary = cellSpans.FirstOrDefault()
                    Dim fs As Double = If(primary IsNot Nothing, primary.FontSize, 8.5)
                    Dim anchorX0 As Double = If(spanCols = 1, colAnchorX0(sCol), -1.0)
                    Dim isColFlushLeft As Boolean = (spanCols = 1) AndAlso colFlushLeft(sCol)
                    cells.Add(New CompiledCell With {
                        .ColSpan = spanCols,
                        .Name = NextName("Cell"),
                        .Text = JoinCellSpans(cellSpans),
                        .Runs = BuildRunsFromSpans(cellSpans),
                        .FontFamily = If(primary IsNot Nothing, primary.FontName, "Arial"),
                        .FontSizePt = fs,
                        .IsBold = If(primary IsNot Nothing, primary.IsBold, r = 0),
                        .IsItalic = If(primary IsNot Nothing, primary.IsItalic, False),
                        .TextColorHex = If(primary IsNot Nothing, primary.ColorHex, "#0F172A"),
                        .BackgroundHex = rowFill?.FillHex,
                        .TextAlign = InferCellAlign(cellSpans, x0, x1, r = 0, anchorX0, isColFlushLeft),
                        .LineHeightPt = Math.Round(fs * 1.25, 2),
                        .SourceLineCount = Math.Max(1, cellSpans.Select(Function(s) Math.Round(s.Y0 / 2.0)).Distinct().Count()),
                        .SourceX0Pt = If(primary IsNot Nothing, primary.X0, x0)
                    })
                Next

                Dim minContentH As Double = EstimateRowHeightPt(cells, colWidths, useMinPadding:=True)
                Dim naturalH As Double = EstimateRowHeightPt(cells, colWidths, useMinPadding:=False)
                rows.Add(New CompiledRow With {
                    .HeightPt = Math.Max(Math.Round(yB - yA, 2), naturalH),
                    .MinContentHeightPt = minContentH,
                    .IsHeaderRow = r = 0,
                    .SourceY0Pt = yA,
                    .SourceY1Pt = yB,
                    .Cells = cells
                })
            Next

            Return (colWidths, rows)
        End Function

        Private Function BuildStructuredTrackRows(
            ByVal strategy As SolverStrategyKind,
            ByVal spans As List(Of TextSpanIr),
            ByVal hLines As List(Of LineSegmentIr),
            ByVal vLines As List(Of LineSegmentIr),
            ByVal rowFills As List(Of FillBoxIr),
            ByVal widthPt As Double,
            ByVal rules As HashSet(Of String)) As (ColWidthsPt As List(Of Double), Rows As List(Of CompiledRow))

            Dim opXs = FindAlignedOperatorXs(spans)
            Dim yRows = ClusterSpansIntoRows(spans)
            Dim preparedRows As New List(Of (Y0 As Double, Y1 As Double, MidY As Double, IsSubTable As Boolean, Groups As List(Of CellSpanGroup)))()

            For Each rSpans In yRows
                Dim y0 As Double = rSpans.Min(Function(s) s.Y0)
                Dim y1 As Double = rSpans.Max(Function(s) s.Y1)
                Dim midY As Double = (y0 + y1) / 2.0
                Dim rowIsSubTable As Boolean = vLines.Any(Function(v) v.Y0 - 2.0 <= midY AndAlso midY <= v.Y1 + 2.0)
                Dim expanded = SplitInlineMarkersAndOperators(rSpans, strategy, opXs, rowIsSubTable)
                If expanded.Count = 0 Then Continue For
                Dim groups = CoalesceInlineGroups(expanded, vLines, opXs, midY, rowIsSubTable)
                preparedRows.Add((y0, y1, midY, rowIsSubTable, groups))
            Next

            Dim rawColBounds As New List(Of Double) From {0.0, widthPt}

            If strategy = SolverStrategyKind.HLineOperatorSolver OrElse strategy = SolverStrategyKind.KeyValueSubGridFlattener Then
                rules.Add("[R-COLON-GRID]")
                For Each opX In opXs
                    rawColBounds.Add(Math.Clamp(opX, 8.0, widthPt - 16.0))
                    rawColBounds.Add(Math.Clamp(opX + 9.0, 16.0, widthPt - 8.0))
                Next
            End If

            ' [FIX-04] Apply [R-STAIRCASE] to IndentationClauseSolver AND non-subtable rows of KeyValueSubGridFlattener
            If strategy = SolverStrategyKind.IndentationClauseSolver OrElse strategy = SolverStrategyKind.KeyValueSubGridFlattener Then
                Dim hasAnyNonSubMarker As Boolean = preparedRows.Any(Function(pr) Not pr.IsSubTable AndAlso pr.Groups.Any(Function(g) StandaloneMarkerRegex.IsMatch(g.Text.Trim())))
                If strategy = SolverStrategyKind.IndentationClauseSolver OrElse hasAnyNonSubMarker Then
                    rules.Add("[R-STAIRCASE]")
                    For Each pRow In preparedRows
                        If pRow.IsSubTable Then Continue For
                        Dim rowHasMarker As Boolean = pRow.Groups.Any(Function(g) StandaloneMarkerRegex.IsMatch(g.Text.Trim()))
                        For Each grp In pRow.Groups
                            Dim t = grp.Text.Trim()
                            If StandaloneMarkerRegex.IsMatch(t) Then
                                Dim mw As Double = Math.Clamp(t.Length * grp.Primary.FontSize * 0.6 + 4.0, 10.0, 24.0)
                                rawColBounds.Add(grp.X0)
                                rawColBounds.Add(Math.Min(widthPt - 12.0, grp.X0 + mw))
                            ElseIf (strategy = SolverStrategyKind.IndentationClauseSolver OrElse rowHasMarker) AndAlso
                                   t <> ":" AndAlso t <> "=" AndAlso
                                   grp.X0 >= 8.0 AndAlso grp.X0 <= widthPt - 16.0 Then
                                rawColBounds.Add(grp.X0)
                            End If
                        Next
                    Next
                End If
            End If

            If vLines.Count >= 1 Then
                rules.Add("[R-SUBGRID-STACK]")
                rawColBounds.AddRange(vLines.Select(Function(v) Math.Clamp(v.X0, 0.0, widthPt)))
            End If

            Dim colBounds = PruneEmptyEdgeGhostColumns(DeduplicateGridBounds(ClusterValues(rawColBounds, 2.5), 8.0, widthPt), spans, vLines, widthPt)
            Dim numCols As Integer = Math.Max(1, colBounds.Count - 1)
            Dim colWidths = Enumerable.Range(0, numCols).Select(Function(c) Math.Round(colBounds(c + 1) - colBounds(c), 2)).ToList()

            Dim compiledRows As New List(Of CompiledRow)()
            For Each pRow In preparedRows
                If pRow.Groups.Count = 0 Then Continue For
                Dim rowFill = rowFills.FirstOrDefault(Function(rf) pRow.MidY >= rf.Y0 - 1.5 AndAlso pRow.MidY <= rf.Y1 + 1.5)
                Dim firstPrimary = pRow.Groups(0).Primary

                Dim cells As New List(Of CompiledCell)(numCols)
                For c As Integer = 0 To numCols - 1
                    cells.Add(New CompiledCell With {.ColSpan = 1, .Name = NextName("Empty"), .Text = String.Empty, .FontSizePt = firstPrimary.FontSize, .BackgroundHex = rowFill?.FillHex})
                Next

                For Each grp In pRow.Groups
                    Dim sCol As Integer = FindClosestStartCol(grp.X0, colBounds, numCols)
                    Dim gTxt As String = grp.Text.Trim()
                    Dim gColW0 As Double = colBounds(sCol)
                    Dim gColW1 As Double = colBounds(Math.Min(sCol + 1, colBounds.Count - 1))
                    If pRow.IsSubTable Then
                        Dim rowVXs = vLines.Where(Function(v) v.Y0 - 2.0 <= pRow.MidY AndAlso pRow.MidY <= v.Y1 + 2.0).Select(Function(v) v.X0).ToList()
                        Dim leftCands = rowVXs.Where(Function(vx) vx <= grp.X0 + 2.0).ToList()
                        Dim rightCands = rowVXs.Where(Function(vx) vx >= grp.X1 - 2.0).ToList()
                        Dim effLeft As Double = If(leftCands.Count > 0, leftCands.Max(), gColW0)
                        Dim effRight As Double = If(rightCands.Count > 0, rightCands.Min(), gColW1)
                        If effRight > effLeft + 4.0 Then
                            gColW0 = effLeft
                            gColW1 = effRight
                        End If
                    End If
                    Dim gAlign As String = If(gTxt = ":" OrElse gTxt = "=", "Center", If(pRow.IsSubTable, InferCellAlign(grp.Spans, gColW0, gColW1, False), "Left"))
                    If Not String.IsNullOrWhiteSpace(cells(sCol).Text) Then
                        Dim extra As New CompiledCell With {
                            .Text = gTxt,
                            .Runs = grp.Runs,
                            .FontFamily = grp.Primary.FontName,
                            .FontSizePt = grp.Primary.FontSize,
                            .IsBold = grp.Primary.IsBold,
                            .IsItalic = grp.Primary.IsItalic,
                            .TextColorHex = grp.Primary.ColorHex,
                            .SourceX0Pt = grp.X0
                        }
                        AppendCellRuns(cells(sCol), extra, " ")
                    Else
                        cells(sCol) = New CompiledCell With {
                            .ColSpan = 1,
                            .Name = NextName("Cell"),
                            .Text = gTxt,
                            .Runs = grp.Runs,
                            .FontFamily = grp.Primary.FontName,
                            .FontSizePt = grp.Primary.FontSize,
                            .IsBold = grp.Primary.IsBold,
                            .IsItalic = grp.Primary.IsItalic,
                            .TextColorHex = grp.Primary.ColorHex,
                            .BackgroundHex = rowFill?.FillHex,
                            .TextAlign = gAlign,
                            .LineHeightPt = Math.Round(grp.Primary.FontSize * 1.3, 2),
                            .SourceLineCount = 1,
                            .SourceX0Pt = grp.X0
                        }
                    End If
                Next

                ExpandColSpanAndRemoveEmpty(cells)

                ' [FIX-04] Multi-signal bold title row detection (supports split marker + heading tokens & parenthetical tags)
                Dim nonEmptyGroups = pRow.Groups.Where(Function(g) Not String.IsNullOrWhiteSpace(g.Text)).ToList()
                Dim rowHasOperator As Boolean = nonEmptyGroups.Any(Function(g) g.Text.Trim() = ":" OrElse g.Text.Trim() = "=")
                Dim allBoldRuns As Boolean = nonEmptyGroups.Count >= 1 AndAlso
                    nonEmptyGroups.All(Function(g) g.Runs.Count > 0 AndAlso g.Runs.All(Function(rn) rn.IsBold))
                Dim contentGroups = nonEmptyGroups.Where(Function(g) Not StandaloneMarkerRegex.IsMatch(g.Text.Trim())).ToList()
                Dim totalContentChars As Integer = contentGroups.Sum(Function(g) g.Text.Trim().Length)
                Dim boldContentChars As Integer = contentGroups.Sum(Function(g) g.Runs.Where(Function(rn) rn.IsBold).Sum(Function(rn) rn.Text.Trim().Length))
                Dim firstContentBold As Boolean = contentGroups.Count > 0 AndAlso contentGroups(0).Runs.Count > 0 AndAlso contentGroups(0).Runs(0).IsBold
                Dim isDominantBoldHeading As Boolean = (totalContentChars > 0 AndAlso totalContentChars <= 96 AndAlso firstContentBold AndAlso (CDbl(boldContentChars) / totalContentChars) >= 0.65)
                Dim isBoldTitle As Boolean = (Not pRow.IsSubTable) AndAlso (Not rowHasOperator) AndAlso contentGroups.Count >= 1 AndAlso (allBoldRuns OrElse isDominantBoldHeading)

                Dim minContentH As Double = EstimateRowHeightPt(cells, colWidths, useMinPadding:=True)
                Dim naturalH As Double = EstimateRowHeightPt(cells, colWidths, useMinPadding:=False)

                compiledRows.Add(New CompiledRow With {
                    .HeightPt = naturalH,
                    .MinContentHeightPt = minContentH,
                    .IsBoldTitleRow = isBoldTitle,
                    .IsSubTableRow = pRow.IsSubTable,
                    .SourceY0Pt = pRow.Y0,
                    .SourceY1Pt = pRow.Y1,
                    .Cells = cells
                })
            Next

            Return (colWidths, compiledRows)
        End Function

        ''' <summary>
        ''' Array Mutation Protocol: Updates cell.ColSpan AND calls RemoveAt on absorbed empty trailing cells
        ''' while tracking logical column index with accumulator (logicalCol += cell.ColSpan).
        ''' </summary>
        Public Shared Sub ExpandColSpanAndRemoveEmpty(ByVal cells As List(Of CompiledCell))
            Dim logicalCol As Integer = 0
            Dim i As Integer = 0
            While i < cells.Count
                Dim cur = cells(i)
                If String.IsNullOrWhiteSpace(cur.Text) AndAlso Not cur.IsNestedTablix Then
                    logicalCol += cur.ColSpan
                    i += 1
                    Continue While
                End If

                While i + 1 < cells.Count AndAlso String.IsNullOrWhiteSpace(cells(i + 1).Text) AndAlso Not cells(i + 1).IsNestedTablix
                    cur.ColSpan += cells(i + 1).ColSpan
                    cells.RemoveAt(i + 1)
                End While

                logicalCol += cur.ColSpan
                i += 1
            End While
        End Sub

        Private Shared Sub EnsureRowColSpanInvariants(ByVal rows As List(Of CompiledRow), ByVal numCols As Integer)
            For Each row In rows
                Dim sumSpan As Integer = row.Cells.Sum(Function(c) c.ColSpan)
                If sumSpan < numCols AndAlso row.Cells.Count > 0 Then
                    row.Cells(row.Cells.Count - 1).ColSpan += (numCols - sumSpan)
                End If
            Next
        End Sub

        ''' <summary>
        ''' [R-ROW-BOLD-MERGE] + [R-COLON-GRID]: Convergent while loop merging consecutive Regular
        ''' prose rows AND multi-line KV Label/Value continuations when no HLine/RowFillBand divider separates them.
        ''' </summary>
        Private Shared Sub ConvergeProseAndKvContinuationMerge(
            ByVal rows As List(Of CompiledRow),
            ByVal colWidthsPt As List(Of Double),
            ByVal hLines As List(Of LineSegmentIr),
            ByVal rowFills As List(Of FillBoxIr),
            ByVal hasBannerRow As Boolean,
            ByVal rules As HashSet(Of String))

            rules.Add("[R-ROW-BOLD-MERGE]")
            Dim startIdx As Integer = If(hasBannerRow, 1, 0)
            Dim changed As Boolean
            Do
                changed = False
                Dim i As Integer = startIdx
                While i + 1 < rows.Count
                    Dim r1 = rows(i)
                    Dim r2 = rows(i + 1)
                    If r1.IsHeaderRow OrElse r2.IsHeaderRow OrElse r1.IsBoldTitleRow OrElse r2.IsBoldTitleRow OrElse r1.IsSubTableRow OrElse r2.IsSubTableRow Then
                        i += 1
                        Continue While
                    End If

                    Dim dy As Double = r2.SourceY0Pt - r1.SourceY0Pt
                    Dim hasDivider As Boolean = hLines.Any(Function(h) h.Y0 >= r1.SourceY1Pt - 1.5 AndAlso h.Y0 <= r2.SourceY0Pt + 1.5) OrElse
                                                rowFills.Any(Function(rf) Math.Abs(rf.Y0 - r2.SourceY0Pt) <= 2.0 OrElse Math.Abs(rf.Y1 - r1.SourceY1Pt) <= 2.0)
                    If hasDivider OrElse dy <= 0 Then
                        i += 1
                        Continue While
                    End If

                    Dim map1 = MapCellsByLogicalCol(r1.Cells)
                    Dim map2 = MapCellsByLogicalCol(r2.Cells)
                    Dim nonEmpty2 = map2.Where(Function(kv) Not String.IsNullOrWhiteSpace(kv.Value.Text)).ToList()
                    If nonEmpty2.Count = 0 Then
                        i += 1
                        Continue While
                    End If

                    Dim r2HasNewKvOrMarker As Boolean = nonEmpty2.Any(Function(kv)
                                                                          Dim txt = kv.Value.Text.Trim()
                                                                          Return txt = ":" OrElse txt = "=" OrElse InlineMarkerRegex.IsMatch(txt) OrElse StandaloneMarkerRegex.IsMatch(txt)
                                                                      End Function)
                    If r2HasNewKvOrMarker Then
                        i += 1
                        Continue While
                    End If

                    Dim canAlignAll As Boolean = nonEmpty2.All(Function(kv)
                                                                   Dim targetCell As CompiledCell = Nothing
                                                                   If Not map1.TryGetValue(kv.Key, targetCell) Then Return False
                                                                   If String.IsNullOrWhiteSpace(targetCell.Text) Then Return False
                                                                   Dim targetTrim As String = targetCell.Text.Trim()
                                                                   If targetTrim = ":" OrElse targetTrim = "=" OrElse StandaloneMarkerRegex.IsMatch(targetTrim) Then Return False
                                                                   If targetCell.IsBold OrElse kv.Value.IsBold OrElse targetCell.ColSpan <> kv.Value.ColSpan Then Return False
                                                                   Dim maxLead As Double = Math.Max(8.5, targetCell.FontSizePt) * LeadingRatioMax
                                                                   Return dy <= maxLead AndAlso Math.Abs(targetCell.SourceX0Pt - kv.Value.SourceX0Pt) <= BoldMergeXTolPt AndAlso If(targetCell.BackgroundHex, "") = If(kv.Value.BackgroundHex, "")
                                                               End Function)

                    If canAlignAll Then
                        For Each kv In nonEmpty2
                            Dim targetCell = map1(kv.Key)
                            Dim sep As String = If(targetCell.Text.Trim().EndsWith(":"), Environment.NewLine, " ")
                            AppendCellRuns(targetCell, kv.Value, sep)
                            targetCell.SourceLineCount += kv.Value.SourceLineCount
                        Next
                        r1.SourceY1Pt = Math.Max(r1.SourceY1Pt, r2.SourceY1Pt)
                        r1.MinContentHeightPt = EstimateRowHeightPt(r1.Cells, colWidthsPt, useMinPadding:=True)
                        r1.HeightPt = Math.Max(r1.MinContentHeightPt, EstimateRowHeightPt(r1.Cells, colWidthsPt, useMinPadding:=False))
                        rows.RemoveAt(i + 1)
                        changed = True
                        Continue While
                    End If

                    i += 1
                End While
            Loop While changed
        End Sub

        Private Shared Function MapCellsByLogicalCol(ByVal cells As List(Of CompiledCell)) As Dictionary(Of Integer, CompiledCell)
            Dim dict As New Dictionary(Of Integer, CompiledCell)()
            Dim col As Integer = 0
            For Each c In cells
                dict(col) = c
                col += c.ColSpan
            Next
            Return dict
        End Function

        Private Shared Sub ApplyBorderRules(
            ByVal rows As List(Of CompiledRow),
            ByVal colWidthsPt As List(Of Double),
            ByVal borderMode As BorderRuleKind,
            ByVal hLines As List(Of LineSegmentIr),
            ByVal subTableVLines As List(Of LineSegmentIr),
            ByVal frameVLines As List(Of LineSegmentIr),
            ByVal widthPt As Double,
            ByVal hasBannerRow As Boolean,
            ByVal rules As HashSet(Of String))

            Dim startIdx As Integer = If(hasBannerRow, 1, 0)
            Dim hasAnySubTable As Boolean = rows.Any(Function(r) r.IsSubTableRow)
            If borderMode = BorderRuleKind.None AndAlso Not hasAnySubTable Then
                rules.Add("[R-B-NONE]")
                Return
            End If

            rules.Add($"[R-B-{borderMode.ToString().ToUpperInvariant()}]")
            Dim colBounds As New List(Of Double) From {0.0}
            For Each w In colWidthsPt
                colBounds.Add(colBounds(colBounds.Count - 1) + w)
            Next

            For r As Integer = startIdx To rows.Count - 1
                Dim row = rows(r)
                Dim midY As Double = (row.SourceY0Pt + row.SourceY1Pt) / 2.0
                Dim isFirstSubRow As Boolean = row.IsSubTableRow AndAlso (r = startIdx OrElse Not rows(r - 1).IsSubTableRow)
                Dim isLastSubRow As Boolean = row.IsSubTableRow AndAlso (r = rows.Count - 1 OrElse Not rows(r + 1).IsSubTableRow)

                Dim subIntervals As List(Of (X0 As Double, X1 As Double)) = If(borderMode <> BorderRuleKind.Grid AndAlso row.IsSubTableRow,
                    ResolveRowSubTableIntervals(row, colBounds, midY, isFirstSubRow, isLastSubRow, hLines, subTableVLines, widthPt),
                    New List(Of (X0 As Double, X1 As Double))())

                Dim logicalCol As Integer = 0
                For Each cell In row.Cells
                    Dim x0 As Double = colBounds(Math.Min(logicalCol, colBounds.Count - 1))
                    Dim x1 As Double = colBounds(Math.Min(logicalCol + cell.ColSpan, colBounds.Count - 1))
                    logicalCol += cell.ColSpan

                    Dim inSubTableCell As Boolean = False
                    Dim scopeX0 As Double = x0
                    Dim scopeX1 As Double = x1

                    If borderMode = BorderRuleKind.Grid Then
                        inSubTableCell = True
                    ElseIf row.IsSubTableRow AndAlso subIntervals.Count > 0 Then
                        Dim trimmedTxt As String = If(cell.Text, String.Empty).Trim()
                        Dim isOpCell As Boolean = (trimmedTxt = ":" OrElse trimmedTxt = "=")
                        If Not isOpCell Then
                            Dim cellW As Double = Math.Max(1.0, x1 - x0)
                            For Each iv In subIntervals
                                Dim overlap As Double = Math.Min(x1, iv.X1) - Math.Max(x0, iv.X0)
                                If overlap >= Math.Max(4.0, cellW * 0.8) Then
                                    inSubTableCell = True
                                    scopeX0 = Math.Max(x0, iv.X0)
                                    scopeX1 = Math.Min(x1, iv.X1)
                                    Exit For
                                End If
                            Next
                        End If
                    End If

                    If inSubTableCell Then
                        Dim cellHScope As List(Of LineSegmentIr) = hLines.
                            Where(Function(h) (Math.Min(scopeX1, h.X1) - Math.Max(scopeX0, h.X0)) >= Math.Max(4.0, (scopeX1 - scopeX0) * 0.75)).
                            ToList()
                        Dim hasTopLine As Boolean = HasHLineCoverage(cellHScope, row.SourceY0Pt, scopeX0, scopeX1) OrElse
                            (isFirstSubRow AndAlso HasHLineCoverageInRange(cellHScope, row.SourceY0Pt - 8.5, row.SourceY0Pt + 2.5, scopeX0, scopeX1))
                        Dim hasBotLine As Boolean = HasHLineCoverage(cellHScope, row.SourceY1Pt, scopeX0, scopeX1) OrElse
                            (isLastSubRow AndAlso HasHLineCoverageInRange(cellHScope, row.SourceY1Pt - 2.5, row.SourceY1Pt + 8.5, scopeX0, scopeX1))
                        cell.BorderTopStyle = If(hasTopLine, "Solid", "None")
                        cell.BorderBottomStyle = If(hasBotLine, "Solid", "None")
                        cell.BorderLeftStyle = If(HasVLineCoverage(subTableVLines, x0, row.SourceY0Pt, row.SourceY1Pt) OrElse HasVLineCoverage(subTableVLines, scopeX0, row.SourceY0Pt, row.SourceY1Pt), "Solid", "None")
                        cell.BorderRightStyle = If(HasVLineCoverage(subTableVLines, x1, row.SourceY0Pt, row.SourceY1Pt) OrElse HasVLineCoverage(subTableVLines, scopeX1, row.SourceY0Pt, row.SourceY1Pt), "Solid", "None")
                    ElseIf borderMode = BorderRuleKind.Box Then
                        Dim prevWasSub As Boolean = (r > startIdx AndAlso rows(r - 1).IsSubTableRow)
                        Dim hasBoxRowTop As Boolean = (r = startIdx) OrElse
                            (Not prevWasSub AndAlso HasHLineCoverage(hLines, row.SourceY0Pt, x0, x1)) OrElse
                            (prevWasSub AndAlso hLines.Any(Function(h) h.Width >= widthPt * 0.85 AndAlso Math.Abs(h.Y0 - row.SourceY0Pt) <= BorderMatchTolPt AndAlso (Math.Min(x1, h.X1) - Math.Max(x0, h.X0)) >= Math.Max(4.0, (x1 - x0) * 0.75)))
                        cell.BorderTopStyle = If(hasBoxRowTop, "Solid", "None")
                        cell.BorderBottomStyle = If(r = rows.Count - 1, "Solid", "None")
                        cell.BorderLeftStyle = If(logicalCol - cell.ColSpan = 0, "Solid", "None")
                        cell.BorderRightStyle = If(logicalCol >= colWidthsPt.Count, "Solid", "None")
                    ElseIf borderMode = BorderRuleKind.HLine Then
                        cell.BorderTopStyle = If(HasHLineCoverage(hLines, row.SourceY0Pt, x0, x1), "Solid", "None")
                        cell.BorderBottomStyle = If(HasHLineCoverage(hLines, row.SourceY1Pt, x0, x1), "Solid", "None")
                    End If
                Next
            Next
        End Sub

        Private Shared Function ResolveRowSubTableIntervals(
            ByVal row As CompiledRow,
            ByVal colBounds As List(Of Double),
            ByVal midY As Double,
            ByVal isFirstSubRow As Boolean,
            ByVal isLastSubRow As Boolean,
            ByVal hLines As List(Of LineSegmentIr),
            ByVal subTableVLines As List(Of LineSegmentIr),
            ByVal widthPt As Double) As List(Of (X0 As Double, X1 As Double))

            Dim intervals As New List(Of (X0 As Double, X1 As Double))()
            Dim activeVs = subTableVLines.
                Where(Function(v) v.Y0 - BorderMatchTolPt <= midY AndAlso midY <= v.Y1 + BorderMatchTolPt).
                OrderBy(Function(v) v.X0).
                ToList()
            If activeVs.Count = 0 Then Return intervals

            Dim opBarriers As New List(Of (X0 As Double, X1 As Double, Center As Double))()
            Dim kvNonSubRanges As New List(Of (X0 As Double, X1 As Double))()
            Dim lCol As Integer = 0
            For Each c In row.Cells
                Dim cx0 As Double = colBounds(Math.Min(lCol, colBounds.Count - 1))
                Dim cx1 As Double = colBounds(Math.Min(lCol + c.ColSpan, colBounds.Count - 1))
                lCol += c.ColSpan
                Dim ct As String = If(c.Text, String.Empty).Trim()
                If ct = ":" OrElse ct = "=" Then
                    opBarriers.Add((cx0, cx1, (cx0 + cx1) / 2.0))
                    kvNonSubRanges.Add((cx0, cx1))
                End If
            Next

            ' Also mark Key-Value label cells immediately preceding an operator barrier as non-subtable zones
            lCol = 0
            For Each c In row.Cells
                Dim cx0 As Double = colBounds(Math.Min(lCol, colBounds.Count - 1))
                Dim cx1 As Double = colBounds(Math.Min(lCol + c.ColSpan, colBounds.Count - 1))
                lCol += c.ColSpan
                Dim ct As String = If(c.Text, String.Empty).Trim()
                If Not String.IsNullOrEmpty(ct) AndAlso ct <> ":" AndAlso ct <> "=" Then
                    Dim followedByOp As Boolean = opBarriers.Any(Function(op) op.X0 >= cx1 - BorderMatchTolPt AndAlso op.X0 <= cx1 + 12.0)
                    If followedByOp Then
                        kvNonSubRanges.Add((cx0, cx1))
                    End If
                End If
            Next

            Dim rowTopMin As Double = If(isFirstSubRow, row.SourceY0Pt - 8.5, row.SourceY0Pt - BorderMatchTolPt)
            Dim rowTopMax As Double = If(isFirstSubRow, row.SourceY0Pt + 2.5, row.SourceY0Pt + BorderMatchTolPt)
            Dim rowBotMin As Double = If(isLastSubRow, row.SourceY1Pt - 2.5, row.SourceY1Pt - BorderMatchTolPt)
            Dim rowBotMax As Double = If(isLastSubRow, row.SourceY1Pt + 8.5, row.SourceY1Pt + BorderMatchTolPt)

            Dim localHLines = hLines.Where(Function(h)
                                               Dim inYBand As Boolean = (h.Y0 >= rowTopMin AndAlso h.Y0 <= rowTopMax) OrElse
                                                                         (h.Y0 >= rowBotMin AndAlso h.Y0 <= rowBotMax)
                                               If Not inYBand Then Return False
                                               Dim crossesOp As Boolean = opBarriers.Any(Function(op) h.X0 < op.Center - 1.0 AndAlso h.X1 > op.Center + 1.0)
                                               If crossesOp Then Return False
                                               If opBarriers.Count > 0 AndAlso h.Width >= widthPt * 0.85 Then Return False
                                               Return True
                                           End Function).ToList()

            Dim vClusters As New List(Of List(Of LineSegmentIr)) From {New List(Of LineSegmentIr) From {activeVs(0)}}
            For i As Integer = 1 To activeVs.Count - 1
                Dim prevV = vClusters(vClusters.Count - 1)(vClusters(vClusters.Count - 1).Count - 1)
                Dim curV = activeVs(i)
                Dim opBetween As Boolean = opBarriers.Any(Function(op) prevV.X0 < op.Center AndAlso op.Center < curV.X0)
                Dim bridgedByH As Boolean = (Not opBetween) AndAlso localHLines.Any(Function(h) h.X0 <= prevV.X0 + BorderMatchTolPt AndAlso h.X1 >= curV.X0 - BorderMatchTolPt)
                Dim bridgedWithoutH As Boolean = (Not opBetween) AndAlso localHLines.Count = 0 AndAlso (curV.X0 - prevV.X0) <= 220.0
                If bridgedByH OrElse bridgedWithoutH Then
                    vClusters(vClusters.Count - 1).Add(curV)
                Else
                    vClusters.Add(New List(Of LineSegmentIr) From {curV})
                End If
            Next

            For Each cl In vClusters
                Dim ivX0 As Double = cl.Min(Function(v) v.X0)
                Dim ivX1 As Double = cl.Max(Function(v) v.X0)

                ' Open-sided clusters (1 VLine) or open-wing HLines expand only within non-KV bounds
                For Each h In localHLines
                    If h.X0 <= ivX1 + BorderMatchTolPt AndAlso h.X1 >= ivX0 - BorderMatchTolPt Then
                        Dim clampedH0 As Double = h.X0
                        Dim clampedH1 As Double = h.X1
                        For Each kv In kvNonSubRanges
                            If kv.X1 <= ivX0 + BorderMatchTolPt Then
                                clampedH0 = Math.Max(clampedH0, kv.X1)
                            ElseIf kv.X0 >= ivX1 - BorderMatchTolPt Then
                                clampedH1 = Math.Min(clampedH1, kv.X0)
                            End If
                        Next
                        If cl.Count = 1 Then
                            ivX0 = Math.Min(ivX0, clampedH0)
                            ivX1 = Math.Max(ivX1, clampedH1)
                        Else
                            If clampedH0 < ivX0 AndAlso (ivX0 - clampedH0) <= 12.0 Then ivX0 = clampedH0
                            If clampedH1 > ivX1 AndAlso (clampedH1 - ivX1) <= 12.0 Then ivX1 = clampedH1
                        End If
                    End If
                Next

                If ivX1 > ivX0 + 4.0 Then
                    intervals.Add((ivX0, ivX1))
                End If
            Next

            Return intervals
        End Function

        Private Shared Function HasHLineCoverage(ByVal hLines As List(Of LineSegmentIr), ByVal yTarget As Double, ByVal x0 As Double, ByVal x1 As Double) As Boolean
            Dim spanW As Double = Math.Max(4.0, x1 - x0)
            Return hLines.Any(Function(h) Math.Abs(h.Y0 - yTarget) <= BorderMatchTolPt AndAlso (Math.Min(x1, h.X1) - Math.Max(x0, h.X0)) >= spanW * 0.75)
        End Function

        Private Shared Function HasHLineCoverageInRange(ByVal hLines As List(Of LineSegmentIr), ByVal yMin As Double, ByVal yMax As Double, ByVal x0 As Double, ByVal x1 As Double) As Boolean
            Dim spanW As Double = Math.Max(4.0, x1 - x0)
            Return hLines.Any(Function(h) h.Y0 >= yMin AndAlso h.Y0 <= yMax AndAlso (Math.Min(x1, h.X1) - Math.Max(x0, h.X0)) >= spanW * 0.75)
        End Function

        Private Shared Function HasVLineCoverage(ByVal vLines As List(Of LineSegmentIr), ByVal xTarget As Double, ByVal y0 As Double, ByVal y1 As Double) As Boolean
            Dim spanH As Double = Math.Max(4.0, y1 - y0)
            Return vLines.Any(Function(v) Math.Abs(v.X0 - xTarget) <= BorderMatchTolPt AndAlso (Math.Min(y1, v.Y1) - Math.Max(y0, v.Y0)) >= spanH * 0.7)
        End Function

        Private Shared Sub EnforceSinglePageBreakRule(ByVal tablixes As List(Of CompiledTablix), ByVal rules As HashSet(Of String))
            rules.Add("[R-PB]")
            For Each tbl In tablixes
                tbl.PageBreakStart = False
            Next
            For Each grp In tablixes.GroupBy(Function(t) t.SourcePageIndex).Where(Function(g) g.Key > 0)
                Dim topMost = grp.Where(Function(t) Not t.IsRightTrack AndAlso Not t.IsNested).OrderBy(Function(t) t.TopPt).FirstOrDefault()
                If topMost Is Nothing Then
                    topMost = grp.OrderBy(Function(t) t.TopPt).FirstOrDefault()
                End If
                If topMost IsNot Nothing Then topMost.PageBreakStart = True
            Next
        End Sub

        Private Shared Function FindAlignedOperatorXs(ByVal spans As List(Of TextSpanIr)) As List(Of Double)
            Dim candXs As New List(Of Double)()
            For Each sp In spans
                Dim t As String = sp.Text.Trim()
                If t = ":" OrElse t = "=" Then
                    candXs.Add(sp.X0)
                Else
                    Dim pm = PrefixColonRegex.Match(t)
                    If pm.Success Then
                        candXs.Add(sp.X0)
                    Else
                        Dim im = InlineColonRegex.Match(t)
                        If im.Success Then
                            Dim ratio As Double = (im.Groups(1).Value.Length + 0.5) / Math.Max(1, t.Length)
                            candXs.Add(sp.X0 + sp.Width * ratio)
                        End If
                    End If
                End If
            Next
            Dim clustered = ClusterValues(candXs, ColonClusterTolPt)
            Return clustered.Where(Function(cx) candXs.Count(Function(x) Math.Abs(x - cx) <= ColonClusterTolPt) >= 2).ToList()
        End Function

        Private Shared Function SplitInlineMarkersAndOperators(
            ByVal rowSpans As List(Of TextSpanIr),
            ByVal strategy As SolverStrategyKind,
            ByVal alignedOpXs As List(Of Double),
            ByVal rowIsSubTable As Boolean) As List(Of TextSpanIr)

            Dim result As New List(Of TextSpanIr)()
            For Each sp In rowSpans
                Dim t As String = sp.Text.Trim()
                Dim activeSpan As TextSpanIr = sp

                If Not rowIsSubTable AndAlso (strategy = SolverStrategyKind.IndentationClauseSolver OrElse strategy = SolverStrategyKind.KeyValueSubGridFlattener) Then
                    Dim mm = InlineMarkerRegex.Match(t)
                    If mm.Success Then
                        Dim mw As Double = Math.Clamp(mm.Groups(1).Value.Length * sp.FontSize * 0.6 + 4.0, 10.0, 24.0)
                        result.Add(CloneSpan(sp, mm.Groups(1).Value, sp.X0, sp.X0 + mw))
                        activeSpan = CloneSpan(sp, mm.Groups(2).Value, sp.X0 + mw, Math.Max(sp.X0 + mw + 10.0, sp.X1))
                        t = activeSpan.Text.Trim()
                        If strategy = SolverStrategyKind.IndentationClauseSolver Then
                            result.Add(activeSpan)
                            Continue For
                        End If
                    End If
                End If

                If strategy = SolverStrategyKind.HLineOperatorSolver OrElse strategy = SolverStrategyKind.KeyValueSubGridFlattener Then
                    Dim pm = PrefixColonRegex.Match(t)
                    If pm.Success Then
                        Dim matchedOpX As Double = If(alignedOpXs.Any(Function(ax) Math.Abs(ax - activeSpan.X0) <= 4.0), alignedOpXs.First(Function(ax) Math.Abs(ax - activeSpan.X0) <= 4.0), activeSpan.X0)
                        result.Add(CloneSpan(activeSpan, pm.Groups(1).Value, matchedOpX, matchedOpX + 9.0))
                        result.Add(CloneSpan(activeSpan, pm.Groups(2).Value.Trim(), matchedOpX + 11.0, Math.Max(matchedOpX + 20.0, activeSpan.X1)))
                        Continue For
                    End If

                    Dim im = InlineColonRegex.Match(t)
                    If im.Success Then
                        Dim ratio As Double = (im.Groups(1).Value.Length + 0.5) / Math.Max(1, t.Length)
                        Dim estOpX As Double = activeSpan.X0 + activeSpan.Width * ratio
                        Dim snapped = alignedOpXs.Where(Function(ax) Math.Abs(ax - estOpX) <= 18.0 AndAlso ax > activeSpan.X0 + 10.0).OrderBy(Function(ax) Math.Abs(ax - estOpX)).ToList()
                        Dim opX As Double = If(snapped.Count > 0, snapped(0), estOpX)
                        result.Add(CloneSpan(activeSpan, im.Groups(1).Value.Trim(), activeSpan.X0, Math.Max(activeSpan.X0 + 8.0, opX - 2.0)))
                        result.Add(CloneSpan(activeSpan, im.Groups(2).Value, opX, opX + 9.0))
                        result.Add(CloneSpan(activeSpan, im.Groups(3).Value.Trim(), opX + 11.0, Math.Max(opX + 20.0, activeSpan.X1)))
                        Continue For
                    End If
                End If
                result.Add(activeSpan)
            Next
            Return result
        End Function

        Private Shared Function CoalesceInlineGroups(
            ByVal expanded As List(Of TextSpanIr),
            ByVal vLines As List(Of LineSegmentIr),
            ByVal alignedOpXs As List(Of Double),
            ByVal midY As Double,
            ByVal rowIsSubTable As Boolean) As List(Of CellSpanGroup)

            Dim ordered = expanded.OrderBy(Function(s) s.X0).ToList()
            Dim groups As New List(Of List(Of TextSpanIr))()
            Dim activeVs = vLines.Where(Function(v) v.Y0 - 2.0 <= midY AndAlso midY <= v.Y1 + 2.0).ToList()

            For Each cur In ordered
                Dim curTrim As String = cur.Text.Trim()
                If String.IsNullOrWhiteSpace(curTrim) Then Continue For

                If groups.Count = 0 Then
                    groups.Add(New List(Of TextSpanIr) From {cur})
                    Continue For
                End If

                Dim curGrp = groups(groups.Count - 1)
                Dim prev = curGrp(curGrp.Count - 1)
                Dim prevTrim As String = prev.Text.Trim()
                Dim gap As Double = cur.X0 - prev.X1
                Dim maxJoinGap As Double = If(rowIsSubTable, Math.Max(6.0, prev.FontSize * 0.75), Math.Max(8.0, prev.FontSize * 1.1))

                Dim isSpecialToken As Boolean = StandaloneMarkerRegex.IsMatch(prevTrim) OrElse
                                                StandaloneMarkerRegex.IsMatch(curTrim) OrElse
                                                prevTrim = ":" OrElse prevTrim = "=" OrElse
                                                curTrim = ":" OrElse curTrim = "=" OrElse
                                                PrefixColonRegex.IsMatch(curTrim)
                Dim atAlignedOp As Boolean = alignedOpXs.Any(Function(ax) Math.Abs(ax - cur.X0) <= 4.0)
                Dim hasCrossVLine As Boolean = activeVs.Any(Function(v) v.X0 > prev.X0 + 1.0 AndAlso v.X0 < cur.X1 - 1.0)

                If Not isSpecialToken AndAlso Not atAlignedOp AndAlso Not hasCrossVLine AndAlso gap <= maxJoinGap Then
                    curGrp.Add(cur)
                Else
                    groups.Add(New List(Of TextSpanIr) From {cur})
                End If
            Next

            Dim result As New List(Of CellSpanGroup)(groups.Count)
            For Each gSpans In groups
                result.Add(New CellSpanGroup With {
                    .Spans = gSpans,
                    .X0 = gSpans(0).X0,
                    .X1 = gSpans.Max(Function(s) s.X1),
                    .Text = JoinCellSpans(gSpans),
                    .Runs = BuildRunsFromSpans(gSpans),
                    .Primary = gSpans(0)
                })
            Next
            Return result
        End Function

        Private Shared Function PruneEmptyEdgeGhostColumns(
            ByVal bounds As List(Of Double),
            ByVal spans As List(Of TextSpanIr),
            ByVal vLines As List(Of LineSegmentIr),
            ByVal widthPt As Double) As List(Of Double)

            Dim pruned = New List(Of Double)(bounds)
            If pruned.Count >= 3 Then
                Dim b1 As Double = pruned(1)
                Dim anyLeftContent As Boolean = spans.Any(Function(s) s.X0 < b1 - 2.0) OrElse vLines.Any(Function(v) v.X0 < b1 - 2.0)
                If Not anyLeftContent AndAlso b1 <= 18.0 Then
                    pruned.RemoveAt(1)
                End If
            End If
            If pruned.Count >= 3 Then
                Dim bLast As Double = pruned(pruned.Count - 2)
                Dim anyRightContent As Boolean = spans.Any(Function(s) s.X1 > bLast + 2.0) OrElse vLines.Any(Function(v) v.X0 > bLast + 2.0)
                If Not anyRightContent AndAlso widthPt - bLast <= 14.0 Then
                    pruned.RemoveAt(pruned.Count - 2)
                End If
            End If
            Return pruned
        End Function

        Private Shared Function BuildBannerCell(
            ByVal banner As FillBoxIr,
            ByVal titleText As String,
            ByVal colSpan As Integer,
            Optional ByVal bannerCentered As Boolean = False,
            Optional ByVal bannerSpans As List(Of TextSpanIr) = Nothing) As CompiledCell

            Dim isDark As Boolean = banner.Luminance < 0.45
            Dim fgHex As String = If(isDark, "#FFFFFF", "#0F172A")
            Dim runs As List(Of CompiledTextRun)
            Dim primaryFam As String = "Arial"
            Dim primaryFs As Double = 9.5
            Dim primaryBold As Boolean = True
            Dim primaryItalic As Boolean = False

            If bannerSpans IsNot Nothing AndAlso bannerSpans.Count > 0 Then
                runs = BuildRunsFromSpans(bannerSpans)
                For Each rn In runs
                    rn.ColorHex = fgHex
                Next
                If runs.Count > 0 Then
                    primaryFam = runs(0).FontFamily
                    primaryFs = runs(0).FontSizePt
                    primaryBold = runs(0).IsBold
                    primaryItalic = runs(0).IsItalic
                End If
            Else
                runs = New List(Of CompiledTextRun) From {
                    New CompiledTextRun With {
                        .Text = titleText,
                        .FontFamily = "Arial",
                        .FontSizePt = 9.5,
                        .IsBold = True,
                        .IsItalic = False,
                        .ColorHex = fgHex
                    }
                }
            End If

            Return New CompiledCell With {
                .ColSpan = Math.Max(1, colSpan),
                .Name = "BannerCell",
                .Text = titleText,
                .Runs = runs,
                .FontFamily = primaryFam,
                .FontSizePt = primaryFs,
                .IsBold = primaryBold,
                .IsItalic = primaryItalic,
                .TextColorHex = fgHex,
                .BackgroundHex = banner.FillHex,
                .TextAlign = If(bannerCentered, "Center", "Left"),
                .VerticalAlign = "Middle",
                .PadTopPt = 2.0,
                .PadBottomPt = 2.0,
                .PadLeftPt = 5.0,
                .PadRightPt = 5.0,
                .LineHeightPt = Math.Round(Math.Max(11.5, primaryFs * 1.3), 2)
            }
        End Function

        Private Shared Function ClusterSpansIntoRows(ByVal spans As List(Of TextSpanIr)) As List(Of List(Of TextSpanIr))
            Dim sorted = spans.OrderBy(Function(s) Math.Floor(s.Y0 / BaselineQuantPt) * BaselineQuantPt).ThenBy(Function(s) s.X0).ToList()
            Dim rows As New List(Of List(Of TextSpanIr))()
            For Each sp In sorted
                If rows.Count > 0 AndAlso Math.Abs(sp.Y0 - rows(rows.Count - 1)(0).Y0) <= Math.Min(3.5, sp.FontSize * 0.45) Then
                    rows(rows.Count - 1).Add(sp)
                Else
                    rows.Add(New List(Of TextSpanIr) From {sp})
                End If
            Next
            For Each r In rows
                r.Sort(Function(a, b) a.X0.CompareTo(b.X0))
            Next
            Return rows
        End Function

        Private Shared Function DedupSegments(ByVal items As List(Of LineSegmentIr), ByVal horizontal As Boolean) As List(Of LineSegmentIr)
            If items.Count = 0 Then Return items
            Dim sorted = If(horizontal, items.OrderBy(Function(l) l.Y0).ThenBy(Function(l) l.X0).ToList(), items.OrderBy(Function(l) l.X0).ThenBy(Function(l) l.Y0).ToList())
            Dim merged As New List(Of LineSegmentIr) From {sorted(0)}
            For i As Integer = 1 To sorted.Count - 1
                Dim cur = sorted(i)
                Dim prev = merged(merged.Count - 1)
                If horizontal AndAlso Math.Abs(cur.Y0 - prev.Y0) <= DedupTolPt AndAlso cur.X0 <= prev.X1 + 3.0 Then
                    prev.X0 = Math.Min(prev.X0, cur.X0)
                    prev.X1 = Math.Max(prev.X1, cur.X1)
                ElseIf Not horizontal AndAlso Math.Abs(cur.X0 - prev.X0) <= DedupTolPt AndAlso cur.Y0 <= prev.Y1 + 3.0 Then
                    prev.Y0 = Math.Min(prev.Y0, cur.Y0)
                    prev.Y1 = Math.Max(prev.Y1, cur.Y1)
                Else
                    merged.Add(cur)
                End If
            Next
            Return merged
        End Function

        Private Shared Function ClusterValues(ByVal vals As List(Of Double), ByVal tol As Double) As List(Of Double)
            If vals.Count = 0 Then Return New List(Of Double)()
            Dim sorted = vals.OrderBy(Function(v) v).ToList()
            Dim groups As New List(Of List(Of Double)) From {New List(Of Double) From {sorted(0)}}
            For i As Integer = 1 To sorted.Count - 1
                Dim avg As Double = groups(groups.Count - 1).Average()
                If Math.Abs(sorted(i) - avg) <= tol Then
                    groups(groups.Count - 1).Add(sorted(i))
                Else
                    groups.Add(New List(Of Double) From {sorted(i)})
                End If
            Next
            Return groups.Select(Function(g) Math.Round(g.Average(), 2)).ToList()
        End Function

        Private Shared Function DeduplicateGridBounds(ByVal clustered As List(Of Double), ByVal minColW As Double, ByVal widthPt As Double) As List(Of Double)
            Dim bounds As New List(Of Double) From {0.0}
            For Each x In clustered
                If x - bounds(bounds.Count - 1) >= minColW AndAlso widthPt - x >= minColW Then
                    bounds.Add(x)
                End If
            Next
            bounds.Add(widthPt)
            Return bounds
        End Function

        Private Shared Function FindClosestStartCol(ByVal x0 As Double, ByVal colBounds As List(Of Double), ByVal numCols As Integer) As Integer
            Dim bestCol As Integer = 0
            Dim bestDist As Double = Double.MaxValue
            For c As Integer = 0 To numCols - 1
                Dim dist As Double = Math.Abs(x0 - colBounds(c))
                If dist <= 4.5 AndAlso dist < bestDist Then
                    bestDist = dist
                    bestCol = c
                End If
            Next
            If bestDist < Double.MaxValue Then Return bestCol
            For c As Integer = 0 To numCols - 1
                If x0 >= colBounds(c) Then bestCol = c
            Next
            Return Math.Clamp(bestCol, 0, Math.Max(0, numCols - 1))
        End Function

        Private Shared Function JoinCellSpans(ByVal cellSpans As List(Of TextSpanIr)) As String
            If cellSpans.Count = 0 Then Return String.Empty
            Dim sb As New System.Text.StringBuilder()
            For i As Integer = 0 To cellSpans.Count - 1
                Dim cur = cellSpans(i)
                Dim curTrim = cur.Text.Trim()
                If String.IsNullOrEmpty(curTrim) Then Continue For
                If sb.Length > 0 Then
                    Dim prev = cellSpans(i - 1)
                    Dim sameLine As Boolean = Math.Abs(cur.Y0 - prev.Y0) <= 3.0
                    If sameLine Then
                        Dim gap As Double = cur.X0 - prev.X1
                        Dim needsSpace As Boolean = prev.Text.EndsWith(" ") OrElse cur.Text.StartsWith(" ") OrElse gap >= Math.Max(0.8, prev.FontSize * 0.12)
                        If needsSpace Then sb.Append(" ")
                    Else
                        sb.Append(Environment.NewLine)
                    End If
                End If
                sb.Append(curTrim)
            Next
            Return sb.ToString()
        End Function

        Private Shared Function BuildRunsFromSpans(ByVal cellSpans As List(Of TextSpanIr)) As List(Of CompiledTextRun)
            Dim runs As New List(Of CompiledTextRun)()
            If cellSpans Is Nothing OrElse cellSpans.Count = 0 Then Return runs

            Dim prevNonEmpty As TextSpanIr = Nothing
            For i As Integer = 0 To cellSpans.Count - 1
                Dim cur = cellSpans(i)
                Dim curTrim As String = cur.Text.Trim()
                If String.IsNullOrEmpty(curTrim) Then Continue For

                Dim sep As String = String.Empty
                If prevNonEmpty IsNot Nothing Then
                    Dim sameLine As Boolean = Math.Abs(cur.Y0 - prevNonEmpty.Y0) <= 3.0
                    If sameLine Then
                        Dim gap As Double = cur.X0 - prevNonEmpty.X1
                        If prevNonEmpty.Text.EndsWith(" ") OrElse cur.Text.StartsWith(" ") OrElse gap >= Math.Max(0.8, prevNonEmpty.FontSize * 0.12) Then
                            sep = " "
                        End If
                    Else
                        sep = Environment.NewLine
                    End If
                End If

                Dim fontFam As String = If(String.IsNullOrWhiteSpace(cur.FontName), "Arial", cur.FontName)
                Dim colorHex As String = If(String.IsNullOrWhiteSpace(cur.ColorHex), "#0F172A", cur.ColorHex)
                Dim chunk As String = sep & curTrim

                If runs.Count > 0 Then
                    Dim last = runs(runs.Count - 1)
                    If String.Equals(last.FontFamily, fontFam, StringComparison.Ordinal) AndAlso
                       Math.Abs(last.FontSizePt - cur.FontSize) <= 0.25 AndAlso
                       last.IsBold = cur.IsBold AndAlso
                       last.IsItalic = cur.IsItalic AndAlso
                       String.Equals(last.ColorHex, colorHex, StringComparison.OrdinalIgnoreCase) Then
                        last.Text &= chunk
                        prevNonEmpty = cur
                        Continue For
                    End If
                End If

                If Not String.IsNullOrEmpty(sep) AndAlso runs.Count > 0 Then
                    runs(runs.Count - 1).Text &= sep
                    chunk = curTrim
                End If

                runs.Add(New CompiledTextRun With {
                    .Text = chunk,
                    .FontFamily = fontFam,
                    .FontSizePt = cur.FontSize,
                    .IsBold = cur.IsBold,
                    .IsItalic = cur.IsItalic,
                    .ColorHex = colorHex
                })
                prevNonEmpty = cur
            Next
            Return runs
        End Function

        Private Shared Sub AppendCellRuns(ByVal targetCell As CompiledCell, ByVal sourceCell As CompiledCell, ByVal separator As String)
            If targetCell Is Nothing OrElse sourceCell Is Nothing Then Return
            If targetCell.Runs Is Nothing OrElse targetCell.Runs.Count = 0 Then
                targetCell.Runs = New List(Of CompiledTextRun)()
                If Not String.IsNullOrWhiteSpace(targetCell.Text) Then
                    targetCell.Runs.Add(New CompiledTextRun With {
                        .Text = targetCell.Text.Trim(),
                        .FontFamily = targetCell.FontFamily,
                        .FontSizePt = targetCell.FontSizePt,
                        .IsBold = targetCell.IsBold,
                        .IsItalic = targetCell.IsItalic,
                        .ColorHex = targetCell.TextColorHex
                    })
                End If
            End If

            Dim srcRuns As List(Of CompiledTextRun) = If(sourceCell.Runs IsNot Nothing AndAlso sourceCell.Runs.Count > 0,
                sourceCell.Runs,
                New List(Of CompiledTextRun) From {
                    New CompiledTextRun With {
                        .Text = If(sourceCell.Text, String.Empty).Trim(),
                        .FontFamily = sourceCell.FontFamily,
                        .FontSizePt = sourceCell.FontSizePt,
                        .IsBold = sourceCell.IsBold,
                        .IsItalic = sourceCell.IsItalic,
                        .ColorHex = sourceCell.TextColorHex
                    }
                })

            Dim needSep As Boolean = targetCell.Runs.Count > 0 AndAlso Not String.IsNullOrEmpty(separator)
            For Each sr In srcRuns
                If String.IsNullOrEmpty(sr.Text) Then Continue For
                If needSep Then
                    targetCell.Runs(targetCell.Runs.Count - 1).Text &= separator
                    needSep = False
                End If
                Dim last = If(targetCell.Runs.Count > 0, targetCell.Runs(targetCell.Runs.Count - 1), Nothing)
                If last IsNot Nothing AndAlso
                   String.Equals(last.FontFamily, sr.FontFamily, StringComparison.Ordinal) AndAlso
                   Math.Abs(last.FontSizePt - sr.FontSizePt) <= 0.25 AndAlso
                   last.IsBold = sr.IsBold AndAlso
                   last.IsItalic = sr.IsItalic AndAlso
                   String.Equals(last.ColorHex, sr.ColorHex, StringComparison.OrdinalIgnoreCase) Then
                    last.Text &= sr.Text
                Else
                    targetCell.Runs.Add(New CompiledTextRun With {
                        .Text = sr.Text,
                        .FontFamily = sr.FontFamily,
                        .FontSizePt = sr.FontSizePt,
                        .IsBold = sr.IsBold,
                        .IsItalic = sr.IsItalic,
                        .ColorHex = sr.ColorHex
                    })
                End If
            Next

            targetCell.Text = $"{If(targetCell.Text, String.Empty).Trim()}{separator}{If(sourceCell.Text, String.Empty).Trim()}".Trim()
        End Sub

        Private Shared Function InferCellAlign(
            ByVal cellSpans As List(Of TextSpanIr),
            ByVal x0 As Double,
            ByVal x1 As Double,
            ByVal isHeader As Boolean,
            Optional ByVal colDominantX0Pt As Double = -1.0,
            Optional ByVal colIsFlushLeft As Boolean = False) As String

            If cellSpans.Count = 0 Then Return "Left"
            Dim colW As Double = Math.Max(1.0, x1 - x0)
            Dim colMid As Double = (x0 + x1) / 2.0
            Dim textMinX As Double = cellSpans.Min(Function(s) s.X0)
            Dim textMaxX As Double = cellSpans.Max(Function(s) s.X1)
            Dim textMid As Double = (textMinX + textMaxX) / 2.0
            Dim leftInset As Double = textMinX - x0
            Dim rightInset As Double = x1 - textMaxX

            Dim visualLines = cellSpans.
                GroupBy(Function(s) Math.Floor(s.Y0 / 2.0)).
                Select(Function(lg) lg.OrderBy(Function(s) s.X0).ToList()).
                ToList()

            Dim isWrappedFlushLeft As Boolean = False
            Dim allLinesCentered As Boolean = True
            If visualLines.Count >= 2 Then
                Dim lineMinXs = visualLines.Select(Function(lg) lg.Min(Function(s) s.X0)).ToList()
                Dim lineMaxXs = visualLines.Select(Function(lg) lg.Max(Function(s) s.X1)).ToList()
                Dim minRightIn = visualLines.Min(Function(lg) x1 - lg.Max(Function(s) s.X1))
                Dim maxRightIn = visualLines.Max(Function(lg) x1 - lg.Max(Function(s) s.X1))
                isWrappedFlushLeft = (lineMinXs.Max() - lineMinXs.Min() <= 3.5) AndAlso (maxRightIn - minRightIn >= 6.0)
                allLinesCentered = visualLines.All(Function(lg)
                                                       Dim lm = (lg.Min(Function(s) s.X0) + lg.Max(Function(s) s.X1)) / 2.0
                                                       Return Math.Abs(lm - colMid) <= 6.0
                                                   End Function)
            End If

            If isWrappedFlushLeft Then Return "Left"

            Dim flushToLeftAnchor As Boolean = colDominantX0Pt >= 0.0 AndAlso
                                               Math.Abs(textMinX - colDominantX0Pt) <= BoldMergeXTolPt AndAlso
                                               (colIsFlushLeft OrElse rightInset > leftInset + 4.0)

            If Math.Abs(textMid - colMid) <= 4.0 AndAlso
               leftInset > BoldMergeXTolPt AndAlso
               rightInset > BoldMergeXTolPt AndAlso
               Math.Abs(leftInset - rightInset) <= Math.Max(6.0, colW * 0.12) AndAlso
               allLinesCentered AndAlso
               (isHeader OrElse Not flushToLeftAnchor) Then
                Return "Center"
            End If

            Dim txt As String = String.Join(" ", cellSpans.Select(Function(s) s.Text.Trim()))
            If Not isHeader AndAlso Regex.IsMatch(txt, "^(?:\(?\s*-?\d[\d.,]*\s*%?\s*\)?|Rp\s*[\d.,-]+|-)$", RegexOptions.IgnoreCase) Then
                Return "Right"
            End If
            Return "Left"
        End Function

        Friend Shared Function EstimateRowHeightPt(
            ByVal cells As List(Of CompiledCell),
            ByVal colWidthsPt As List(Of Double),
            Optional ByVal useMinPadding As Boolean = False) As Double

            If cells Is Nothing OrElse cells.Count = 0 Then
                Dim fallbackFont As Double = 8.5
                Dim fallbackPad As Double = If(useMinPadding, 0.25, 1.5)
                Dim fallbackStep As Double = fallbackFont * If(useMinPadding, 1.18, 1.26)
                Return Math.Round(fallbackStep + (2.0 * fallbackPad), 2)
            End If

            Dim maxH As Double = 0.0
            Dim col As Integer = 0
            For Each cell In cells
                Dim colSpan As Integer = Math.Max(1, cell.ColSpan)
                Dim spanW As Double = 0.0
                If colWidthsPt IsNot Nothing Then
                    For k As Integer = 0 To colSpan - 1
                        If col + k < colWidthsPt.Count Then spanW += colWidthsPt(col + k)
                    Next
                End If
                col += colSpan

                If cell.IsNestedTablix AndAlso cell.NestedTablix IsNot Nothing Then
                    Dim nestedFloor As Double = If(cell.NestedTablix.Rows IsNot Nothing AndAlso cell.NestedTablix.Rows.Count > 0,
                        cell.NestedTablix.Rows.Sum(Function(nr) If(useMinPadding, nr.MinContentHeightPt, nr.HeightPt)),
                        cell.NestedTablix.HeightPt)
                    maxH = Math.Max(maxH, Math.Max(cell.NestedTablix.HeightPt, nestedFloor))
                    Continue For
                End If

                Dim padT As Double = If(useMinPadding, Math.Min(Math.Max(0.0, cell.PadTopPt), 0.25), Math.Max(0.0, cell.PadTopPt))
                Dim padB As Double = If(useMinPadding, Math.Min(Math.Max(0.0, cell.PadBottomPt), 0.25), Math.Max(0.0, cell.PadBottomPt))
                Dim innerW As Double = Math.Max(12.0, spanW - Math.Max(0.0, cell.PadLeftPt) - Math.Max(0.0, cell.PadRightPt))

                Dim effFont As Double = cell.FontSizePt
                If cell.Runs IsNot Nothing AndAlso cell.Runs.Count > 0 Then
                    Dim maxRunFont As Double = cell.Runs.Max(Function(rn) If(rn.FontSizePt > 0.0, rn.FontSizePt, cell.FontSizePt))
                    effFont = Math.Max(effFont, maxRunFont)
                End If
                effFont = Math.Max(4.0, effFont)

                Dim hasAnyBold As Boolean = cell.IsBold OrElse (cell.Runs IsNot Nothing AndAlso cell.Runs.Any(Function(rn) rn.IsBold))
                ' Conservative Arial character-width estimate prevents ReportViewerCore GDI+ line clipping
                Dim charW As Double = Math.Max(2.5, effFont * If(hasAnyBold, 0.57, 0.52))
                Dim spaceW As Double = Math.Max(1.4, effFont * 0.28)

                Dim cellText As String = If(Not String.IsNullOrEmpty(cell.Text),
                    cell.Text,
                    If(cell.Runs IsNot Nothing AndAlso cell.Runs.Count > 0, String.Concat(cell.Runs.Select(Function(rn) rn.Text)), String.Empty))

                Dim lines As Integer = 0
                For Each seg In cellText.Split(New String() {vbCrLf, vbLf}, StringSplitOptions.None)
                    If String.IsNullOrWhiteSpace(seg) Then
                        lines += 1
                    Else
                        Dim words = seg.Split(New Char() {" "c, ControlChars.Tab}, StringSplitOptions.RemoveEmptyEntries)
                        If words.Length = 0 Then
                            lines += 1
                        Else
                            Dim segLines As Integer = 1
                            Dim curW As Double = 0.0
                            For Each w In words
                                Dim wPx As Double = w.Length * charW
                                If curW = 0.0 Then
                                    If wPx > innerW Then
                                        Dim extra As Integer = CInt(Math.Ceiling(wPx / innerW)) - 1
                                        segLines += extra
                                        curW = wPx - extra * innerW
                                    Else
                                        curW = wPx
                                    End If
                                ElseIf curW + spaceW + wPx <= innerW Then
                                    curW += spaceW + wPx
                                Else
                                    segLines += 1
                                    If wPx > innerW Then
                                        Dim extra As Integer = CInt(Math.Ceiling(wPx / innerW)) - 1
                                        segLines += extra
                                        curW = wPx - extra * innerW
                                    Else
                                        curW = wPx
                                    End If
                                End If
                            Next
                            lines += segLines
                        End If
                    End If
                Next
                lines = Math.Max(1, lines)

                Dim effectiveLineH As Double = If(cell.LineHeightPt > 0.0 AndAlso Not String.IsNullOrWhiteSpace(cellText),
                    cell.LineHeightPt,
                    effFont * 1.25)
                Dim lineStep As Double = If(useMinPadding,
                    Math.Max(effFont * 1.18, Math.Min(effectiveLineH, effFont * 1.24)),
                    Math.Max(effectiveLineH, effFont * 1.26))
                Dim rowMetricFloorH As Double = (lines * lineStep) + padT + padB
                If rowMetricFloorH > maxH Then maxH = rowMetricFloorH
            Next
            Return Math.Round(maxH, 2)
        End Function

        Private Shared Function CloneSpan(ByVal src As TextSpanIr, ByVal text As String, ByVal x0 As Double, ByVal x1 As Double) As TextSpanIr
            Return New TextSpanIr With {
                .Text = text, .X0 = x0, .Y0 = src.Y0, .X1 = x1, .Y1 = src.Y1,
                .FontSize = src.FontSize, .FontName = src.FontName,
                .IsBold = src.IsBold, .IsItalic = src.IsItalic, .ColorHex = src.ColorHex
            }
        End Function

        Private Shared Function ShiftSpanOrigin(ByVal s As TextSpanIr, ByVal dx As Double, ByVal dy As Double) As TextSpanIr
            Return New TextSpanIr With {
                .Text = s.Text, .X0 = Math.Max(0.0, s.X0 + dx), .Y0 = Math.Max(0.0, s.Y0 + dy),
                .X1 = Math.Max(1.0, s.X1 + dx), .Y1 = Math.Max(1.0, s.Y1 + dy),
                .FontSize = s.FontSize, .FontName = s.FontName, .IsBold = s.IsBold, .IsItalic = s.IsItalic, .ColorHex = s.ColorHex
            }
        End Function

        Private Shared Function ShiftLineOrigin(ByVal l As LineSegmentIr, ByVal dx As Double, ByVal dy As Double) As LineSegmentIr
            Return New LineSegmentIr With {
                .X0 = Math.Max(0.0, l.X0 + dx), .Y0 = Math.Max(0.0, l.Y0 + dy),
                .X1 = Math.Max(0.0, l.X1 + dx), .Y1 = Math.Max(0.0, l.Y1 + dy)
            }
        End Function

        Private Shared Function ShiftFillOrigin(ByVal f As FillBoxIr, ByVal dx As Double, ByVal dy As Double) As FillBoxIr
            Return New FillBoxIr With {
                .X0 = Math.Max(0.0, f.X0 + dx), .Y0 = Math.Max(0.0, f.Y0 + dy),
                .X1 = Math.Max(0.0, f.X1 + dx), .Y1 = Math.Max(0.0, f.Y1 + dy),
                .FillHex = f.FillHex, .Luminance = f.Luminance, .BorderHex = f.BorderHex
            }
        End Function

        Private Function NextName(ByVal prefix As String) As String
            Dim n = _nameSeq
            _nameSeq += 1
            Return $"{prefix}_{n}"
        End Function
    End Class

End Namespace
