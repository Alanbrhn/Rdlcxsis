# ReportGen & Proposal Report Adaptation Engine

A **100% deterministic, zero-AI** PDF-to-RDLC conversion, verification, and proposal adaptation platform for:

1. **PDF → RDLC 2016 Conversion & Verification Studio (`reportgen` CLI & Conversion Studio UI)** — Decomposes uploaded PDFs into a Dual-Layer Hybrid + Repeating Tablix RDLC 2016 XML layout (`cm` precision, Layer 0 text-stripped backgrounds, fake-bold deduplicated inline `<TextRun>` formatting, auto-bound `<ReportParameters>`, and broken-glyph crop fallbacks), renders previews directly from `.rdlc` XML, and verifies pixel parity against the original PDF.
2. **Proposal Report Adaptation (`proposal-cli` & Proposal UI)** — Automates creating new insurance/proposal reports from proven production **VB.NET** + **RDLC 2008** benchmark implementations via **minimal mutation** (`COPY → RENAME → PATCH ONLY REQUIRED PARTS`).

---

## Core Architectural Principles

- **100% Deterministic, Zero-AI Execution**: Every pipeline stage (geometry extraction, Dual-Layer Hybrid + Tablix reconstruction, parameter binding, RDLC XML serialization, VB.NET logic generation, and visual diffing) runs deterministically offline with reproducible SHA-256 outputs and zero external LLM dependencies or API keys.
- **VB.NET & RDLC Contract**: Core conversion targets strict RDLC 2016 (`http://schemas.microsoft.com/sqlserver/reporting/2016/01/reportdefinition`) with `cm` units; Proposal Adaptation preserves existing target `.vb` (`ProposalBuilder.vb`, `ProposalElement.vb`) and `.rdlc` (`2008/01/reportdefinition`) implementations verbatim (~87–95% reused).
- **True RDLC XML Preview & Visual Parity**: `RdlcVisualPreviewRenderer` parses generated `.rdlc` XML directly, expands repeating Tablix detail rows, evaluates `Code.*` expressions and runtime `ReportParameters`, and exports both interactive HTML sandboxes and downloadable PDFs verified with Ghostscript + `pixelmatch`.
- **Safe Staging & Human Approval Gate**: Generated artifacts are isolated under `output/<ProductCode>/` and never written into the target repository without passing tests, SHA-256 verification, explicit human approval (`approval.json`), dry-run inspection, and collision protection.

---

## Implemented Capabilities (Phases 1 & 2 + Core Engine)

### Phase 1 — Project Scanner, Product Discovery & Dependency Reconciliation
- **VB.NET AST Parsing (`src/engine/proposal/vbAstAnalyzer.ts`)**: Starts from each `*ProposalBuilder.vb` entry point to extract classes, modules, namespaces, methods, constructors (`New <Element>`), `ProductEngine` calls, `DataTable` columns, and `1..N` `.rdlc` references.
- **Reconciled Dependency Graph (`src/engine/proposal/projectScanner.ts`)**:
  - Maps `ProposalBuilder` → `1..N Element classes` → `1..N RDLC files` → `DataSets` / `Parameters` / `ProductEngine`.
  - Classifies RDLCs as `direct`, `indirect`, or `shared`.
  - Surfaces `sharedRdlcs`, `unusedRdlcCandidates`, and `unresolvedReferences` (for example flagging missing `*ProposalElement` classes referenced by a Builder).

### Phase 2 — Deterministic `TechnologyProfile` Detection
- **Target Stack Inspection (`src/engine/proposal/technologyDetector.ts`)**:
  - Parses `.vbproj` / `.csproj` (`Sdk`, `TargetFramework`, `OutputType`, `RootNamespace`, `OptionStrict`, `<Compile>`, `<EmbeddedResource>`, `<PackageReference>`) and inspects `.rdlc` XML namespaces (`2008` vs `2016`).
  - Probes host binary availability (`dotnet`, `msbuild`, `vbc`) honestly without fabricating runtime results.
  - Persists `analysis/technology-profile.json` and `analysis/project-analysis.json` in staging and enforces `VB.NET` + `RDLC 2008` as hard generation/validation constraints.
  - Emits explicit `TECHNOLOGY_DETECTION_FAILED` diagnostics when pointed at an invalid or non-.NET directory.

### Adaptation, Testing, Staging & Safe Project Insertion
- **Two-PDF Workflow**:
  - **PDF A (New Product Template)**: Drives section diffs, geometry, and layout adjustments.
  - **PDF B (Reference System PDF)**: Extracts realistic sample values with coordinates and 4-tier provenance (`extracted | inferred | unavailable | manually_supplied`), plus manual field confirmation.
- **Minimal-Mutation Patching & Diff Accounting**:
  - `MinimalMutationPatcher` preserves unrelated VB.NET helper methods verbatim and generates `UNCHANGED | RENAMED | MODIFIED | ADDED | REMOVED | REQUIRES_REVIEW` symbol reports.
  - `Rdlc2008Patcher` clones all benchmark `.rdlc` files, rebinds `DataSources`/`DataSets`, adds only missing `<Field>`/`<ReportParameter>`/`<Tablix>` elements, and outputs strict **RDLC 2008**.
- **6 Stress-Test Sample Scenarios (`SampleScenarioBuilder`)**: Generates `Normal`, `EmptyNull`, `MultipleRows`, `LongText`, `DifferentStatus`, and `LargeNumeric` datasets alongside isolated `BuildReferenceDataTable()` adapters (`[REPORTGEN_MOCK]`).
- **Report Test Harness & Bounded `DiagnosisAgent`**: Validates VB.NET symbols, data bindings, strict `RDLC-2008` + 10-point Tablix rules across all RDLC files, visual regression (Ghostscript + `pixelmatch`), and runs up to 3 bounded repair attempts.
- **Controlled Insertion (`ProjectInserter`)**: Verifies `APPROVED` status and SHA-256 hashes, supports `--dry-run`, aborts on collisions unless `--allow-overwrite` is specified, creates `.reportgen-backup/` snapshots with automatic rollback, and registers `.vb` + `1..N .rdlc` items in `.vbproj`.

---

## Repository Structure

```text
├── server.ts                          # Express API + Vite dev middleware (port 3000)
├── reportgen.config.yaml              # Deterministic pipeline thresholds and path policies
├── src/
│   ├── cli/
│   │   ├── proposalCli.ts             # proposal-cli (tech-profile, scan, generate, test, approve, insert)
│   │   └── reportgen.ts               # Generic PDF -> RDLC/VB CLI
│   ├── engine/
│   │   ├── proposal/                  # Proposal Adaptation Engine
│   │   │   ├── projectStructureParser.ts  # Deterministic MSBuild .vbproj/.csproj/.sln parser
│   │   │   ├── reportGenProjectScanner.ts # ReportGen.Project.Scanner service & catalog builder
│   │   │   ├── technologyDetector.ts  # Phase 2 TechnologyProfile detector
│   │   │   ├── vbAstAnalyzer.ts       # Structural VB.NET AST & dependency graph builder
│   │   │   ├── projectScanner.ts      # Scanner facade & benchmark ranking
│   │   │   ├── benchmarkInspector.ts  # SHA-256 cached benchmark inspection
│   │   │   ├── dummyDataExtractor.ts  # PDF B extraction + provenance
│   │   │   ├── differentialAnalyzer.ts# Deterministic PDF A vs benchmark diff analyzer
│   │   │   ├── proposalDefinitionBuilder.ts
│   │   │   ├── minimalMutationPatcher.ts
│   │   │   ├── rdlc2008Patcher.ts
│   │   │   ├── sampleScenarioBuilder.ts
│   │   │   ├── reportTestHarness.ts
│   │   │   ├── stagingManager.ts
│   │   │   ├── projectInserter.ts
│   │   │   └── proposalOrchestrator.ts
│   │   ├── pdf/                       # PdfAnalyzer (Layer 0 stripping + spans) & GridReconstructor
│   │   ├── sectioning/                # Provider-neutral PDF Sectioning Engine, deterministic bounds & overlays
│   │   ├── rdlc/                      # TablixBuilder, ParameterDetector, RdlcGenerator, RdlcValidator, RdlcVisualPreviewRenderer
│   │   ├── vb/                        # Deterministic VB helper code generator
│   │   ├── testing/                   # LogicTestRunner & Ghostscript/pixelmatch VisualDiffEngine
│   │   └── agent/                     # ReportGenAgent orchestrator
│   ├── ui/                            # React ConversionStudio, LayoutInspector, ArtifactsPanel & ProposalWorkspace
│   └── samples/                       # Programmatic PDF fixtures for verification
├── samples/SampleProposalProject/     # Sample VB.NET + RDLC 2008 production-style project (MFA, ABC)
├── dotnet/
│   │   ├── src/
│   │   │   ├── ReportGen.Core/            # Shared .NET report models
│   │   │   ├── ReportGen.Project.Scanner/ # C# ReportGen.Project.Scanner library
│   │   │   ├── ReportGen.Rdlc/            # RDLC Tablix serializer
│   │   │   └── ReportGen.Vb/              # VB.NET code generator
│   │   └── vb-runner/                     # Standalone Windows VB.NET LocalReport.Render("PDF") runner
├── python/                            # Companion Python PDF/Excel helpers
└── tests/
    ├── run-agent-contract-tests.ts    # Contract & security boundary tests
    ├── run-llm-provider-tests.ts      # Sectioning provider governance & fail-closed host bridge tests
    ├── run-sectioning-tests.ts        # PDF Sectioning Engine (10 scenarios + 7 invariants + PPRU overlays)
    ├── run-e2e-tests.ts               # Core PDF -> RDLC/VB + Visual Parity E2E tests
    └── run-proposal-e2e.ts            # Proposal Adaptation Engine E2E tests
```

---

## Quick Start

### 1. Install & Run the Web Workbench
```bash
npm install
npm run dev
```
Open `http://localhost:3000`:
- Use **Conversion Studio** for side-by-side Original PDF vs Rendered RDLC comparison, Pixel Diff overlays, Live `ReportParameters` testing, and `.rdlc` / rendered `.pdf` downloads.
- Switch to **Proposal Adaptation** to scan `samples/SampleProposalProject`, inspect `TechnologyProfile` and AST dependency graphs, run the Two-PDF fixture (or upload custom PDF A / PDF B files), review diff/provenance/scenarios, approve staging, run `--dry-run`, and test controlled project insertion.

### 2. Proposal CLI (`proposal-cli`)
```bash
# Phase 2: Inspect target project technology profile
npm run proposal-cli -- tech-profile --project samples/SampleProposalProject

# ReportGen.Project.Scanner: Parse .vbproj/.csproj & generate deterministic product catalog
npm run proposal-cli -- catalog --project samples/SampleProposalProject

# Phase 1: AST scan, product discovery & dependency graph reconciliation
npm run proposal-cli -- scan --project samples/SampleProposalProject

# Generate staged VB.NET + RDLC 2008 artifacts using the built-in Two-PDF fixture
npm run proposal-cli -- generate --project samples/SampleProposalProject --product EGA --benchmark MFA --fixture

# Inspect test results
npm run proposal-cli -- test --generated output/EGA

# Explicitly approve staged artifacts
npm run proposal-cli -- approve --generated output/EGA --by lead-reviewer --override-warnings

# Preview and apply insertion into target project
npm run proposal-cli -- insert --project samples/SampleProposalProject --generated output/EGA --dry-run
npm run proposal-cli -- insert --project samples/SampleProposalProject --generated output/EGA --confirm
```

### 3. Build, Lint & Tests
```bash
npm run build
npm run lint
npx tsx tests/run-agent-contract-tests.ts
npx tsx tests/run-e2e-tests.ts
npx tsx tests/run-proposal-e2e.ts
```

---

## Staging Workspace Layout (`output/<PRODUCT>/`)

```text
output/<PRODUCT>/
├── analysis/
│   ├── technology-profile.json
│   ├── project-analysis.json
│   ├── template-analysis.json
│   └── benchmark-analysis.json
├── decision/
│   ├── modification-plan.json
│   └── proposal-definition.json
├── generated/
│   ├── <PRODUCT>ProposalBuilder.vb
│   ├── <PRODUCT>ProposalElement.vb
│   ├── <PRODUCT>ProposalLayout.rdlc
│   └── <PRODUCT>Benefit.rdlc          # Additional RDLCs when benchmark uses multi-RDLC
├── test/
│   ├── dummy-data.json                # Includes 6 stress scenarios
│   ├── validation-report.json
│   ├── test-results.json
│   └── visual-comparison.json
└── insert/
    ├── approval.json
    └── insert-manifest.json
```
*(Root-level copies are also maintained inside `output/<PRODUCT>/` for backwards compatibility with existing CLI flags.)*

---

## API Endpoints (`server.ts`)

- `GET /api/health` — Deterministic engine status and tool availability
- `POST /api/pipeline/run` — Execute PDF → RDLC 2016 conversion, XML preview render, and visual parity check (`enableSectioning=true` supported)
- `POST /api/pipeline/section` — Execute PDF Sectioning Engine (shared header/footer extraction, per-section RDLCs, JSON diagnostics, PNG overlays)
- `POST /api/pipeline/preview-render` — Re-render `.rdlc` XML with live `ReportParameters` overrides
- `POST /api/proposal/tech-profile` — Phase 2 `TechnologyProfile` inspection
- `POST /api/proposal/catalog` — `ReportGen.Project.Scanner` deterministic `.vbproj`/`.csproj` & `ProposalBuilder.vb` catalog
- `POST /api/proposal/scan` — Phase 1 + 2 project scan, parsed projects & dependency graph
- `POST /api/proposal/run` — Execute full Two-PDF adaptation pipeline into staging
- `POST /api/proposal/confirm-field` — Re-stage with manually confirmed PDF B field values
- `POST /api/proposal/approve` — Record explicit `APPROVED` / `REJECTED` decision with SHA-256 verification
- `POST /api/proposal/insert-dry-run` — Simulate target project insertion & collision checks
- `POST /api/proposal/insert-confirm` — Execute controlled copy + backup + `.vbproj` update

### PDF Sectioning CLI
```bash
npm run reportgen -- section <input.pdf> --output output/<docName> --schema 2008
```

---

## Environment Notes & Limitations

- **Offline Execution & Host LLM Bridge**: ReportGen ships zero bundled LLM SDKs or API keys and executes offline by default using `DeterministicMockSectioningProvider` (`mode: mock_deterministic`, `liveLlmExecuted: false`). Live semantic LLM sectioning requires the host environment (e.g., VS Code LM / host runtime) to inject an explicit `HostSectioningModelBridge` callback into `ReportGenAgent` with `sectioning.mode = 'host_bridge'`; without an injected bridge, `host_bridge` fails closed (`SECTIONING_HOST_MODEL_UNAVAILABLE`).
- In Linux containers without `dotnet`, `msbuild`, `vbc`, or Windows Microsoft ReportViewer installed, `TechnologyProfile` sets `compilerAvailableInEnvironment: false` and ReportViewer rendering honestly reports `NOT_VERIFIED_IN_ENVIRONMENT` (`"Rendering not verified in this environment."`).
- To compile and execute `LocalReport.Render("PDF")` on Windows with .NET 8 SDK installed, run the companion project under `dotnet/vb-runner/ReportViewerRunner.vbproj`.
