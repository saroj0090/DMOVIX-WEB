/**
 * Base class for a CloudStream-style content provider.
 *
 * Providers own catalog discovery and page loading. `loadLinks` is the final
 * provider-side step: it reports embed/server URLs and their request metadata;
 * resolving those URLs into playable media belongs to the extractor engine.
 */
export abstract class Provider<TSearchResult = unknown, TLoadResponse = unknown> {
  /** Name shown to users and used for provider lookup. */
  name = "NONE";

  /** Provider's canonical base URL. */
  mainUrl = "NONE";

  /** Optional stored credentials supplied by the host application. */
  storedCredentials: string | null = null;

  /** Whether host configuration may override name, URL, and credentials. */
  canBeOverridden = true;

  /** IETF language tag used by this provider. */
  lang = "en";

  /** Provider capabilities mirrored from CloudStream's MainAPI. */
  readonly instantLinkLoading = false;
  readonly hasChromecastSupport = true;
  readonly hasDownloadSupport = true;
  readonly usesWebView = false;
  readonly hasMainPage = false;
  readonly hasQuickSearch = false;

  /** Per-operation timeout hints in milliseconds. */
  readonly searchTimeoutMs: number | null = null;
  readonly loadTimeoutMs: number | null = null;
  readonly loadLinksTimeoutMs: number | null = null;

  /** Execution ordering metadata consumed by ProviderManager. */
  priority = 0;
  enabled = true;

  /** Time of the last homepage request, in Unix milliseconds. */
  lastHomepageRequest = 0;

  /**
   * Search for catalog entries. CloudStream's paginated overload defaults to
   * the non-paginated search result and marks it as having no next page.
   */
  async search(_query: string, _page = 1): Promise<TSearchResult[] | null> {
    throw new ProviderNotImplementedError(`${this.name}.search`);
  }

  /** Load the detail response for a URL returned by search or a homepage. */
  async load(_url: string): Promise<TLoadResponse | null> {
    throw new ProviderNotImplementedError(`${this.name}.load`);
  }

  /**
   * Find embed/server URLs for the item represented by `data`.
   * Implementations must not resolve an embed URL into a playable stream.
   *
   * The callbacks preserve CloudStream's streaming contract: a provider can
   * emit each server as it is found and emit subtitles independently.
   */
  async loadLinks(
    _data: string,
    _isCasting: boolean,
    _subtitleCallback: (subtitle: ProviderSubtitle) => void,
    _callback: (server: ProviderResult) => void,
  ): Promise<boolean> {
    throw new ProviderNotImplementedError(`${this.name}.loadLinks`);
  }

  /** Optional provider health probe used by the provider manager. */
  async health(): Promise<boolean> {
    return true;
  }

  /** Resolve relative provider URLs using CloudStream's `fixUrl` behavior. */
  fixUrl(url: string): string {
    if (url.startsWith("http") || url.startsWith('{"') || url.startsWith("[")) {
      return url;
    }
    if (url.length === 0) return "";
    if (url.startsWith("//")) return `https:${url}`;
    if (url.startsWith("/")) return `${this.mainUrl}${url}`;
    return `${this.mainUrl}/${url}`;
  }

  fixUrlNull(url: string | null | undefined): string | null {
    return url ? this.fixUrl(url) : null;
  }
}

/** Minimal subtitle metadata emitted while a provider collects its links. */
export interface ProviderSubtitle {
  url: string;
  lang: string;
  label?: string;
  headers?: Readonly<Record<string, string>>;
}

/** Provider-side embed/server information passed to ExtractorDispatcher. */
export interface ProviderResult {
  url: string;
  name: string;
  provider: string;
  headers?: Readonly<Record<string, string>>;
  referer?: string;
  quality?: number;
  type?: string;
  data?: string;
}

export class ProviderNotImplementedError extends Error {
  constructor(method: string) {
    super(`Provider method is not implemented: ${method}`);
    this.name = "ProviderNotImplementedError";
  }
}
