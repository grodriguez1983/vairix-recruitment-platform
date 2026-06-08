/**
 * Error hierarchy for the pipeline layer (ADR-038). Mirrors the
 * `src/lib/sync/errors.ts` shape so route handlers can discriminate
 * "expected skip" (lock busy) from "config bug" (missing stage row)
 * from "fatal" (downstream worker blew up).
 */
export class PipelineError extends Error {
  constructor(
    message: string,
    public readonly context?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'PipelineError';
  }
}

export class PipelineLockBusyError extends PipelineError {
  constructor(
    public readonly stage: string,
    public readonly lastRunStartedAt: string,
    context?: Record<string, unknown>,
  ) {
    super(`lock for pipeline stage "${stage}" held since ${lastRunStartedAt}`, context);
    this.name = 'PipelineLockBusyError';
  }
}

export class UnknownStageError extends PipelineError {
  constructor(stage: string) {
    super(`no pipeline_state row for stage "${stage}"`, { stage });
    this.name = 'UnknownStageError';
  }
}
