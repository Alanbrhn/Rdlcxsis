import { useEffect, useState } from 'react';
import { CheckCircle2, Clock, Loader2, XCircle } from 'lucide-react';
import { FrontendPipelineJobStatus } from './types.ts';

interface ConversionProgressBarProps {
  job: FrontendPipelineJobStatus;
  isCalibrating?: boolean;
}

function formatDurationId(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  if (totalSec < 60) {
    return `${totalSec} dtk`;
  }
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return secs > 0 ? `${mins} mnt ${secs} dtk` : `${mins} mnt`;
}

function formatFinishClock(remainingMs: number): string {
  const finishDate = new Date(Date.now() + Math.max(0, remainingMs));
  return finishDate.toLocaleTimeString('id-ID', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function ConversionProgressBar({
  job,
  isCalibrating = false,
}: ConversionProgressBarProps) {
  const [tickNow, setTickNow] = useState(() => Date.now());
  const [syncedAt, setSyncedAt] = useState(() => Date.now());

  useEffect(() => {
    setSyncedAt(Date.now());
    setTickNow(Date.now());
  }, [job]);

  useEffect(() => {
    if (job.status !== 'running' && job.status !== 'queued') return;
    const timer = window.setInterval(() => {
      setTickNow(Date.now());
    }, 500);
    return () => window.clearInterval(timer);
  }, [job.status]);

  const deltaSinceSync =
    job.status === 'running' || job.status === 'queued'
      ? Math.max(0, tickNow - syncedAt)
      : 0;

  const displayElapsedMs = job.elapsedMs + deltaSinceSync;
  const displayRemainingMs =
    job.estimatedRemainingMs !== null
      ? Math.max(1000, job.estimatedRemainingMs - deltaSinceSync)
      : null;

  const clampedPercent = Math.min(100, Math.max(0, Math.round(job.percent)));
  const isCompleted = job.status === 'completed';
  const isFailed = job.status === 'failed';

  return (
    <div
      className={`mb-6 rounded-xl border p-5 shadow-xs transition-colors ${
        isFailed
          ? 'bg-red-50/90 border-red-200'
          : isCompleted
          ? 'bg-emerald-50/90 border-emerald-200'
          : 'bg-white border-slate-200'
      }`}
      role="status"
      aria-live="polite"
    >
      {/* Top header row: action description + percentage */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex items-start gap-3 min-w-0 flex-1">
          <div className="mt-0.5 shrink-0">
            {isFailed ? (
              <XCircle className="w-5 h-5 text-red-600" />
            ) : isCompleted ? (
              <CheckCircle2 className="w-5 h-5 text-emerald-600" />
            ) : (
              <Loader2 className="w-5 h-5 text-blue-600 animate-spin" />
            )}
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                {isCalibrating ? 'Auto-Calibration' : 'Converting PDF ke RDLC'}
              </span>
              <span className="text-slate-300">·</span>
              <span className="text-xs font-medium text-slate-700 truncate max-w-[320px]" title={job.documentName}>
                {job.documentName}
              </span>
              {typeof job.pageTotal === 'number' && job.pageTotal > 0 && (
                <span className="inline-flex items-center px-2 py-0.5 rounded bg-slate-100 border border-slate-200 text-[11px] font-medium text-slate-700 tabular-nums">
                  {typeof job.pageCurrent === 'number' && job.pageCurrent > 0
                    ? `Halaman ${Math.min(job.pageCurrent, job.pageTotal)} / ${job.pageTotal}`
                    : `${job.pageTotal} Halaman`}
                </span>
              )}
            </div>
            <p className="text-sm font-semibold text-slate-900 mt-1">
              {job.stageLabel}
            </p>
            <p className="text-xs text-slate-600 mt-0.5">
              {job.detail}
            </p>
          </div>
        </div>

        {/* Percentage + Time / ETA */}
        <div className="flex flex-col items-end shrink-0 text-right">
          <div
            className={`text-2xl font-bold tabular-nums leading-none ${
              isFailed
                ? 'text-red-700'
                : isCompleted
                ? 'text-emerald-700'
                : 'text-blue-700'
            }`}
          >
            {clampedPercent}%
          </div>
          <div className="mt-2 flex flex-wrap items-center justify-end gap-3 text-[11px] text-slate-600 tabular-nums">
            <span className="inline-flex items-center gap-1">
              <Clock className="w-3.5 h-3.5 text-slate-400" />
              Berjalan: <strong className="text-slate-800">{formatDurationId(displayElapsedMs)}</strong>
            </span>
            {!isCompleted && !isFailed && (
              <span>
                Estimasi selesai:{' '}
                <strong className="text-slate-900">
                  {displayRemainingMs !== null
                    ? `~${formatDurationId(displayRemainingMs)} lagi (${formatFinishClock(displayRemainingMs)})`
                    : 'Menghitung estimasi...'}
                </strong>
              </span>
            )}
          </div>
        </div>
      </div>

      {/* Main Progress Bar */}
      <div className="mt-4 h-3 w-full rounded-full bg-slate-100 border border-slate-200 overflow-hidden">
        <div
          className={`h-full rounded-full transition-all duration-500 ease-out relative ${
            isFailed
              ? 'bg-red-500'
              : isCompleted
              ? 'bg-emerald-500'
              : 'bg-gradient-to-r from-blue-600 via-indigo-600 to-blue-500'
          }`}
          style={{ width: `${clampedPercent}%` }}
        >
          {!isCompleted && !isFailed && clampedPercent > 0 && clampedPercent < 100 && (
            <div className="absolute inset-0 bg-white/25 animate-pulse" />
          )}
        </div>
      </div>

      {/* Multi-Stage Stepper */}
      {job.stages && job.stages.length > 0 && (
        <div className="mt-4 grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-2">
          {job.stages.map((st, idx) => {
            const isDone = st.status === 'done';
            const isActive = st.status === 'active';
            const isStepFailed = st.status === 'failed';
            return (
              <div
                key={st.id}
                className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border text-[11px] font-medium transition-colors ${
                  isStepFailed
                    ? 'bg-red-100/70 border-red-300 text-red-800'
                    : isDone
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                    : isActive
                    ? 'bg-blue-50 border-blue-300 text-blue-900 shadow-2xs'
                    : 'bg-slate-50 border-slate-200 text-slate-400'
                }`}
              >
                <span className="shrink-0">
                  {isStepFailed ? (
                    <XCircle className="w-3.5 h-3.5 text-red-600" />
                  ) : isDone ? (
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                  ) : isActive ? (
                    <Loader2 className="w-3.5 h-3.5 text-blue-600 animate-spin" />
                  ) : (
                    <span className="inline-flex items-center justify-center w-3.5 h-3.5 rounded-full border border-slate-300 text-[9px] tabular-nums">
                      {idx + 1}
                    </span>
                  )}
                </span>
                <span className="truncate" title={st.label}>
                  {st.label}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
