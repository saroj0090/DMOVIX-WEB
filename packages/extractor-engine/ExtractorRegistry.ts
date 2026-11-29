export interface ExtractorRegistration {
  readonly id: string;
  readonly name: string;
  readonly mainUrl: string;
  readonly supportedHosts: readonly string[];
  priority: number;
  enabled: boolean;
}

export class ExtractorRegistry<
  TExtractor extends ExtractorRegistration = ExtractorRegistration,
> {
  private readonly extractors = new Map<string, TExtractor>();
  private readonly extractorIds = new WeakMap<TExtractor, string>();

  register(extractor: TExtractor): boolean {
    const id = this.normalize(extractor.id);
    if (!id || this.extractors.has(id)) {
      return false;
    }

    this.extractors.set(id, extractor);
    this.extractorIds.set(extractor, id);
    return true;
  }

  unregister(extractorOrId: TExtractor | string): boolean {
    const id = typeof extractorOrId === "string"
      ? this.normalize(extractorOrId)
      : this.extractorIds.get(extractorOrId);

    if (!id) {
      return false;
    }

    const extractor = this.extractors.get(id);
    if (!extractor) {
      return false;
    }

    this.extractors.delete(id);
    this.extractorIds.delete(extractor);
    return true;
  }

  has(extractorOrId: TExtractor | string): boolean {
    if (typeof extractorOrId === "string") {
      return this.extractors.has(this.normalize(extractorOrId));
    }

    const id = this.extractorIds.get(extractorOrId);
    return id !== undefined && this.extractors.get(id) === extractorOrId;
  }

  get(id: string): TExtractor | undefined {
    return this.extractors.get(this.normalize(id));
  }

  find(url: string): TExtractor | undefined {
    return this.findAll(url)[0];
  }

  findAll(url: string): TExtractor[] {
    const hostname = this.extractHostname(url);
    if (!hostname) {
      return [];
    }

    return this.list()
      .filter((extractor) => extractor.enabled)
      .filter((extractor) => extractor.supportedHosts.some((host) =>
        this.hostMatches(hostname, host),
      ));
  }

  getByHostname(hostnameOrUrl: string): TExtractor[] {
    return this.findAll(hostnameOrUrl);
  }

  getEnabled(): TExtractor[] {
    return this.list().filter((extractor) => extractor.enabled);
  }

  getDisabled(): TExtractor[] {
    return this.list().filter((extractor) => !extractor.enabled);
  }

  enable(id: string): boolean {
    const extractor = this.get(id);
    if (!extractor) {
      return false;
    }

    extractor.enabled = true;
    return true;
  }

  disable(id: string): boolean {
    const extractor = this.get(id);
    if (!extractor) {
      return false;
    }

    extractor.enabled = false;
    return true;
  }

  list(): TExtractor[] {
    return Array.from(this.extractors.values()).sort(
      (left, right) => right.priority - left.priority,
    );
  }

  count(): number {
    return this.extractors.size;
  }

  clear(): void {
    this.extractors.clear();
  }

  private hostMatches(hostname: string, declaredHost: string): boolean {
    const host = this.normalizeHostname(declaredHost);
    return host.length > 0 && (hostname === host || hostname.endsWith(`.${host}`));
  }

  private extractHostname(value: string): string | undefined {
    const trimmed = value.trim();
    if (!trimmed) {
      return undefined;
    }

    const match = /^(?:[a-z][a-z\d+.-]*:\/\/)?([^/?#]+)/i.exec(trimmed);
    if (!match) {
      return undefined;
    }

    const authority = match[1];
    const host = authority.slice(authority.lastIndexOf("@") + 1);
    const hostname = host.startsWith("[")
      ? host.slice(0, host.indexOf("]") + 1)
      : host.split(":")[0];

    return hostname ? this.normalizeHostname(hostname) : undefined;
  }

  private normalizeHostname(hostname: string): string {
    return this.normalize(hostname)
      .replace(/^\*\./, "")
      .replace(/\.$/, "");
  }

  private normalize(value: string): string {
    return value.trim().toLowerCase();
  }
}
