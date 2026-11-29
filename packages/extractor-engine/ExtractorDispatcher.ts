import {
  ExtractorRegistration,
  ExtractorRegistry,
} from "./ExtractorRegistry";

export interface ProviderResult {
  readonly providerId: string;
  readonly providerName: string;
  readonly serverName: string;
  readonly embedUrl: string;
  readonly language?: string;
  readonly quality?: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly referer?: string;
  readonly season?: number;
  readonly episode?: number;
  readonly imdbId?: string;
  readonly tmdbId?: string | number;
  readonly mediaType?: string;
  readonly title?: string;
  readonly year?: number;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface PlaybackSource {
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly referer?: string;
  readonly origin?: string;
  readonly quality?: number;
  readonly audioTracks?: readonly Readonly<Record<string, unknown>>[];
  readonly subtitles?: readonly Readonly<Record<string, unknown>>[];
  readonly streamType?: string;
  readonly drm?: Readonly<Record<string, unknown>>;
  readonly language?: string;
  readonly providerId: string;
  readonly providerName: string;
  readonly serverName: string;
  readonly season?: number;
  readonly episode?: number;
  readonly imdbId?: string;
  readonly tmdbId?: string | number;
  readonly mediaType?: string;
  readonly title?: string;
  readonly year?: number;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface DispatchableExtractor extends ExtractorRegistration {
  extract(
    providerResult: ProviderResult,
    signal?: AbortSignal,
  ): Promise<PlaybackSource[]>;
  health(): Promise<boolean>;
}

export interface ExtractorExecutionStat {
  extractorId: string;
  extractorName: string;
  attempts: number;
  successes: number;
  failures: number;
  totalDurationMs: number;
  lastDurationMs: number;
  lastError?: string;
  lastExecutedAt?: number;
}

export interface ExtractorDispatcherOptions {
  timeoutMs?: number;
  retries?: number;
  logger?: (message: string, error?: unknown) => void;
}

export class ExtractorDispatcher {
  private timeoutMs: number;
  private retries: number;
  private readonly logger: (message: string, error?: unknown) => void;
  private readonly controllers = new Set<AbortController>();
  private readonly statistics = new Map<string, ExtractorExecutionStat>();
  private runningCount = 0;

  constructor(
    private readonly registry: ExtractorRegistry<DispatchableExtractor>,
    options: ExtractorDispatcherOptions = {},
  ) {
    this.timeoutMs = this.positiveInteger(options.timeoutMs, 120_000);
    this.retries = this.nonNegativeInteger(options.retries, 0);
    this.logger = options.logger ?? ((message, error) => {
      if (error === undefined) console.info(message);
      else console.error(message, error);
    });
  }

  async loadExtractor(providerResult: ProviderResult): Promise<PlaybackSource[]> {
    return this.dispatch(providerResult);
  }

  async dispatch(providerResult: ProviderResult): Promise<PlaybackSource[]> {
    if (!providerResult.embedUrl.trim()) {
      return [];
    }

    const extractors = this.registry.findAll(providerResult.embedUrl);
    for (const extractor of extractors) {
      if (!extractor.enabled) {
        continue;
      }

      for (let attempt = 0; attempt <= this.retries; attempt += 1) {
        if (this.controllers.size > 0 && this.hasCancelledExecution()) {
          return [];
        }

        const outcome = await this.executeExtractor(extractor, providerResult);
        if (outcome.sources.length > 0) {
          return outcome.sources;
        }
        if (outcome.cancelled) {
          return [];
        }
      }
    }

    return [];
  }

  cancel(): void {
    for (const controller of this.controllers) {
      controller.abort(new Error("Extractor dispatch cancelled"));
    }
  }

  setTimeout(ms: number): void {
    this.timeoutMs = this.positiveInteger(ms, this.timeoutMs);
  }

  setRetry(count: number): void {
    this.retries = this.nonNegativeInteger(count, this.retries);
  }

  getStats(): ExtractorExecutionStat[] {
    return Array.from(this.statistics.values(), (stat) => ({ ...stat }));
  }

  clearStats(): void {
    this.statistics.clear();
  }

  isRunning(): boolean {
    return this.runningCount > 0;
  }

  private async executeExtractor(
    extractor: DispatchableExtractor,
    providerResult: ProviderResult,
  ): Promise<{ sources: PlaybackSource[]; cancelled: boolean }> {
    const controller = new AbortController();
    this.controllers.add(controller);
    this.runningCount += 1;

    const stat = this.getOrCreateStat(extractor);
    const startedAt = Date.now();
    stat.attempts += 1;
    stat.lastExecutedAt = startedAt;

    try {
      const healthy = await this.withTimeout(
        extractor.health(),
        controller,
        `Extractor health check timed out: ${extractor.name}`,
      );
      if (!healthy) {
        throw new Error(`Extractor health check failed: ${extractor.name}`);
      }

      const sources = await this.withTimeout(
        extractor.extract(providerResult, controller.signal),
        controller,
        `Extractor timed out: ${extractor.name}`,
      );

      if (controller.signal.aborted) {
        return { sources: [], cancelled: true };
      }

      const validSources = sources.filter(
        (source) => source.url.trim().length > 0,
      );
      if (validSources.length === 0) {
        throw new Error(`Extractor returned no playable sources: ${extractor.name}`);
      }

      stat.successes += 1;
      stat.lastError = undefined;
      this.log(
        `Extractor ${extractor.name} returned ${validSources.length} source(s)`,
      );
      return { sources: validSources, cancelled: false };
    } catch (error: unknown) {
      const cancelled = controller.signal.aborted && !this.isTimeoutError(error);
      stat.failures += 1;
      stat.lastError = this.errorMessage(error);
      this.log(`Extractor ${extractor.name} failed`, error);
      return { sources: [], cancelled };
    } finally {
      const duration = Math.max(0, Date.now() - startedAt);
      stat.lastDurationMs = duration;
      stat.totalDurationMs += duration;
      this.controllers.delete(controller);
      this.runningCount = Math.max(0, this.runningCount - 1);
    }
  }

  private async withTimeout<T>(
    operation: Promise<T>,
    controller: AbortController,
    timeoutMessage: string,
  ): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abortHandler: (() => void) | undefined;

    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const error = new Error(timeoutMessage);
        error.name = "TimeoutError";
        controller.abort(error);
        reject(error);
      }, this.timeoutMs);
    });

    const cancelled = new Promise<never>((_resolve, reject) => {
      abortHandler = () => {
        reject(controller.signal.reason instanceof Error
          ? controller.signal.reason
          : new Error("Extractor dispatch cancelled"));
      };
      controller.signal.addEventListener("abort", abortHandler, { once: true });
    });

    try {
      return await Promise.race([operation, timeout, cancelled]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (abortHandler) {
        controller.signal.removeEventListener("abort", abortHandler);
      }
    }
  }

  private getOrCreateStat(
    extractor: DispatchableExtractor,
  ): ExtractorExecutionStat {
    const existing = this.statistics.get(extractor.id);
    if (existing) {
      return existing;
    }

    const stat: ExtractorExecutionStat = {
      extractorId: extractor.id,
      extractorName: extractor.name,
      attempts: 0,
      successes: 0,
      failures: 0,
      totalDurationMs: 0,
      lastDurationMs: 0,
    };
    this.statistics.set(extractor.id, stat);
    return stat;
  }

  private hasCancelledExecution(): boolean {
    return Array.from(this.controllers).some((controller) =>
      controller.signal.aborted && !this.isTimeoutReason(controller.signal.reason),
    );
  }

  private isTimeoutError(error: unknown): boolean {
    return error instanceof Error && error.name === "TimeoutError";
  }

  private isTimeoutReason(reason: unknown): boolean {
    return reason instanceof Error && reason.name === "TimeoutError";
  }

  private positiveInteger(value: number | undefined, fallback: number): number {
    return value !== undefined && Number.isFinite(value) && value > 0
      ? Math.floor(value)
      : fallback;
  }

  private nonNegativeInteger(value: number | undefined, fallback: number): number {
    return value !== undefined && Number.isFinite(value) && value >= 0
      ? Math.floor(value)
      : fallback;
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  private log(message: string, error?: unknown): void {
    try {
      this.logger(message, error);
    } catch {
      // Logging errors must not interrupt extractor dispatch.
    }
  }
}
