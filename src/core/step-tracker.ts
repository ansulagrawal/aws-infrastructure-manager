import { randomUUID } from 'node:crypto';
import { classifyAwsError } from '../utils/errors.js';

export type StepStatus = 'pending' | 'running' | 'completed' | 'failed' | 'skipped';
export type JobStatus = 'running' | 'completed' | 'failed';

export interface StepRecord {
  index: number;
  total: number;
  name: string;
  status: StepStatus;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  detail?: string;
  error?: string;
}

export interface JobProgressSnapshot {
  jobId: string;
  title: string;
  category: string;
  status: JobStatus;
  totalSteps: number;
  completedCount: number;
  failedCount: number;
  currentStepIndex: number | null;
  currentStepName?: string;
  summaryText: string;
  startedAt: string;
  finishedAt?: string;
  error?: string;
  steps: StepRecord[];
}

export interface StepLogSink {
  info(msg: string, data?: Record<string, unknown>): void;
  warn(msg: string, data?: Record<string, unknown>): void;
  error(msg: string, data?: Record<string, unknown>): void;
}

export type JobEventListener = (snapshot: JobProgressSnapshot) => void;

function cloneSnapshot(job: JobProgressSnapshot): JobProgressSnapshot {
  return {
    ...job,
    steps: job.steps.map((s) => ({ ...s })),
  };
}

function formatSummary(job: JobProgressSnapshot): string {
  const base = `${job.completedCount}/${job.totalSteps} completed`;
  return job.failedCount > 0 ? `${base}, ${job.failedCount}/${job.totalSteps} failed` : base;
}

export class StepTracker {
  private cursor = 0;

  constructor(
    private readonly job: JobProgressSnapshot,
    private readonly sink: StepLogSink,
    private readonly onUpdate: (snapshot: JobProgressSnapshot) => void,
  ) {}

  public get jobId(): string {
    return this.job.jobId;
  }

  public getSnapshot(): JobProgressSnapshot {
    return cloneSnapshot(this.job);
  }

  public async runStep<T>(
    stepName: string,
    fn: () => Promise<T>,
    describeResult?: (result: T) => string | undefined,
  ): Promise<T> {
    const stepIndex = this.cursor;
    const step = this.job.steps[stepIndex] ?? {
      index: stepIndex + 1,
      total: this.job.totalSteps,
      name: stepName,
      status: 'pending' as StepStatus,
    };
    if (!this.job.steps[stepIndex]) {
      this.job.steps[stepIndex] = step;
      this.job.totalSteps = this.job.steps.length;
    } else {
      step.name = stepName;
    }
    this.cursor += 1;

    const startedMs = Date.now();
    step.status = 'running';
    step.startedAt = new Date(startedMs).toISOString();
    this.job.currentStepIndex = step.index;
    this.job.currentStepName = stepName;
    this.job.summaryText = formatSummary(this.job);
    this.onUpdate(cloneSnapshot(this.job));

    this.sink.info(`[STEP ${step.index}/${this.job.totalSteps} START] ${stepName}`, {
      jobId: this.job.jobId,
      stepIndex: step.index,
      totalSteps: this.job.totalSteps,
      completedCount: this.job.completedCount,
      failedCount: this.job.failedCount,
      progress: `${this.job.completedCount}/${this.job.totalSteps}`,
    });

    try {
      const result = await fn();
      const finishedMs = Date.now();
      step.status = 'completed';
      step.finishedAt = new Date(finishedMs).toISOString();
      step.durationMs = finishedMs - startedMs;
      step.detail = describeResult ? describeResult(result) : undefined;
      this.job.completedCount += 1;
      this.job.summaryText = formatSummary(this.job);
      this.onUpdate(cloneSnapshot(this.job));

      this.sink.info(
        `[STEP ${step.index}/${this.job.totalSteps} DONE] ${stepName} (${this.job.completedCount}/${this.job.totalSteps} completed${step.detail ? ` — ${step.detail}` : ''})`,
        {
          jobId: this.job.jobId,
          stepIndex: step.index,
          totalSteps: this.job.totalSteps,
          completedCount: this.job.completedCount,
          failedCount: this.job.failedCount,
          durationMs: step.durationMs,
          progress: `${this.job.completedCount}/${this.job.totalSteps}`,
          detail: step.detail,
        },
      );
      return result;
    } catch (error) {
      const classified = classifyAwsError(error, stepName);
      const finishedMs = Date.now();
      step.status = 'failed';
      step.finishedAt = new Date(finishedMs).toISOString();
      step.durationMs = finishedMs - startedMs;
      step.error = classified.message;
      this.job.failedCount += 1;
      this.job.status = 'failed';
      this.job.error = classified.message;
      this.job.finishedAt = step.finishedAt;

      for (const s of this.job.steps) {
        if (s.status === 'pending') {
          s.status = 'skipped';
          s.detail = `Skipped after step ${step.index}/${this.job.totalSteps} failed`;
        }
      }

      this.job.summaryText = formatSummary(this.job);
      this.onUpdate(cloneSnapshot(this.job));

      this.sink.error(
        `[STEP ${step.index}/${this.job.totalSteps} FAILED] ${stepName} (${this.job.completedCount}/${this.job.totalSteps} completed, ${this.job.failedCount}/${this.job.totalSteps} failed): ${classified.message}`,
        {
          jobId: this.job.jobId,
          stepIndex: step.index,
          totalSteps: this.job.totalSteps,
          completedCount: this.job.completedCount,
          failedCount: this.job.failedCount,
          durationMs: step.durationMs,
          progress: `${this.job.completedCount}/${this.job.totalSteps}`,
          error: classified.message,
        },
      );
      throw classified;
    }
  }

  public completeJob(detail?: string): JobProgressSnapshot {
    if (this.job.status === 'running') {
      this.job.status = 'completed';
      this.job.currentStepIndex = null;
      this.job.currentStepName = undefined;
      this.job.finishedAt = new Date().toISOString();
      this.job.summaryText = formatSummary(this.job);
      this.onUpdate(cloneSnapshot(this.job));
      this.sink.info(
        `[JOB DONE] ${this.job.title} (${this.job.completedCount}/${this.job.totalSteps} completed, ${this.job.failedCount}/${this.job.totalSteps} failed)${detail ? ` — ${detail}` : ''}`,
        {
          jobId: this.job.jobId,
          completedCount: this.job.completedCount,
          failedCount: this.job.failedCount,
          totalSteps: this.job.totalSteps,
          progress: `${this.job.completedCount}/${this.job.totalSteps}`,
        },
      );
    }
    return cloneSnapshot(this.job);
  }

  public failJob(error: unknown): void {
    if (this.job.status === 'running') {
      const classified = classifyAwsError(error, this.job.title);
      this.job.status = 'failed';
      this.job.error = classified.message;
      this.job.finishedAt = new Date().toISOString();
      this.job.summaryText = formatSummary(this.job);
      this.onUpdate(cloneSnapshot(this.job));
      this.sink.error(
        `[JOB FAILED] ${this.job.title} (${this.job.completedCount}/${this.job.totalSteps} completed, ${this.job.failedCount}/${this.job.totalSteps} failed): ${classified.message}`,
        {
          jobId: this.job.jobId,
          completedCount: this.job.completedCount,
          failedCount: this.job.failedCount,
          totalSteps: this.job.totalSteps,
        },
      );
    }
  }
}

export class JobProgressStore {
  private readonly jobs = new Map<string, JobProgressSnapshot>();
  private readonly order: string[] = [];
  private readonly listeners = new Set<JobEventListener>();

  constructor(
    private readonly sink: StepLogSink,
    private readonly maxJobs = 50,
  ) {}

  public subscribe(listener: JobEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(snapshot: JobProgressSnapshot): void {
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch {
        // Ignore broken listener
      }
    }
  }

  public createTracker(options: {
    jobId?: string;
    title: string;
    category: string;
    stepNames: string[];
  }): StepTracker {
    const jobId = options.jobId?.trim() || `job-${randomUUID()}`;
    const total = options.stepNames.length;
    const job: JobProgressSnapshot = {
      jobId,
      title: options.title,
      category: options.category,
      status: 'running',
      totalSteps: total,
      completedCount: 0,
      failedCount: 0,
      currentStepIndex: null,
      summaryText: `0/${total} completed`,
      startedAt: new Date().toISOString(),
      steps: options.stepNames.map((name, idx) => ({
        index: idx + 1,
        total,
        name,
        status: 'pending',
      })),
    };

    this.jobs.set(jobId, job);
    this.order.unshift(jobId);
    while (this.order.length > this.maxJobs) {
      const oldest = this.order.pop();
      if (oldest) this.jobs.delete(oldest);
    }

    const snap = cloneSnapshot(job);
    this.emit(snap);
    this.sink.info(`[JOB START] ${options.title} (0/${total} completed)`, {
      jobId,
      category: options.category,
      totalSteps: total,
      completedCount: 0,
      failedCount: 0,
    });

    return new StepTracker(job, this.sink, (updated) => this.emit(updated));
  }

  public getJob(jobId: string): JobProgressSnapshot | undefined {
    const job = this.jobs.get(jobId);
    return job ? cloneSnapshot(job) : undefined;
  }

  public listJobs(limit = 20): JobProgressSnapshot[] {
    return this.order
      .slice(0, limit)
      .map((id) => this.jobs.get(id))
      .filter((j): j is JobProgressSnapshot => Boolean(j))
      .map((j) => cloneSnapshot(j));
  }
}
