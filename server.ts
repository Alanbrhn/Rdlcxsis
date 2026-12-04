import crypto from 'crypto';
import { execFile, spawn } from 'child_process';
import dotenv from 'dotenv';
import express from 'express';
import fs from 'fs';
import JSZip from 'jszip';
import multer from 'multer';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { createServer as createViteServer } from 'vite';

const execFileAsync = promisify(execFile);
import { ReportGenAgent } from './src/engine/agent/reportGenAgent.ts';
import { loadConfig, resolveSafeSubpath } from './src/engine/core/config.ts';
import {
  CalibrationConstraints,
  CompilerWeights,
  IntermediateLayoutModel,
  PinnedCalibrationDoc,
  PipelineJobStatus,
  PipelineProgressEvent,
  PipelineStageId,
  PipelineStageState,
  ReportGenError,
  StructuredLogger,
} from './src/engine/core/types.ts';
import { createReportGenServices, MCP_TOOL_CATALOG } from './src/engine/mcp/mcpTools.ts';
import { ProjectInserter } from './src/engine/proposal/projectInserter.ts';
import { ProposalOrchestrator } from './src/engine/proposal/proposalOrchestrator.ts';
import { sanitizeProductCode, StagingManager } from './src/engine/proposal/stagingManager.ts';
import { RdlcValidator } from './src/engine/rdlc/rdlcValidator.ts';
import { defaultComparisonSessionStore } from './src/engine/testing/comparisonSessionStore.ts';
import { defaultVectorArtifactStore, GateStage } from './src/engine/vector/vectorArtifactStore.ts';
import {
  buildVerificationFixtureExcel,
  buildVerificationFixturePdf,
  SAMPLE_EXISTING_RDLC,
  SAMPLE_EXISTING_VB,
} from './src/samples/fixtureGenerator.ts';
import {
  buildProposalTemplatePdfA,
  buildReferenceSystemPdfB,
} from './src/samples/proposalFixtures.ts';

dotenv.config();

async function startServer() {
  const app = express();
  const PORT = 3000;
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 25 * 1024 * 1024 },
  });

  app.use(express.json({ limit: '50mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, service: 'ReportGen', engineMode: 'deterministic-zero-ai' });
  });

  app.get('/api/config', (_req, res) => {
    const config = loadConfig();
    res.json({ ...config, engineMode: 'deterministic-zero-ai' });
  });

  app.get('/api/mcp/tools', (_req, res) => {
    res.json({ tools: MCP_TOOL_CATALOG });
  });

  app.get('/api/skills', (_req, res) => {
    const config = loadConfig();
    const services = createReportGenServices(config, false);
    const names = services.skillManager.listAvailableSkills();
    const skills = names
      .map((name) => services.skillManager.loadSkill(name))
      .filter(Boolean);
    res.json({ skills });
  });

  app.get('/api/fixture/:kind', async (req, res) => {
    try {
      const { kind } = req.params;
      if (kind === 'pdf') {
        const bytes = await buildVerificationFixturePdf();
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', 'attachment; filename="verification-fixture.pdf"');
        return res.send(Buffer.from(bytes));
      }
      if (kind === 'xlsx') {
        const buf = buildVerificationFixtureExcel();
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', 'attachment; filename="verification-oracle.xlsx"');
        return res.send(buf);
      }
      if (kind === 'rdlc') {
        res.setHeader('Content-Type', 'application/xml');
        return res.send(SAMPLE_EXISTING_RDLC);
      }
      if (kind === 'vb') {
        res.setHeader('Content-Type', 'text/plain');
        return res.send(SAMPLE_EXISTING_VB);
      }
      return res.status(404).json({ error: 'Unknown fixture kind' });
    } catch (err) {
      return res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post(
    '/api/pipeline/run',
    upload.fields([
      { name: 'pdf', maxCount: 1 },
      { name: 'existingRdlc', maxCount: 1 },
      { name: 'existingVb', maxCount: 1 },
      { name: 'excel', maxCount: 1 },
      { name: 'comparisonPdf', maxCount: 1 },
    ]),
    async (req, res) => {
      try {
        const files = (req.files ?? {}) as Record<string, Express.Multer.File[]>;
        const useFixture = req.body?.useFixture === 'true';

        let pdfBytes: Uint8Array;
        let documentName: string;
        let excelBytes: Buffer | undefined;
        let existingRdlcXml: string | undefined;
        let existingRdlcFileName: string | undefined;
        let existingVbSource: string | undefined;
        let existingVbFileName: string | undefined;

        if (files.pdf?.[0]) {
          pdfBytes = new Uint8Array(files.pdf[0].buffer);
          documentName = path.basename(files.pdf[0].originalname, path.extname(files.pdf[0].originalname));
        } else if (useFixture) {
          pdfBytes = await buildVerificationFixturePdf();
          documentName = 'VerificationFixtureReport';
          excelBytes = buildVerificationFixtureExcel();
          existingRdlcXml = SAMPLE_EXISTING_RDLC;
          existingRdlcFileName = 'ExistingReport.rdlc';
          existingVbSource = SAMPLE_EXISTING_VB;
          existingVbFileName = 'ExistingReport.vb';
        } else {
          return res.status(400).json({ error: 'Please upload a PDF file or run with the verification fixture.' });
        }

        if (files.excel?.[0]) excelBytes = files.excel[0].buffer;
        if (files.existingRdlc?.[0]) {
          existingRdlcXml = files.existingRdlc[0].buffer.toString('utf-8');
          existingRdlcFileName = files.existingRdlc[0].originalname;
        }
        if (files.existingVb?.[0]) {
          existingVbSource = files.existingVb[0].buffer.toString('utf-8');
          existingVbFileName = files.existingVb[0].originalname;
        }
        const comparisonPdfBytes = files.comparisonPdf?.[0]
          ? new Uint8Array(files.comparisonPdf[0].buffer)
          : undefined;

        const schemaVersion: '2008' | '2016' =
          req.body?.schemaVersion === '2016' ? '2016' : '2008';

        const parseJsonField = <T,>(raw: unknown): T | undefined => {
          if (!raw) return undefined;
          if (typeof raw === 'string') {
            try {
              return JSON.parse(raw) as T;
            } catch {
              return undefined;
            }
          }
          return raw as T;
        };

        const weights = parseJsonField<Partial<CompilerWeights>>(req.body?.weights);
        const calibrationConstraints = parseJsonField<CalibrationConstraints>(
          req.body?.calibrationConstraints
        );
        const pinnedDocs = parseJsonField<PinnedCalibrationDoc[]>(req.body?.pinnedDocs);
        const autoCalibrate =
          req.body?.autoCalibrate === 'true' || req.body?.autoCalibrate === true;

        const config = loadConfig();
        const services = createReportGenServices(config, false);
        const agent = new ReportGenAgent(services);

        const enableSectioning =
          req.body?.enableSectioning === 'true' || req.body?.enableSectioning === true;
        const result = await agent.execute({
          documentName,
          originalFilename: files.pdf?.[0]?.originalname ?? (useFixture ? 'VerificationFixtureReport.pdf' : `${documentName}.pdf`),
          pdfBytes,
          existingRdlcXml,
          existingRdlcFileName,
          existingVbSource,
          existingVbFileName,
          excelBytes,
          comparisonPdfBytes,
          schemaVersion,
          weights,
          calibrationConstraints,
          autoCalibrate,
          pinnedDocs,
          sectioning: enableSectioning ? { enabled: true } : undefined,
        });

        return res.json(result);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const code = err instanceof ReportGenError ? err.code : 'PIPELINE_ERROR';
        return res.status(500).json({ code, error: message });
      }
    }
  );

  app.post(
    '/api/pipeline/section',
    upload.fields([{ name: 'pdf', maxCount: 1 }]),
    async (req, res) => {
      try {
        const files = (req.files ?? {}) as Record<string, Express.Multer.File[]>;
        if (!files.pdf?.[0]) {
          return res.status(400).json({ error: 'Please upload a PDF file.' });
        }
        const pdfBytes = new Uint8Array(files.pdf[0].buffer);
        const documentName = path.basename(
          files.pdf[0].originalname,
          path.extname(files.pdf[0].originalname)
        );
        const schemaVersion: '2008' | '2016' =
          req.body?.schemaVersion === '2016' ? '2016' : '2008';
        const config = loadConfig();
        const services = createReportGenServices(config, false);
        const rawLayout = await services.pdfAnalyzer.analyzeBuffer(pdfBytes, documentName, config.pdf.dpi);
        const reconstructed = services.gridReconstructor.reconstruct(
          rawLayout,
          config.pdf.coordinateTolerance
        );
        const secOut = await services.pdfSectioningEngine.execute({
          pdfBytes,
          layoutModel: reconstructed,
          documentName,
          schemaVersion,
          config,
          logger: services.logger,
          tablixBuilder: services.tablixBuilder,
          rdlcGenerator: services.rdlcGenerator,
          vbGenerator: services.vbGenerator,
          visualDiff: services.visualDiff,
        });
        return res.json(secOut.result);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const code = err instanceof ReportGenError ? err.code : 'SECTIONING_ERROR';
        return res.status(500).json({ code, error: message });
      }
    }
  );

  const ORDERED_PIPELINE_STAGES: Array<{ id: PipelineStageId; label: string }> = [
    { id: 'analyze_pdf', label: 'Ekstraksi PDF' },
    { id: 'reconstruct_grid', label: 'Grid XY-Cut' },
    { id: 'parity_calibration', label: 'Paritas 1:1' },
    { id: 'compile_artifacts', label: 'Kompilasi RDLC/VB' },
    { id: 'logic_tests', label: 'Uji Logika VB' },
    { id: 'render_pdf', label: 'Render PDF' },
    { id: 'visual_diff', label: 'Visual Diff' },
    { id: 'final_gate', label: 'Validasi Akhir' },
  ];

  interface InternalPipelineJob {
    status: PipelineJobStatus;
    autoCalibrate: boolean;
    lastEtaUpdateAt: number;
    smoothedRemainingMs: number | null;
  }

  const pipelineJobs = new Map<string, InternalPipelineJob>();

  const buildStagesSnapshot = (
    activeStage: PipelineStageId,
    jobStatus: PipelineJobStatus['status']
  ): PipelineStageState[] => {
    if (jobStatus === 'completed' || activeStage === 'completed') {
      return ORDERED_PIPELINE_STAGES.map((s) => ({ id: s.id, label: s.label, status: 'done' }));
    }
    const mappedStage: PipelineStageId =
      activeStage === 'llm_sectioning' ||
      activeStage === 'continuation_resolve' ||
      activeStage === 'section_bounds' ||
      activeStage === 'section_validation'
        ? 'reconstruct_grid'
        : activeStage === 'overlay_render'
          ? 'parity_calibration'
          : activeStage;
    const activeIdx = ORDERED_PIPELINE_STAGES.findIndex((s) => s.id === mappedStage);
    return ORDERED_PIPELINE_STAGES.map((s, idx) => {
      if (activeIdx < 0) {
        return { id: s.id, label: s.label, status: 'pending' };
      }
      if (idx < activeIdx) {
        return { id: s.id, label: s.label, status: 'done' };
      }
      if (idx === activeIdx) {
        return {
          id: s.id,
          label: s.label,
          status: jobStatus === 'failed' ? 'failed' : 'active',
        };
      }
      return { id: s.id, label: s.label, status: 'pending' };
    });
  };

  const updateJobEta = (job: InternalPipelineJob, now: number) => {
    const { status } = job;
    const elapsedMs = Math.max(0, now - status.startedAt);
    status.elapsedMs = elapsedMs;

    if (status.status === 'completed') {
      status.estimatedRemainingMs = 0;
      status.estimatedTotalMs = elapsedMs;
      return;
    }
    if (status.status === 'failed') {
      status.estimatedRemainingMs = null;
      return;
    }

    const pct = status.percent;
    const pageTotal = status.pageTotal;
    const calMult = job.autoCalibrate ? 1.45 : 1.0;

    if (pct < 4 && !pageTotal) {
      status.estimatedRemainingMs = null;
      status.estimatedTotalMs = null;
      return;
    }

    const heuristicTotalMs = pageTotal
      ? Math.max(3500, pageTotal * 4800 * calMult)
      : null;

    let rawTotalMs: number | null = null;
    if (pct >= 6) {
      const rateTotalMs = elapsedMs * (100 / pct);
      if (heuristicTotalMs && pct < 38) {
        const blend = Math.min(1, Math.max(0, (pct - 6) / 32));
        rawTotalMs = heuristicTotalMs * (1 - blend) + rateTotalMs * blend;
      } else {
        rawTotalMs = rateTotalMs;
      }
    } else if (heuristicTotalMs) {
      rawTotalMs = heuristicTotalMs;
    }

    if (rawTotalMs === null || !Number.isFinite(rawTotalMs)) {
      status.estimatedRemainingMs = null;
      status.estimatedTotalMs = null;
      return;
    }

    const rawRemainingMs = Math.max(1000, Math.round(rawTotalMs - elapsedMs));
    if (job.smoothedRemainingMs === null) {
      job.smoothedRemainingMs = rawRemainingMs;
    } else {
      const dt = Math.max(0, now - job.lastEtaUpdateAt);
      const decayedPrev = Math.max(1000, job.smoothedRemainingMs - dt);
      job.smoothedRemainingMs = Math.round(decayedPrev * 0.65 + rawRemainingMs * 0.35);
    }
    job.lastEtaUpdateAt = now;
    status.estimatedRemainingMs = job.smoothedRemainingMs;
    status.estimatedTotalMs = elapsedMs + job.smoothedRemainingMs;
  };

  const cleanupExpiredJobs = () => {
    const cutoff = Date.now() - 30 * 60 * 1000;
    for (const [id, rec] of pipelineJobs.entries()) {
      if (
        (rec.status.status === 'completed' || rec.status.status === 'failed') &&
        rec.status.updatedAt < cutoff
      ) {
        pipelineJobs.delete(id);
      }
    }
    while (pipelineJobs.size > 20) {
      const oldestKey = pipelineJobs.keys().next().value;
      if (!oldestKey) break;
      pipelineJobs.delete(oldestKey);
    }
  };

  app.post(
    '/api/pipeline/jobs',
    upload.fields([
      { name: 'pdf', maxCount: 1 },
      { name: 'existingRdlc', maxCount: 1 },
      { name: 'existingVb', maxCount: 1 },
      { name: 'excel', maxCount: 1 },
      { name: 'comparisonPdf', maxCount: 1 },
    ]),
    async (req, res) => {
      try {
        cleanupExpiredJobs();
        const files = (req.files ?? {}) as Record<string, Express.Multer.File[]>;
        const useFixture = req.body?.useFixture === 'true' || req.body?.useFixture === true;
        const autoCalibrate =
          req.body?.autoCalibrate === 'true' || req.body?.autoCalibrate === true;

        const parseJsonField = <T,>(raw: unknown): T | undefined => {
          if (!raw) return undefined;
          if (typeof raw === 'string') {
            try {
              return JSON.parse(raw) as T;
            } catch {
              return undefined;
            }
          }
          return raw as T;
        };

        const preAnalyzedLayout = parseJsonField<IntermediateLayoutModel>(req.body?.layoutModel);
        let pdfBytes: Uint8Array = new Uint8Array(0);
        let documentName = String(
          req.body?.documentName || preAnalyzedLayout?.document?.name || 'ReportTemplate'
        );
        let excelBytes: Buffer | undefined;
        let existingRdlcXml: string | undefined;
        let existingRdlcFileName: string | undefined;
        let existingVbSource: string | undefined;
        let existingVbFileName: string | undefined;

        if (files.pdf?.[0]) {
          pdfBytes = new Uint8Array(files.pdf[0].buffer);
          documentName = path.basename(
            files.pdf[0].originalname,
            path.extname(files.pdf[0].originalname)
          );
        } else if (
          typeof req.body?.originalPdfBase64 === 'string' &&
          req.body.originalPdfBase64.length > 0
        ) {
          const cleanB64 = req.body.originalPdfBase64.replace(/^data:[^;]+;base64,/, '');
          pdfBytes = new Uint8Array(Buffer.from(cleanB64, 'base64'));
        } else if (useFixture) {
          pdfBytes = await buildVerificationFixturePdf();
          documentName = 'VerificationFixtureReport';
          excelBytes = buildVerificationFixtureExcel();
          existingRdlcXml = SAMPLE_EXISTING_RDLC;
          existingRdlcFileName = 'ExistingReport.rdlc';
          existingVbSource = SAMPLE_EXISTING_VB;
          existingVbFileName = 'ExistingReport.vb';
        } else if (!preAnalyzedLayout) {
          return res.status(400).json({
            error: 'Please upload a PDF file or run with the verification fixture.',
          });
        }

        if (files.excel?.[0]) excelBytes = files.excel[0].buffer;
        if (files.existingRdlc?.[0]) {
          existingRdlcXml = files.existingRdlc[0].buffer.toString('utf-8');
          existingRdlcFileName = files.existingRdlc[0].originalname;
        }
        if (files.existingVb?.[0]) {
          existingVbSource = files.existingVb[0].buffer.toString('utf-8');
          existingVbFileName = files.existingVb[0].originalname;
        }
        const comparisonPdfBytes = files.comparisonPdf?.[0]
          ? new Uint8Array(files.comparisonPdf[0].buffer)
          : undefined;

        const schemaVersion: '2008' | '2016' =
          req.body?.schemaVersion === '2016' ? '2016' : '2008';
        const weights = parseJsonField<Partial<CompilerWeights>>(req.body?.weights);
        const calibrationConstraints = parseJsonField<CalibrationConstraints>(
          req.body?.calibrationConstraints
        );
        const pinnedDocs = parseJsonField<PinnedCalibrationDoc[]>(req.body?.pinnedDocs);

        const jobId = `job_${crypto.randomBytes(6).toString('hex')}`;
        const now = Date.now();
        const initialStatus: PipelineJobStatus = {
          jobId,
          documentName,
          status: 'running',
          percent: 1,
          stage: 'analyze_pdf',
          stageLabel: 'Memulai Pipeline Konversi',
          detail: `Menyiapkan dokumen "${documentName}"...`,
          pageTotal: preAnalyzedLayout?.document?.pageCount,
          startedAt: now,
          updatedAt: now,
          elapsedMs: 0,
          estimatedRemainingMs: null,
          estimatedTotalMs: null,
          stages: buildStagesSnapshot('analyze_pdf', 'running'),
        };

        const jobRecord: InternalPipelineJob = {
          status: initialStatus,
          autoCalibrate,
          lastEtaUpdateAt: now,
          smoothedRemainingMs: null,
        };
        updateJobEta(jobRecord, now);
        pipelineJobs.set(jobId, jobRecord);

        const config = loadConfig();
        const services = createReportGenServices(config, false);
        const agent = new ReportGenAgent(services);

        const enableSectioning =
          req.body?.enableSectioning === 'true' || req.body?.enableSectioning === true;

        void (async () => {
          try {
            const result = await agent.execute({
              documentName,
              originalFilename:
                files.pdf?.[0]?.originalname ??
                (useFixture ? 'VerificationFixtureReport.pdf' : `${documentName}.pdf`),
              pdfBytes,
              existingRdlcXml,
              existingRdlcFileName,
              existingVbSource,
              existingVbFileName,
              excelBytes,
              comparisonPdfBytes,
              schemaVersion,
              weights,
              calibrationConstraints,
              autoCalibrate,
              pinnedDocs,
              preAnalyzedLayout,
              sectioning: enableSectioning ? { enabled: true } : undefined,
              onProgress: (evt: PipelineProgressEvent) => {
                const ts = Date.now();
                jobRecord.status.percent = Math.max(
                  jobRecord.status.percent,
                  Math.min(99, evt.percent)
                );
                jobRecord.status.stage = evt.stage;
                jobRecord.status.stageLabel = evt.stageLabel;
                jobRecord.status.detail = evt.detail;
                if (evt.pageCurrent !== undefined) jobRecord.status.pageCurrent = evt.pageCurrent;
                if (evt.pageTotal !== undefined) jobRecord.status.pageTotal = evt.pageTotal;
                jobRecord.status.updatedAt = ts;
                jobRecord.status.stages = buildStagesSnapshot(evt.stage, 'running');
                updateJobEta(jobRecord, ts);
              },
            });

            const doneAt = Date.now();
            jobRecord.status.status = 'completed';
            jobRecord.status.percent = 100;
            jobRecord.status.stage = 'completed';
            jobRecord.status.stageLabel = 'Konversi Selesai';
            jobRecord.status.detail = result.finalized
              ? `Selesai — ${result.layoutModel.document.pageCount} halaman lulus seluruh gerbang validasi.`
              : `Selesai (${result.conversionMetrics.renderedPageCount ?? result.layoutModel.document.pageCount}/${result.layoutModel.document.pageCount} halaman).`;
            jobRecord.status.updatedAt = doneAt;
            jobRecord.status.stages = buildStagesSnapshot('completed', 'completed');
            jobRecord.status.result = result;
            updateJobEta(jobRecord, doneAt);
          } catch (err) {
            const failAt = Date.now();
            const message = err instanceof Error ? err.message : String(err);
            jobRecord.status.status = 'failed';
            jobRecord.status.stageLabel = 'Gagal Memproses Pipeline';
            jobRecord.status.detail = message;
            jobRecord.status.error = message;
            jobRecord.status.updatedAt = failAt;
            jobRecord.status.stages = buildStagesSnapshot(jobRecord.status.stage, 'failed');
            updateJobEta(jobRecord, failAt);
          }
        })();

        return res.status(202).json(jobRecord.status);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const code = err instanceof ReportGenError ? err.code : 'PIPELINE_JOB_ERROR';
        return res.status(500).json({ code, error: message });
      }
    }
  );

  app.get('/api/pipeline/jobs/:jobId', (req, res) => {
    const rec = pipelineJobs.get(req.params.jobId);
    if (!rec) {
      return res.status(404).json({ error: 'Conversion job not found or expired.' });
    }
    const now = Date.now();
    if (rec.status.status === 'running') {
      rec.status.elapsedMs = Math.max(0, now - rec.status.startedAt);
      if (rec.smoothedRemainingMs !== null) {
        const dt = Math.max(0, now - rec.lastEtaUpdateAt);
        rec.status.estimatedRemainingMs = Math.max(1000, rec.smoothedRemainingMs - dt);
        rec.status.estimatedTotalMs = rec.status.elapsedMs + rec.status.estimatedRemainingMs;
      }
    }
    return res.json(rec.status);
  });

  app.post(
    '/api/pipeline/calibrate',
    upload.fields([
      { name: 'pdf', maxCount: 1 },
      { name: 'existingRdlc', maxCount: 1 },
      { name: 'existingVb', maxCount: 1 },
      { name: 'excel', maxCount: 1 },
    ]),
    async (req, res) => {
      try {
        const files = (req.files ?? {}) as Record<string, Express.Multer.File[]>;
        const useFixture = req.body?.useFixture === 'true' || req.body?.useFixture === true;

        const parseJsonField = <T,>(raw: unknown): T | undefined => {
          if (!raw) return undefined;
          if (typeof raw === 'string') {
            try {
              return JSON.parse(raw) as T;
            } catch {
              return undefined;
            }
          }
          return raw as T;
        };

        const preAnalyzedLayout = parseJsonField<IntermediateLayoutModel>(req.body?.layoutModel);
        let pdfBytes: Uint8Array = new Uint8Array(0);
        let documentName = String(req.body?.documentName || preAnalyzedLayout?.document?.name || 'CalibratedReport');
        let excelBytes: Buffer | undefined;
        let existingRdlcXml: string | undefined;
        let existingRdlcFileName: string | undefined;
        let existingVbSource: string | undefined;
        let existingVbFileName: string | undefined;

        if (files.pdf?.[0]) {
          pdfBytes = new Uint8Array(files.pdf[0].buffer);
          documentName = path.basename(files.pdf[0].originalname, path.extname(files.pdf[0].originalname));
        } else if (typeof req.body?.originalPdfBase64 === 'string' && req.body.originalPdfBase64.length > 0) {
          const cleanB64 = req.body.originalPdfBase64.replace(/^data:[^;]+;base64,/, '');
          pdfBytes = new Uint8Array(Buffer.from(cleanB64, 'base64'));
        } else if (useFixture) {
          pdfBytes = await buildVerificationFixturePdf();
          documentName = 'VerificationFixtureReport';
          excelBytes = buildVerificationFixtureExcel();
          existingRdlcXml = SAMPLE_EXISTING_RDLC;
          existingRdlcFileName = 'ExistingReport.rdlc';
          existingVbSource = SAMPLE_EXISTING_VB;
          existingVbFileName = 'ExistingReport.vb';
        } else if (!preAnalyzedLayout) {
          return res.status(400).json({ error: 'Provide a PDF file, originalPdfBase64, layoutModel, or useFixture.' });
        }

        if (files.excel?.[0]) excelBytes = files.excel[0].buffer;
        if (files.existingRdlc?.[0]) {
          existingRdlcXml = files.existingRdlc[0].buffer.toString('utf-8');
          existingRdlcFileName = files.existingRdlc[0].originalname;
        }
        if (files.existingVb?.[0]) {
          existingVbSource = files.existingVb[0].buffer.toString('utf-8');
          existingVbFileName = files.existingVb[0].originalname;
        }

        const schemaVersion: '2008' | '2016' =
          req.body?.schemaVersion === '2016' ? '2016' : '2008';
        const weights = parseJsonField<Partial<CompilerWeights>>(req.body?.weights);
        const calibrationConstraints = parseJsonField<CalibrationConstraints>(
          req.body?.calibrationConstraints
        );
        const pinnedDocs = parseJsonField<PinnedCalibrationDoc[]>(req.body?.pinnedDocs);

        const config = loadConfig();
        const services = createReportGenServices(config, false);
        const agent = new ReportGenAgent(services);

        const result = await agent.execute({
          documentName,
          originalFilename:
            files.pdf?.[0]?.originalname ??
            (useFixture ? 'VerificationFixtureReport.pdf' : `${documentName}.pdf`),
          pdfBytes,
          existingRdlcXml,
          existingRdlcFileName,
          existingVbSource,
          existingVbFileName,
          excelBytes,
          schemaVersion,
          weights,
          calibrationConstraints,
          autoCalibrate: true,
          pinnedDocs,
          preAnalyzedLayout,
        });

        return res.json(result);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const code = err instanceof ReportGenError ? err.code : 'CALIBRATION_ERROR';
        return res.status(500).json({ code, error: message });
      }
    }
  );

  app.post('/api/pipeline/validate', (req, res) => {
    try {
      const { rdlcXml, requireRdlc2008 } = req.body as {
        rdlcXml?: string;
        requireRdlc2008?: boolean;
      };
      if (!rdlcXml) return res.status(400).json({ error: 'rdlcXml is required' });
      const config = loadConfig();
      const services = createReportGenServices(config, false);
      const validator = new RdlcValidator(services.logger);
      return res.json(
        validator.validate(
          rdlcXml,
          requireRdlc2008 !== undefined ? { requireRdlc2008 } : undefined
        )
      );
    } catch (err) {
      return res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/pipeline/preview-html', (req, res) => {
    try {
      const { rdlcXml, title, sampleFields } = (req.body ?? {}) as {
        rdlcXml?: string;
        title?: string;
        sampleFields?: Record<string, unknown>;
      };
      if (!rdlcXml || typeof rdlcXml !== 'string') {
        return res.status(400).json({ error: 'rdlcXml string is required' });
      }
      const config = loadConfig();
      const services = createReportGenServices(config, false);
      const preview = services.rdlcPreviewRenderer.renderHtml(rdlcXml, { title, sampleFields });
      return res.json(preview);
    } catch (err) {
      return res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/pipeline/preview-pdf', async (req, res) => {
    try {
      const { rdlcXml, title, filename, sampleFields, parameterOverrides } = (req.body ?? {}) as {
        rdlcXml?: string;
        title?: string;
        filename?: string;
        sampleFields?: Record<string, unknown>;
        parameterOverrides?: Record<string, string>;
      };
      if (!rdlcXml || typeof rdlcXml !== 'string') {
        return res.status(400).json({ error: 'rdlcXml string is required' });
      }
      const config = loadConfig();
      const services = createReportGenServices(config, false);
      const pdfBytes = await services.rdlcPreviewRenderer.renderPdf(rdlcXml, {
        title,
        sampleFields,
        parameterOverrides,
      });
      const safeBase = String(filename || title || 'rdlc-preview')
        .replace(/\.pdf$/i, '')
        .replace(/[^A-Za-z0-9._-]+/g, '_');
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${safeBase}.pdf"`);
      return res.send(Buffer.from(pdfBytes));
    } catch (err) {
      return res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/pipeline/preview-render', async (req, res) => {
    try {
      const { rdlcXml, title, sampleFields, parameterOverrides, originalPdfBase64, dpi } = (req.body ?? {}) as {
        rdlcXml?: string;
        title?: string;
        sampleFields?: Record<string, unknown>;
        parameterOverrides?: Record<string, string>;
        originalPdfBase64?: string;
        dpi?: number;
      };
      if (!rdlcXml || typeof rdlcXml !== 'string') {
        return res.status(400).json({ error: 'rdlcXml string is required' });
      }
      const config = loadConfig();
      const services = createReportGenServices(config, false);
      const targetDpi = typeof dpi === 'number' && dpi >= 72 && dpi <= 300 ? dpi : config.pdf.dpi;

      const htmlPreview = services.rdlcPreviewRenderer.renderHtml(rdlcXml, {
        title,
        sampleFields,
        parameterOverrides,
      });
      const renderedPdfBytes = await services.rdlcPreviewRenderer.renderPdf(rdlcXml, {
        title,
        sampleFields,
        parameterOverrides,
      });
      const renderedBuffers = await services.visualDiff.rasterizePdf(renderedPdfBytes, targetDpi);
      const renderedPagesBase64 = renderedBuffers.map((b) => b.toString('base64'));
      const parameters = services.rdlcPreviewRenderer.extractParameters(rdlcXml);

      let parityReport;
      let originalPagesBase64: string[] | undefined;
      if (originalPdfBase64 && typeof originalPdfBase64 === 'string') {
        const cleanB64 = originalPdfBase64.replace(/^data:[^;]+;base64,/, '');
        const origBytes = new Uint8Array(Buffer.from(cleanB64, 'base64'));
        parityReport = await services.visualDiff.comparePdfs(
          origBytes,
          renderedPdfBytes,
          config.validation.visualSimilarityTarget,
          undefined,
          targetDpi,
          undefined,
          {
            originalFilename: `${String(title || 'report').replace(/[^A-Za-z0-9._-]+/g, '_')}-original.pdf`,
            generatedFilename: `${String(title || 'report').replace(/[^A-Za-z0-9._-]+/g, '_')}-rdlc-rendered.pdf`,
          }
        );
        originalPagesBase64 = parityReport.pages
          .map((p) => p.originalImageBase64)
          .filter((s): s is string => Boolean(s));
      }

      return res.json({
        html: htmlPreview.html,
        pageCount: htmlPreview.pageCount,
        pageWidth: htmlPreview.pageWidth,
        pageHeight: htmlPreview.pageHeight,
        stats: htmlPreview.stats,
        collisions: htmlPreview.collisions,
        clippedRows: htmlPreview.clippedRows,
        pageSpillovers: htmlPreview.pageSpillovers,
        parameters,
        renderedPagesBase64,
        originalPagesBase64,
        parityReport,
      });
    } catch (err) {
      return res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/pipeline/sections-zip', async (req, res) => {
    try {
      const { documentName, sharedChrome, generatedSections, validation } = (req.body ?? {}) as {
        documentName?: string;
        sharedChrome?: { rdlcFileName?: string; rdlcRelativePath?: string; rdlcXml?: string };
        generatedSections?: Array<{ fileName?: string; relativePath?: string; rdlcXml?: string }>;
        validation?: unknown;
      };
      if (!Array.isArray(generatedSections) || generatedSections.length === 0) {
        return res.status(400).json({ error: 'generatedSections array is required to build sections ZIP.' });
      }
      const zip = new JSZip();
      if (sharedChrome?.rdlcXml) {
        const sharedPath =
          sharedChrome.rdlcRelativePath && /^(shared|sections)\//.test(sharedChrome.rdlcRelativePath)
            ? sharedChrome.rdlcRelativePath
            : `shared/${path.basename(sharedChrome.rdlcFileName || 'SharedHeaderFooter.rdlc')}`;
        zip.file(sharedPath, sharedChrome.rdlcXml);
      }
      for (const sec of generatedSections) {
        if (!sec?.rdlcXml) continue;
        const safeName = path.basename(sec.fileName || 'Section.rdlc').replace(/[^A-Za-z0-9._-]+/g, '_');
        const secPath =
          sec.relativePath && /^(shared|sections)\/[^/\\]+\.rdlc$/i.test(sec.relativePath)
            ? sec.relativePath
            : `sections/${safeName}`;
        zip.file(secPath, sec.rdlcXml);
      }
      if (validation) {
        zip.file('analysis/section-validation.json', JSON.stringify(validation, null, 2));
      }
      const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
      const safeDoc = String(documentName || 'Report')
        .replace(/[^A-Za-z0-9._-]+/g, '_')
        .replace(/^_+|_+$/g, '') || 'Report';
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="${safeDoc}-sectioned-rdlc.zip"`);
      return res.send(buf);
    } catch (err) {
      return res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/outputs', (_req, res) => {
    try {
      const outputRoot = path.resolve(process.cwd(), 'output');
      if (!fs.existsSync(outputRoot)) {
        return res.json({ outputs: [] });
      }
      const entries = fs.readdirSync(outputRoot, { withFileTypes: true });
      const outputs = entries
        .filter((e) => e.isDirectory())
        .map((e) => {
          const dirPath = path.join(outputRoot, e.name);
          const files = fs.readdirSync(dirPath);
          const rootRdlcFile = files.find((f) => f.endsWith('.rdlc'));
          const hasPreviewHtml = files.includes('preview.html');

          const sectionsDir = path.join(dirPath, 'sections');
          const sharedDir = path.join(dirPath, 'shared');
          const sectionFiles = fs.existsSync(sectionsDir)
            ? fs.readdirSync(sectionsDir).filter((f) => f.endsWith('.rdlc')).sort()
            : [];
          const sharedFiles = fs.existsSync(sharedDir)
            ? fs.readdirSync(sharedDir).filter((f) => f.endsWith('.rdlc')).sort()
            : [];

          if (!rootRdlcFile && sectionFiles.length === 0 && sharedFiles.length === 0) return null;

          const primaryRel = rootRdlcFile
            ? rootRdlcFile
            : sectionFiles[0]
              ? path.join('sections', sectionFiles[0])
              : path.join('shared', sharedFiles[0]);
          const primaryPath = path.join(dirPath, primaryRel);
          return {
            folder: e.name,
            rdlcFile: rootRdlcFile ?? sectionFiles[0] ?? sharedFiles[0],
            rdlcBytes: fs.statSync(primaryPath).size,
            hasPreviewHtml,
            hasRootRdlc: Boolean(rootRdlcFile),
            hasSectionedRdlc: sectionFiles.length > 0 || sharedFiles.length > 0,
            sectionCount: sectionFiles.length,
            sharedCount: sharedFiles.length,
          };
        })
        .filter(Boolean);
      return res.json({ outputs });
    } catch (err) {
      return res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/outputs/:folder/sections', (req, res) => {
    try {
      const folder = String(req.params.folder || '').trim();
      if (!folder || !/^[A-Za-z0-9._-]+$/.test(folder)) {
        return res.status(400).json({ error: 'Invalid output folder name.' });
      }
      const outputRoot = path.resolve(process.cwd(), 'output');
      const targetDir = resolveSafeSubpath(outputRoot, folder);
      if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
        return res.status(404).json({ error: 'Output folder not found.' });
      }
      const list: Array<{ name: string; relativePath: string; bytes: number; kind: 'shared' | 'section' }> = [];
      for (const sub of ['shared', 'sections'] as const) {
        const subDir = path.join(targetDir, sub);
        if (!fs.existsSync(subDir) || !fs.statSync(subDir).isDirectory()) continue;
        const files = fs.readdirSync(subDir).filter((f) => f.endsWith('.rdlc')).sort();
        for (const f of files) {
          const full = path.join(subDir, f);
          list.push({
            name: f,
            relativePath: `${sub}/${f}`,
            bytes: fs.statSync(full).size,
            kind: sub === 'shared' ? 'shared' : 'section',
          });
        }
      }
      return res.json({ folder, files: list });
    } catch (err) {
      return res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/outputs/:folder/section-file', (req, res) => {
    try {
      const folder = String(req.params.folder || '').trim();
      const relFile = String(req.query.file || '').trim();
      if (!folder || !/^[A-Za-z0-9._-]+$/.test(folder)) {
        return res.status(400).json({ error: 'Invalid output folder name.' });
      }
      if (!/^(shared|sections)\/[A-Za-z0-9._-]+\.rdlc$/.test(relFile)) {
        return res.status(400).json({ error: 'Invalid section .rdlc file path.' });
      }
      const outputRoot = path.resolve(process.cwd(), 'output');
      const targetDir = resolveSafeSubpath(outputRoot, folder);
      const filePath = resolveSafeSubpath(targetDir, relFile);
      if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
        return res.status(404).json({ error: 'Section RDLC file not found.' });
      }
      const fileName = path.basename(filePath);
      res.setHeader('Content-Type', 'application/xml; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
      return res.send(fs.readFileSync(filePath, 'utf-8'));
    } catch (err) {
      return res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/outputs/:folder/sections.zip', async (req, res) => {
    try {
      const folder = String(req.params.folder || '').trim();
      if (!folder || !/^[A-Za-z0-9._-]+$/.test(folder)) {
        return res.status(400).json({ error: 'Invalid output folder name.' });
      }
      const outputRoot = path.resolve(process.cwd(), 'output');
      const targetDir = resolveSafeSubpath(outputRoot, folder);
      if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
        return res.status(404).json({ error: 'Output folder not found.' });
      }
      const zip = new JSZip();
      let count = 0;
      for (const sub of ['shared', 'sections'] as const) {
        const subDir = path.join(targetDir, sub);
        if (!fs.existsSync(subDir) || !fs.statSync(subDir).isDirectory()) continue;
        for (const f of fs.readdirSync(subDir).filter((x) => x.endsWith('.rdlc')).sort()) {
          zip.file(`${sub}/${f}`, fs.readFileSync(path.join(subDir, f)));
          count++;
        }
      }
      if (count === 0) {
        return res.status(404).json({ error: 'No sectioned .rdlc files found in output folder.' });
      }
      const analysisDir = path.join(targetDir, 'analysis');
      if (fs.existsSync(analysisDir) && fs.statSync(analysisDir).isDirectory()) {
        for (const f of fs.readdirSync(analysisDir).filter((x) => x.endsWith('.json')).sort()) {
          zip.file(`analysis/${f}`, fs.readFileSync(path.join(analysisDir, f)));
        }
      }
      const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="${folder}-sectioned-rdlc.zip"`);
      return res.send(buf);
    } catch (err) {
      return res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/outputs/:folder/preview', (req, res) => {
    try {
      const folder = String(req.params.folder || '').trim();
      const requestedFile = typeof req.query.file === 'string' ? req.query.file.trim() : '';
      if (!folder || !/^[A-Za-z0-9._-]+$/.test(folder)) {
        return res.status(400).json({ error: 'Invalid output folder name.' });
      }
      const outputRoot = path.resolve(process.cwd(), 'output');
      const targetDir = resolveSafeSubpath(outputRoot, folder);
      if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
        return res.status(404).json({ error: 'Output folder not found.' });
      }
      const files = fs.readdirSync(targetDir);
      let rdlcRel = requestedFile;
      if (!rdlcRel) {
        const rootRdlc = files.find((f) => f.endsWith('.rdlc'));
        if (rootRdlc) {
          rdlcRel = rootRdlc;
        } else {
          const secDir = path.join(targetDir, 'sections');
          const firstSec = fs.existsSync(secDir)
            ? fs.readdirSync(secDir).filter((f) => f.endsWith('.rdlc')).sort()[0]
            : undefined;
          if (firstSec) rdlcRel = `sections/${firstSec}`;
        }
      }
      if (!rdlcRel) {
        return res.status(404).json({ error: 'No .rdlc file found in output folder.' });
      }
      const rdlcPath = resolveSafeSubpath(targetDir, rdlcRel);
      if (!fs.existsSync(rdlcPath) || !rdlcPath.endsWith('.rdlc')) {
        return res.status(404).json({ error: 'Requested .rdlc file not found.' });
      }
      const rdlcFile = path.basename(rdlcPath);
      const rdlcXml = fs.readFileSync(rdlcPath, 'utf-8');
      const dummyPath = ['dummy-data.json', 'dummy.json']
        .map((f) => path.join(targetDir, f))
        .find((p) => fs.existsSync(p));
      const sampleFields = dummyPath ? (JSON.parse(fs.readFileSync(dummyPath, 'utf-8')) as Record<string, unknown>) : undefined;
      const config = loadConfig();
      const services = createReportGenServices(config, false);
      const validation = new RdlcValidator(services.logger).validate(rdlcXml);
      const preview = services.rdlcPreviewRenderer.renderHtml(rdlcXml, {
        title: `${folder} (${rdlcFile})`,
        sampleFields,
      });
      return res.json({
        folder,
        rdlcFile,
        rdlcBytes: Buffer.byteLength(rdlcXml, 'utf-8'),
        validation,
        preview,
      });
    } catch (err) {
      return res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/outputs/:folder/pdf', async (req, res) => {
    try {
      const folder = String(req.params.folder || '').trim();
      const requestedFile = typeof req.query.file === 'string' ? req.query.file.trim() : '';
      if (!folder || !/^[A-Za-z0-9._-]+$/.test(folder)) {
        return res.status(400).json({ error: 'Invalid output folder name.' });
      }
      const outputRoot = path.resolve(process.cwd(), 'output');
      const targetDir = resolveSafeSubpath(outputRoot, folder);
      if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
        return res.status(404).json({ error: 'Output folder not found.' });
      }
      const files = fs.readdirSync(targetDir);
      let rdlcRel = requestedFile;
      if (!rdlcRel) {
        const rootRdlc = files.find((f) => f.endsWith('.rdlc'));
        if (rootRdlc) {
          rdlcRel = rootRdlc;
        } else {
          const secDir = path.join(targetDir, 'sections');
          const firstSec = fs.existsSync(secDir)
            ? fs.readdirSync(secDir).filter((f) => f.endsWith('.rdlc')).sort()[0]
            : undefined;
          if (firstSec) rdlcRel = `sections/${firstSec}`;
        }
      }
      if (!rdlcRel) {
        return res.status(404).json({ error: 'No .rdlc file found in output folder.' });
      }
      const rdlcPath = resolveSafeSubpath(targetDir, rdlcRel);
      if (!fs.existsSync(rdlcPath) || !rdlcPath.endsWith('.rdlc')) {
        return res.status(404).json({ error: 'Requested .rdlc file not found.' });
      }
      const rdlcFile = path.basename(rdlcPath);
      const rdlcXml = fs.readFileSync(rdlcPath, 'utf-8');
      const dummyPath = ['dummy-data.json', 'dummy.json']
        .map((f) => path.join(targetDir, f))
        .find((p) => fs.existsSync(p));
      const sampleFields = dummyPath ? (JSON.parse(fs.readFileSync(dummyPath, 'utf-8')) as Record<string, unknown>) : undefined;
      const config = loadConfig();
      const services = createReportGenServices(config, false);
      const pdfBytes = await services.rdlcPreviewRenderer.renderPdf(rdlcXml, {
        title: `${folder} (${rdlcFile})`,
        sampleFields,
      });
      const safeBase = path.basename(rdlcFile, '.rdlc').replace(/[^A-Za-z0-9._-]+/g, '_');
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${safeBase}.pdf"`);
      return res.send(Buffer.from(pdfBytes));
    } catch (err) {
      return res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post(
    '/api/pipeline/compare',
    upload.fields([
      { name: 'originalPdf', maxCount: 1 },
      { name: 'generatedPdf', maxCount: 1 },
    ]),
    async (req, res) => {
      try {
        const files = (req.files ?? {}) as Record<string, Express.Multer.File[]>;
        if (!files.originalPdf?.[0] || !files.generatedPdf?.[0]) {
          return res.status(400).json({ error: 'Both originalPdf and generatedPdf are required.' });
        }
        const config = loadConfig();
        const services = createReportGenServices(config, false);
        const report = await services.visualDiff.comparePdfs(
          new Uint8Array(files.originalPdf[0].buffer),
          new Uint8Array(files.generatedPdf[0].buffer),
          config.validation.visualSimilarityTarget,
          undefined,
          config.pdf.dpi,
          undefined,
          {
            originalFilename: files.originalPdf[0].originalname,
            generatedFilename: files.generatedPdf[0].originalname,
          }
        );
        return res.json(report);
      } catch (err) {
        return res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  // Comparison Session Artifact Downloads, Crops, & Deep Diagnostics
  app.get('/api/comparison/:sessionId/diagnostics', (req, res) => {
    const bundle = defaultComparisonSessionStore.getDiagnosticsJsonPayload(
      req.params.sessionId,
      'bundle'
    );
    if (!bundle) {
      return res.status(404).json({ error: 'Comparison session not found or expired.' });
    }
    return res.json(bundle);
  });

  app.get('/api/comparison/:sessionId/download/original-pdf', (req, res) => {
    const session = defaultComparisonSessionStore.getSession(req.params.sessionId);
    const pdfPath = defaultComparisonSessionStore.getOriginalPdfPath(req.params.sessionId);
    if (!session || !pdfPath) {
      return res.status(404).json({ error: 'Original PDF for this comparison session is unavailable.' });
    }
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${session.sourceFilenames.originalPdf}"`
    );
    return res.sendFile(pdfPath);
  });

  app.get('/api/comparison/:sessionId/download/generated-pdf', (req, res) => {
    const session = defaultComparisonSessionStore.getSession(req.params.sessionId);
    const pdfPath = defaultComparisonSessionStore.getGeneratedPdfPath(req.params.sessionId);
    if (!session || !pdfPath) {
      return res.status(404).json({ error: 'Generated PDF for this comparison session is unavailable.' });
    }
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${session.sourceFilenames.generatedPdf}"`
    );
    return res.sendFile(pdfPath);
  });

  app.get('/api/comparison/:sessionId/image/:kind/:page', (req, res) => {
    const kind = String(req.params.kind);
    if (!['orig', 'gen', 'diff', 'overlay', 'regions'].includes(kind)) {
      return res.status(400).json({ error: 'Invalid image artifact kind.' });
    }
    const pageNum = Number(req.params.page);
    if (!Number.isFinite(pageNum) || pageNum < 1) {
      return res.status(400).json({ error: 'Invalid page number.' });
    }
    const imgPath = defaultComparisonSessionStore.getPageArtifactPath(
      req.params.sessionId,
      kind as 'orig' | 'gen' | 'diff' | 'overlay' | 'regions',
      pageNum
    );
    if (!imgPath) {
      return res.status(404).json({ error: 'Requested page image is unavailable.' });
    }
    res.setHeader('Content-Type', 'image/png');
    if (req.query.download === '1' || req.query.download === 'true') {
      const pTag = String(Math.trunc(pageNum)).padStart(3, '0');
      const dlName =
        kind === 'orig'
          ? `page-${pTag}-original.png`
          : kind === 'gen'
            ? `page-${pTag}-generated.png`
            : `page-${pTag}-${kind}.png`;
      res.setHeader('Content-Disposition', `attachment; filename="${dlName}"`);
    }
    return res.sendFile(imgPath);
  });

  app.get('/api/comparison/:sessionId/download/diff-zip', async (req, res) => {
    try {
      const buf = await defaultComparisonSessionStore.buildDiffZip(req.params.sessionId);
      if (!buf) {
        return res.status(404).json({ error: 'No pixel diff images available for this session.' });
      }
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', 'attachment; filename="pixel-diff-pages.zip"');
      return res.send(buf);
    } catch (err) {
      return res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/comparison/:sessionId/download/overlay-zip', async (req, res) => {
    try {
      const buf = await defaultComparisonSessionStore.buildOverlayZip(req.params.sessionId);
      if (!buf) {
        return res.status(404).json({ error: 'No overlay images available for this session.' });
      }
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', 'attachment; filename="overlay-pages.zip"');
      return res.send(buf);
    } catch (err) {
      return res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/comparison/:sessionId/download/package.zip', async (req, res) => {
    try {
      const buf = await defaultComparisonSessionStore.buildDiagnosticPackageZip(
        req.params.sessionId
      );
      if (!buf) {
        return res.status(404).json({ error: 'Comparison session not found or expired.' });
      }
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="pdf-diagnostic-package-${req.params.sessionId}.zip"`
      );
      return res.send(buf);
    } catch (err) {
      return res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/comparison/:sessionId/crop/:page/:regionId', (req, res) => {
    const pageNum = Number(req.params.page);
    const paddingRaw = req.query.padding !== undefined ? Number(req.query.padding) : 18;
    const padding = Number.isFinite(paddingRaw) ? Math.min(80, Math.max(0, Math.trunc(paddingRaw))) : 18;
    const crops = defaultComparisonSessionStore.getRegionCrops(
      req.params.sessionId,
      pageNum,
      req.params.regionId,
      padding
    );
    if (!crops) {
      return res.status(404).json({ error: 'Mismatch region or comparison session not found.' });
    }
    return res.json(crops);
  });

  app.get('/api/comparison/:sessionId/export/json/:kind', (req, res) => {
    const allowed = new Set([
      'comparison-summary',
      'page-metrics',
      'mismatch-details',
      'text-differences',
      'geometry-differences',
    ]);
    const kind = String(req.params.kind);
    if (!allowed.has(kind)) {
      return res.status(400).json({ error: 'Invalid JSON diagnostic export kind.' });
    }
    const payload = defaultComparisonSessionStore.getDiagnosticsJsonPayload(
      req.params.sessionId,
      kind as
        | 'comparison-summary'
        | 'page-metrics'
        | 'mismatch-details'
        | 'text-differences'
        | 'geometry-differences'
    );
    if (!payload) {
      return res.status(404).json({ error: 'Comparison session not found or expired.' });
    }
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${kind}.json"`);
    return res.send(JSON.stringify(payload, null, 2));
  });

  app.get('/api/comparison/:sessionId/export/csv/:kind', (req, res) => {
    const allowed = new Set(['mismatch-regions', 'page-metrics', 'text-differences']);
    const kind = String(req.params.kind);
    if (!allowed.has(kind)) {
      return res.status(400).json({ error: 'Invalid CSV diagnostic export kind.' });
    }
    const csv = defaultComparisonSessionStore.getDiagnosticsCsv(
      req.params.sessionId,
      kind as 'mismatch-regions' | 'page-metrics' | 'text-differences'
    );
    if (!csv) {
      return res.status(404).json({ error: 'Comparison session not found or expired.' });
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${kind}.csv"`);
    return res.send(csv);
  });

  app.post('/api/pipeline/integrate', (req, res) => {
    try {
      const { relativeOutputDir, reportName, force, rdlcXml, vbCode, dummyJson, reportDefinitionJson } =
        req.body as {
          relativeOutputDir: string;
          reportName: string;
          force: boolean;
          rdlcXml: string;
          vbCode: string;
          dummyJson: string;
          reportDefinitionJson: string;
        };

      const config = loadConfig();
      const services = createReportGenServices(config, false);
      const safeOutBase = path.resolve(process.cwd(), 'output');
      fs.mkdirSync(safeOutBase, { recursive: true });

      const writeRes = services.projectIntegrator.writeArtifacts(
        {
          projectRoot: safeOutBase,
          relativeOutputDir: relativeOutputDir || reportName,
          reportName,
          force: Boolean(force),
          files: {
            rdlcXml,
            vbCode,
            dummyJson,
            reportDefinitionJson,
          },
        },
        config
      );
      return res.json(writeRes);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const code = err instanceof ReportGenError ? err.code : 'INTEGRATION_ERROR';
      return res.status(400).json({ code, error: message });
    }
  });

  // Proposal Report Adaptation Engine API routes
  app.get('/api/proposal/fixture/:kind', async (req, res) => {
    try {
      const { kind } = req.params;
      if (kind === 'pdfA') {
        const bytes = await buildProposalTemplatePdfA();
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', 'attachment; filename="EGA-Template-PDFA.pdf"');
        return res.send(Buffer.from(bytes));
      }
      if (kind === 'pdfB') {
        const bytes = await buildReferenceSystemPdfB();
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', 'attachment; filename="Reference-System-PDFB.pdf"');
        return res.send(Buffer.from(bytes));
      }
      return res.status(404).json({ error: 'Unknown proposal fixture kind' });
    } catch (err) {
      return res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/proposal/tech-profile', (req, res) => {
    try {
      const { projectRoot } = (req.body ?? {}) as { projectRoot?: string };
      const relRoot = projectRoot?.trim() || 'samples/SampleProposalProject';
      const safeProjectDir = resolveSafeSubpath(process.cwd(), relRoot);
      const config = loadConfig();
      const orch = new ProposalOrchestrator(config, false);
      const profile = orch.detectTechnology(safeProjectDir);
      return res.json(profile);
    } catch (err) {
      return res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/proposal/scan', (req, res) => {
    try {
      const { projectRoot } = (req.body ?? {}) as { projectRoot?: string };
      const relRoot = projectRoot?.trim() || 'samples/SampleProposalProject';
      const safeProjectDir = resolveSafeSubpath(process.cwd(), relRoot);
      const config = loadConfig();
      const orch = new ProposalOrchestrator(config, false);
      const scan = orch.scanProject(safeProjectDir);
      return res.json(scan);
    } catch (err) {
      return res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/proposal/catalog', (req, res) => {
    try {
      const { projectRoot } = (req.body ?? {}) as { projectRoot?: string };
      const relRoot = projectRoot?.trim() || 'samples/SampleProposalProject';
      const safeProjectDir = resolveSafeSubpath(process.cwd(), relRoot);
      const config = loadConfig();
      const orch = new ProposalOrchestrator(config, false);
      const catalog = orch.buildCatalog(safeProjectDir);
      return res.json(catalog);
    } catch (err) {
      return res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post(
    '/api/proposal/run',
    upload.fields([
      { name: 'pdfA', maxCount: 1 },
      { name: 'pdfB', maxCount: 1 },
    ]),
    async (req, res) => {
      try {
        const files = (req.files ?? {}) as Record<string, Express.Multer.File[]>;
        const useFixture = req.body?.useFixture === 'true';
        const productCode = String(req.body?.productCode || 'EGA');
        const planCode = String(req.body?.planCode || `${productCode}-EXEC-2026`);
        const benchmarkProductCode = req.body?.benchmarkProductCode
          ? String(req.body.benchmarkProductCode)
          : undefined;
        const relProjectRoot = String(req.body?.projectRoot || 'samples/SampleProposalProject');
        const safeProjectRoot = resolveSafeSubpath(process.cwd(), relProjectRoot);

        let pdfABytes: Uint8Array;
        let pdfAFileName: string;
        let pdfBBytes: Uint8Array | undefined;
        let pdfBFileName: string | undefined;

        if (files.pdfA?.[0]) {
          pdfABytes = new Uint8Array(files.pdfA[0].buffer);
          pdfAFileName = files.pdfA[0].originalname;
        } else if (useFixture) {
          pdfABytes = await buildProposalTemplatePdfA();
          pdfAFileName = 'EGA-Template-PDFA.pdf';
        } else {
          return res.status(400).json({ error: 'PDF A (new product template) is required unless using fixture.' });
        }

        if (files.pdfB?.[0]) {
          pdfBBytes = new Uint8Array(files.pdfB[0].buffer);
          pdfBFileName = files.pdfB[0].originalname;
        } else if (useFixture) {
          pdfBBytes = await buildReferenceSystemPdfB();
          pdfBFileName = 'Reference-System-PDFB.pdf';
        }

        const config = loadConfig();
        const orch = new ProposalOrchestrator(config, false);
        const result = await orch.runAdaptation({
          projectRoot: safeProjectRoot,
          productCode,
          planCode,
          benchmarkProductCode,
          pdfABytes,
          pdfAFileName,
          pdfBBytes,
          pdfBFileName,
        });

        return res.json(result);
      } catch (err) {
        return res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  app.post('/api/proposal/confirm-field', async (req, res) => {
    try {
      const { productCode, confirmations } = req.body as {
        productCode: string;
        confirmations: Array<{
          id?: string;
          field: string;
          value?: string | number;
          status?: 'CONFIRMED' | 'UNCERTAIN';
        }>;
      };
      if (!productCode || !Array.isArray(confirmations)) {
        return res.status(400).json({ error: 'productCode and confirmations[] are required.' });
      }
      const config = loadConfig();
      const orch = new ProposalOrchestrator(config, false);
      const updated = await orch.rerunWithFieldConfirmations(productCode, confirmations);
      return res.json(updated);
    } catch (err) {
      return res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/proposal/approve', (req, res) => {
    try {
      const { productCode, approvedBy, decision, policyOverrideWarnings, notes } = req.body as {
        productCode: string;
        approvedBy: string;
        decision: 'APPROVED' | 'REJECTED';
        policyOverrideWarnings?: boolean;
        notes?: string;
      };
      const config = loadConfig();
      const logger = new StructuredLogger(false);
      const manager = new StagingManager(logger);
      const outputRoot = path.resolve(process.cwd(), config.project.outputPath || 'output');
      const stagingDir = manager.getStagingDir(outputRoot, sanitizeProductCode(productCode));
      const approval = manager.approveStaging({
        stagingDir,
        approvedBy: approvedBy || 'reviewer',
        decision: decision === 'REJECTED' ? 'REJECTED' : 'APPROVED',
        policyOverrideWarnings,
        notes,
      });
      return res.json(approval);
    } catch (err) {
      return res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/proposal/insert-dry-run', (req, res) => {
    try {
      const { productCode, projectRoot, allowOverwrite } = req.body as {
        productCode: string;
        projectRoot?: string;
        allowOverwrite?: boolean;
      };
      const config = loadConfig();
      const logger = new StructuredLogger(false);
      const manager = new StagingManager(logger);
      const inserter = new ProjectInserter(logger);
      const outputRoot = path.resolve(process.cwd(), config.project.outputPath || 'output');
      const stagingDir = manager.getStagingDir(outputRoot, sanitizeProductCode(productCode));
      const safeProjectDir = resolveSafeSubpath(
        process.cwd(),
        projectRoot?.trim() || 'samples/SampleProposalProject'
      );
      const plan = inserter.dryRun(safeProjectDir, stagingDir, Boolean(allowOverwrite));
      return res.json(plan);
    } catch (err) {
      return res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/proposal/insert-confirm', (req, res) => {
    try {
      const { productCode, projectRoot, allowOverwrite } = req.body as {
        productCode: string;
        projectRoot?: string;
        allowOverwrite?: boolean;
      };
      const config = loadConfig();
      const logger = new StructuredLogger(false);
      const manager = new StagingManager(logger);
      const inserter = new ProjectInserter(logger);
      const outputRoot = path.resolve(process.cwd(), config.project.outputPath || 'output');
      const stagingDir = manager.getStagingDir(outputRoot, sanitizeProductCode(productCode));
      const safeProjectDir = resolveSafeSubpath(
        process.cwd(),
        projectRoot?.trim() || 'samples/SampleProposalProject'
      );
      const manifest = inserter.insert(safeProjectDir, stagingDir, {
        confirm: true,
        allowOverwrite: Boolean(allowOverwrite),
      });
      return res.json(manifest);
    } catch (err) {
      return res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Multi-Modal ML Layout Engine API routes
  const getMlStatus = async () => {
    const { stdout } = await execFileAsync('python3', ['-m', 'ml_engine.cli', '--mode', 'status'], {
      cwd: process.cwd(),
      timeout: 15000,
    });
    return JSON.parse(stdout) as {
      available: boolean;
      installedPackages: Record<string, boolean>;
      missingPackages: string[];
      checkpointPath: string;
      checkpointExists: boolean;
      historyCount?: number;
      recentHistory?: Array<Record<string, unknown>>;
    };
  };

  app.get('/api/ml/status', async (_req, res) => {
    try {
      const status = await getMlStatus();
      return res.json(status);
    } catch (err) {
      return res.json({
        available: false,
        installedPackages: {},
        missingPackages: ['torch', 'fitz', 'cv2', 'skimage', 'rapidocr_onnxruntime', 'numpy'],
        checkpointExists: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  const handleMlTrainOrInfer = async (
    mode: 'train' | 'infer',
    req: express.Request,
    res: express.Response
  ) => {
    let tempDir: string | null = null;
    try {
      const mlEnv = await getMlStatus();
      if (!mlEnv.available) {
        return res.status(422).json({
          error: `Python ML dependencies are not installed (${mlEnv.missingPackages.join(', ')}).`,
          missingPackages: mlEnv.missingPackages,
          installCommand: 'pip install -r ml_engine/requirements.txt',
        });
      }

      const files = (req.files ?? {}) as Record<string, Express.Multer.File[]>;
      const useFixture = req.body?.useFixture === 'true' || req.body?.useFixture === true;
      const schemaVersion: '2008' | '2016' = req.body?.schemaVersion === '2016' ? '2016' : '2008';
      const maxEpochs = Math.max(1, Math.min(25, Number(req.body?.maxEpochs ?? 12) || 12));
      const targetSsim = Math.max(0.5, Math.min(0.995, Number(req.body?.targetSsim ?? 0.95) || 0.95));
      const wantsStream =
        req.body?.stream === 'true' ||
        req.body?.stream === true ||
        String(req.headers.accept ?? '').includes('application/x-ndjson');

      let pdfBuffer: Buffer;
      let baseName = 'MlTargetDocument';
      if (files.pdf?.[0]) {
        pdfBuffer = files.pdf[0].buffer;
        baseName = path.basename(files.pdf[0].originalname, path.extname(files.pdf[0].originalname));
      } else if (typeof req.body?.originalPdfBase64 === 'string' && req.body.originalPdfBase64.length > 0) {
        const cleanB64 = req.body.originalPdfBase64.replace(/^data:[^;]+;base64,/, '');
        pdfBuffer = Buffer.from(cleanB64, 'base64');
        baseName = String(req.body?.documentName || baseName);
      } else if (useFixture) {
        pdfBuffer = Buffer.from(await buildVerificationFixturePdf());
        baseName = 'VerificationFixtureReport';
      } else {
        return res.status(400).json({ error: 'Provide a PDF file, originalPdfBase64, or useFixture=true.' });
      }

      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reportgen_ml_api_'));
      const safeName = baseName.replace(/[^A-Za-z0-9._-]+/g, '_') || 'document';
      const pdfPath = path.join(tempDir, `${safeName}.pdf`);
      const outJsonPath = path.join(tempDir, 'ml_result.json');
      fs.writeFileSync(pdfPath, pdfBuffer);

      const args = [
        '-m',
        'ml_engine.cli',
        '--mode',
        mode,
        '--pdf',
        pdfPath,
        '--schema-version',
        schemaVersion,
        '--max-epochs',
        String(maxEpochs),
        '--target-ssim',
        String(targetSsim),
        '--out-json',
        outJsonPath,
      ];
      if (wantsStream) {
        args.push('--stream');
      }

      if (wantsStream) {
        res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('X-Accel-Buffering', 'no');
      }

      const child = spawn('python3', args, { cwd: process.cwd() });
      let stderrBuf = '';
      let stdoutBuf = '';

      child.stderr.on('data', (chunk) => {
        stderrBuf += chunk.toString('utf-8');
      });

      child.stdout.on('data', (chunk) => {
        const text = chunk.toString('utf-8');
        stdoutBuf += text;
        if (wantsStream) {
          res.write(text);
        }
      });

      child.on('close', (code) => {
        try {
          if (code !== 0) {
            const errPayload = {
              error: stderrBuf.trim() || `ML ${mode} exited with code ${code}`,
            };
            if (wantsStream) {
              res.write(JSON.stringify({ event: 'error', data: errPayload }) + '\n');
              res.end();
            } else {
              res.status(500).json(errPayload);
            }
            return;
          }
          if (wantsStream) {
            res.end();
          } else if (fs.existsSync(outJsonPath)) {
            const finalJson = JSON.parse(fs.readFileSync(outJsonPath, 'utf-8'));
            res.json(finalJson);
          } else {
            res.json(JSON.parse(stdoutBuf));
          }
        } finally {
          if (tempDir && fs.existsSync(tempDir)) {
            fs.rmSync(tempDir, { recursive: true, force: true });
          }
        }
      });
    } catch (err) {
      if (tempDir && fs.existsSync(tempDir)) {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
      return res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  };

  app.post('/api/ml/train', upload.fields([{ name: 'pdf', maxCount: 1 }]), (req, res) => {
    void handleMlTrainOrInfer('train', req, res);
  });

  app.post('/api/ml/infer', upload.fields([{ name: 'pdf', maxCount: 1 }]), (req, res) => {
    void handleMlTrainOrInfer('infer', req, res);
  });

  app.get('/api/ml/checkpoint/export', (_req, res) => {
    try {
      const ckptPath = path.resolve(process.cwd(), 'ml_engine', 'checkpoints', 'layout_policy.pt');
      if (!fs.existsSync(ckptPath)) {
        return res.status(404).json({ error: 'No trained layout_policy.pt checkpoint exists yet.' });
      }
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Disposition', 'attachment; filename="layout_policy.pt"');
      return res.sendFile(ckptPath);
    } catch (err) {
      return res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/ml/checkpoint/import', upload.single('checkpoint'), async (req, res) => {
    try {
      const file = req.file;
      if (!file || file.buffer.byteLength === 0) {
        return res.status(400).json({ error: 'Upload a valid layout_policy.pt checkpoint file.' });
      }
      const ckptDir = path.resolve(process.cwd(), 'ml_engine', 'checkpoints');
      fs.mkdirSync(ckptDir, { recursive: true });
      const ckptPath = path.join(ckptDir, 'layout_policy.pt');
      fs.writeFileSync(ckptPath, file.buffer);
      const status = await getMlStatus();
      return res.json({ ok: true, bytes: file.buffer.byteLength, status });
    } catch (err) {
      return res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Assistive Vector Artifact Store ([R-ARCH-01]): similar-layout lookup, regression inspection, diagnostic diffing
  app.get('/api/vector-store/artifacts', (req, res) => {
    try {
      const limitRaw = req.query.limit !== undefined ? Number(req.query.limit) : 50;
      const limit = Number.isFinite(limitRaw) ? Math.min(200, Math.max(1, Math.trunc(limitRaw))) : 50;
      const documentTemplate =
        typeof req.query.documentTemplate === 'string' && req.query.documentTemplate.trim().length > 0
          ? req.query.documentTemplate.trim().slice(0, 160)
          : undefined;
      const validStages = new Set<GateStage>([
        'GATE_1_EXTRACTION',
        'GATE_2_SEGMENTATION',
        'GATE_3_SOLVER',
        'GATE_4_RDLC_XSD',
        'GATE_5_VALUE_FILL',
        'GATE_6_PARITY_RENDER',
      ]);
      const gateStageRaw = typeof req.query.gateStage === 'string' ? req.query.gateStage.trim() : undefined;
      const gateStage = gateStageRaw && validStages.has(gateStageRaw as GateStage) ? (gateStageRaw as GateStage) : undefined;
      const pageIndex =
        req.query.pageIndex !== undefined && Number.isFinite(Number(req.query.pageIndex))
          ? Math.trunc(Number(req.query.pageIndex))
          : undefined;

      const artifacts = defaultVectorArtifactStore.listArtifacts({
        limit,
        documentTemplate,
        gateStage,
        pageIndex,
      });
      return res.json({ ok: true, count: artifacts.length, artifacts });
    } catch (err) {
      return res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/vector-store/artifacts', (req, res) => {
    try {
      const body = req.body as Record<string, unknown> | undefined;
      if (!body || typeof body !== 'object' || typeof body.documentTemplate !== 'string' || !body.documentTemplate.trim()) {
        return res.status(400).json({ error: 'documentTemplate (non-empty string) is required.' });
      }
      if (body.pageIndex !== undefined && !Number.isFinite(Number(body.pageIndex))) {
        return res.status(400).json({ error: 'pageIndex must be a finite number.' });
      }

      const saved = defaultVectorArtifactStore.recordArtifact({
        documentTemplate: body.documentTemplate,
        pageIndex: body.pageIndex !== undefined ? Number(body.pageIndex) : 0,
        gateStage: (typeof body.gateStage === 'string' ? body.gateStage : 'GATE_4_RDLC_XSD') as GateStage,
        appliedRules: Array.isArray(body.appliedRules) ? (body.appliedRules as string[]) : [],
        hasDualTrackStream: Boolean(body.hasDualTrackStream),
        hasNestedTablix: Boolean(body.hasNestedTablix),
        hasStaircaseIndent: Boolean(body.hasStaircaseIndent),
        xsdValidationPassed: Boolean(body.xsdValidationPassed),
        renderedPageCount: body.renderedPageCount !== undefined ? Number(body.renderedPageCount) : 1,
        sourcePageCount: body.sourcePageCount !== undefined ? Number(body.sourcePageCount) : 1,
        features: body.features && typeof body.features === 'object' ? (body.features as Record<string, unknown>) : undefined,
        customEmbedding: Array.isArray(body.embedding) ? (body.embedding as number[]) : undefined,
        containers: Array.isArray(body.containers) ? (body.containers as never[]) : undefined,
        diagnostics: Array.isArray(body.diagnostics) ? (body.diagnostics as string[]) : undefined,
      });
      return res.status(201).json({ ok: true, artifact: saved });
    } catch (err) {
      return res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/vector-store/search', (req, res) => {
    try {
      const body = req.body as Record<string, unknown> | undefined;
      if (!body || typeof body !== 'object') {
        return res.status(400).json({ error: 'JSON request body is required.' });
      }
      const topK = body.topK !== undefined ? Number(body.topK) : 5;
      if (!Number.isFinite(topK) || topK < 1 || topK > 50) {
        return res.status(400).json({ error: 'topK must be between 1 and 50.' });
      }
      const results = defaultVectorArtifactStore.searchSimilar({
        topK,
        features: body.features && typeof body.features === 'object' ? (body.features as Record<string, unknown>) : undefined,
        embedding: Array.isArray(body.embedding) ? (body.embedding as number[]) : undefined,
        documentTemplate: typeof body.documentTemplate === 'string' ? body.documentTemplate : undefined,
        gateStage: typeof body.gateStage === 'string' ? (body.gateStage as GateStage) : undefined,
        pageIndex: body.pageIndex !== undefined && Number.isFinite(Number(body.pageIndex)) ? Number(body.pageIndex) : undefined,
      });
      return res.json({ ok: true, assistiveOnly: true, results });
    } catch (err) {
      return res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/vector-store/diff', (req, res) => {
    try {
      const body = req.body as Record<string, unknown> | undefined;
      if (
        !body ||
        typeof body !== 'object' ||
        typeof body.baselineId !== 'string' ||
        !body.baselineId.trim() ||
        typeof body.candidateId !== 'string' ||
        !body.candidateId.trim()
      ) {
        return res.status(400).json({ error: 'baselineId and candidateId are required.' });
      }
      const diff = defaultVectorArtifactStore.computeRegressionDiff(body.baselineId, body.candidateId);
      return res.json({ ok: true, diff });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('not found')) {
        return res.status(404).json({ error: msg });
      }
      return res.status(500).json({ error: msg });
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true, allowedHosts: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`ReportGen server listening on http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
