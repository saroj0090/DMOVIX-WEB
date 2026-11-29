import { Provider, ProviderResult, ProviderSubtitle } from "./Provider";

export interface MovieInfo {
  data: string;
  title?: string;
  url?: string;
  isCasting?: boolean;
}

export interface ProviderRegistryAccess {
  getEnabled(): Provider[];
}

export interface ProviderExecutionStat {
  provider: string;
  attempts: number;
  successes: number;
  failures: number;
  totalDurationMs: number;
  lastDurationMs: number;
  lastError?: string;
  lastExecutedAt?: number;
}

export interface ProviderManagerOptions {
  timeoutMs?: number;
  concurrency?: number;
  retryCount?: number;
  logger?: (message: string, error?: unknown) => void;
  onSubtitle?: (subtitle: ProviderSubtitle, provider: Provider) => void;
  filter?: (provider: Provider, movie: MovieInfo) => boolean;
}

export class ProviderManager {
  private timeoutMs: number;
  private concurrency: number;
  private retryCount: number;
  private readonly logger: (message: string, error?: unknown) => void;
  private readonly onSubtitle?: (subtitle: ProviderSubtitle, provider: Provider) => void;
  private readonly filter?: (provider: Provider, movie: MovieInfo) => boolean;
  private readonly statistics = new Map<string, ProviderExecutionStat>();
  private readonly activeControllers = new Set<AbortController>();
  private runningCount = 0;

  constructor(
    private readonly registry: ProviderRegistryAccess,
    options: ProviderManagerOptions = {},
  ) {
    this.timeoutMs = this.validPositiveInteger(options.timeoutMs, 120_000);
    this.concurrency = this.validPositiveInteger(options.concurrency, 4);
    this.retryCount = this.validNonNegativeInteger(options.retryCount, 0);
    this.logger = options.logger ?? ((message, error) => {
      if (error === undefined) console.info(message);
      else console.error(message, error);
    });
    this.onSubtitle = options.onSubtitle;
    this.filter = options.filter;
  }

  async load(movie: MovieInfo): Promise<ProviderResult[]> {
    return this.loadAll(movie);
  }

  async loadAll(movie: MovieInfo): Promise<ProviderResult[]> {
    const providers = this.registry
      .getEnabled()
      .filter((provider) => provider.enabled)
      .filter((provider) => this.filter?.(provider, movie) ?? true)
      .sort((left, right) => right.priority - left.priority);

    return this.executeMany(providers, movie);
  }

  async execute(provider: Provider, movie: MovieInfo): Promise<ProviderResult[]> {
    if (!provider.enabled || (this.filter && !this.filter(provider, movie))) {
      return [];
    }

    const controller = new AbortController();
    this.activeControllers.add(controller);
    this.runningCount += 1;

    const stat = this.getOrCreateStat(provider);
    const startedAt = Date.now();
    stat.attempts += 1;
    stat.lastExecutedAt = startedAt;

    let timeout: ReturnType<typeof setTimeout> | undefined;
    const providerTimeout = provider.loadLinksTimeoutMs;
    const timeoutMs = providerTimeout && providerTimeout > 0
      ? Math.min(providerTimeout, this.timeoutMs)
      : this.timeoutMs;

    try {
      const healthy = await this.withTimeout(
        provider.health(),
        timeoutMs,
        controller,
        () => new Error(`Provider health check timed out: ${provider.name}`),
      );

      if (!healthy) {
        throw new Error(`Provider health check failed: ${provider.name}`);
      }

      const results: ProviderResult[] = [];
      const identities = new Set<string>();
      const subtitleCallback = (subtitle: ProviderSubtitle): void => {
        if (!controller.signal.aborted) {
          this.onSubtitle?.(subtitle, provider);
        }
      };
      const resultCallback = (result: ProviderResult): void => {
        if (controller.signal.aborted) return;

        const normalized: ProviderResult = {
          ...result,
          provider: result.provider || provider.name,
        };
        const identity = this.resultIdentity(normalized);
        if (!identities.has(identity)) {
          identities.add(identity);
          results.push(normalized);
        }
      };

      const operation = provider.loadLinks(
        movie.data,
        movie.isCasting ?? false,
        subtitleCallback,
        resultCallback,
      );

      timeout = setTimeout(() => {
        controller.abort(new Error(`Provider timed out: ${provider.name}`));
      }, timeoutMs);

      await this.withTimeout(
        operation,
        timeoutMs,
        controller,
        () => new Error(`Provider timed out: ${provider.name}`),
      );

      if (controller.signal.aborted) {
        throw controller.signal.reason instanceof Error
          ? controller.signal.reason
          : new Error(`Provider execution cancelled: ${provider.name}`);
      }

      stat.successes += 1;
      stat.lastError = undefined;
      this.log(`Provider ${provider.name} returned ${results.length} result(s)`);
      return results;
    } catch (error: unknown) {
      stat.failures += 1;
      stat.lastError = this.errorMessage(error);
      this.log(`Provider ${provider.name} failed`, error);
      return [];
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
      const duration = Math.max(0, Date.now() - startedAt);
      stat.lastDurationMs = duration;
      stat.totalDurationMs += duration;
      this.activeControllers.delete(controller);
      this.runningCount = Math.max(0, this.runningCount - 1);
    }
  }

  async executeMany(
    providers: readonly Provider[],
    movie: MovieInfo,
  ): Promise<ProviderResult[]> {
    const orderedProviders = [...providers]
      .filter((provider) => provider.enabled)
      .filter((provider) => this.filter?.(provider, movie) ?? true)
      .sort((left, right) => right.priority - left.priority);

    const results: ProviderResult[] = [];
    for (let offset = 0; offset < orderedProviders.length; offset += this.concurrency) {
      const batch = orderedProviders.slice(offset, offset + this.concurrency);
      const settled = await Promise.allSettled(
        batch.map((provider) => this.executeWithRetry(provider, movie)),
      );

      for (const outcome of settled) {
        if (outcome.status === "fulfilled") {
          results.push(...outcome.value);
        } else {
          this.log("Provider execution failed unexpectedly", outcome.reason);
        }
      }
    }

    return this.mergeResults(results, orderedProviders);
  }

  cancel(): void {
    for (const controller of this.activeControllers) {
      controller.abort(new Error("Provider execution cancelled"));
    }
  }

  setTimeout(ms: number): void {
    this.timeoutMs = this.validPositiveInteger(ms, this.timeoutMs);
  }

  setConcurrency(limit: number): void {
    this.concurrency = this.validPositiveInteger(limit, this.concurrency);
  }

  setRetry(count: number): void {
    this.retryCount = this.validNonNegativeInteger(count, this.retryCount);
  }

  getStats(): ProviderExecutionStat[] {
    return Array.from(this.statistics.values(), (stat) => ({ ...stat })).sort(
      (left, right) => right.totalDurationMs - left.totalDurationMs,
    );
  }

  clearStats(): void {
    this.statistics.clear();
  }

  isRunning(): boolean {
    return this.runningCount > 0;
  }

  private async executeWithRetry(
    provider: Provider,
    movie: MovieInfo,
  ): Promise<ProviderResult[]> {
    for (let attempt = 0; attempt <= this.retryCount; attempt += 1) {
      const results = await this.execute(provider, movie);
      if (results.length > 0 || attempt === this.retryCount) {
        return results;
      }
    }

    return [];
  }

  private async withTimeout<T>(
    promise: Promise<T>,
    timeoutMs: number,
    controller: AbortController,
    timeoutError: () => Error,
  ): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const error = timeoutError();
        controller.abort(error);
        reject(error);
      }, timeoutMs);
    });

    try {
      return await Promise.race([promise, timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private mergeResults(
    results: readonly ProviderResult[],
    providers: readonly Provider[],
  ): ProviderResult[] {
    const priorityByName = new Map<string, number>();
    for (const provider of providers) {
      priorityByName.set(this.normalize(provider.name), provider.priority);
    }

    const unique = new Map<string, ProviderResult>();
    for (const result of results) {
      const identity = this.resultIdentity(result);
      if (!unique.has(identity)) unique.set(identity, result);
    }

    return Array.from(unique.values()).sort((left, right) => {
      const leftPriority = priorityByName.get(this.normalize(left.provider)) ?? 0;
      const rightPriority = priorityByName.get(this.normalize(right.provider)) ?? 0;
      return rightPriority - leftPriority;
    });
  }

  private resultIdentity(result: ProviderResult): string {
    return `${result.url.trim()}\u0000${(result.name ?? "").trim().toLocaleLowerCase()}`;
  }

  private getOrCreateStat(provider: Provider): ProviderExecutionStat {
    const key = this.normalize(provider.name);
    const existing = this.statistics.get(key);
    if (existing) return existing;

    const created: ProviderExecutionStat = {
      provider: provider.name,
      attempts: 0,
      successes: 0,
      failures: 0,
      totalDurationMs: 0,
      lastDurationMs: 0,
    };
    this.statistics.set(key, created);
    return created;
  }

  private validPositiveInteger(value: number | undefined, fallback: number): number {
    return value !== undefined && Number.isFinite(value) && value > 0
      ? Math.floor(value)
      : fallback;
  }

  private validNonNegativeInteger(value: number | undefined, fallback: number): number {
    return value !== undefined && Number.isFinite(value) && value >= 0
      ? Math.floor(value)
      : fallback;
  }

  private normalize(value: string): string {
    return value.trim().toLocaleLowerCase();
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  private log(message: string, error?: unknown): void {
    try {
      this.logger(message, error);
    } catch {
      // Logging must not affect provider execution.
    }
  }
}
