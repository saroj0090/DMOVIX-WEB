import {
  Provider,
  ProviderResult,
  ProviderSubtitle,
} from "../provider-engine/Provider";

export type VidSpeedMediaType = "movie" | "tv";

export interface VidSpeedMediaRequest {
  readonly tmdbId: number;
  readonly mediaType: VidSpeedMediaType;
  readonly season?: number;
  readonly episode?: number;
  readonly title?: string;
  readonly year?: number;
  readonly imdbId?: string;
}

export interface VidSpeedLoadResponse {
  readonly url: string;
  readonly data: string;
  readonly tmdbId: number;
  readonly mediaType: VidSpeedMediaType;
  readonly season?: number;
  readonly episode?: number;
  readonly title?: string;
  readonly year?: number;
  readonly imdbId?: string;
}

export interface VidSpeedProviderResult extends ProviderResult {
  readonly providerId: string;
  readonly providerName: string;
  readonly serverName: string;
  readonly embedUrl: string;
  readonly tmdbId: number;
  readonly mediaType: VidSpeedMediaType;
  readonly season?: number;
  readonly episode?: number;
  readonly title?: string;
  readonly year?: number;
  readonly imdbId?: string;
}

export class VidSpeedProvider extends Provider<never, VidSpeedLoadResponse> {
  override name = "VidSpeed";
  override mainUrl = "https://vidspeed.sbs";
  override lang = "en";
  override priority = 0;
  override enabled = true;

  static readonly providerId = "vidspeed";
  static readonly embedHost = "ww1.vidspeed.sbs";

  override async load(url: string): Promise<VidSpeedLoadResponse | null> {
    const request = this.parseMediaRequest(url);
    if (!request) {
      return null;
    }

    return Object.freeze({
      url: this.buildEmbedUrl(request),
      data: JSON.stringify(request),
      ...request,
    });
  }

  override async loadLinks(
    data: string,
    _isCasting: boolean,
    _subtitleCallback: (subtitle: ProviderSubtitle) => void,
    callback: (server: ProviderResult) => void,
  ): Promise<boolean> {
    const request = this.parseMediaRequest(data);
    if (!request) {
      return false;
    }

    const embedUrl = this.buildEmbedUrl(request);
    const result: VidSpeedProviderResult = Object.freeze({
      provider: this.name,
      name: this.name,
      url: embedUrl,
      providerId: VidSpeedProvider.providerId,
      providerName: this.name,
      serverName: "VidSpeed",
      embedUrl,
      referer: `${this.mainUrl}/`,
      tmdbId: request.tmdbId,
      mediaType: request.mediaType,
      season: request.season,
      episode: request.episode,
      title: request.title,
      year: request.year,
      imdbId: request.imdbId,
    });

    callback(result);
    return true;
  }

  async getMovie(
    tmdbId: number,
    metadata: Omit<VidSpeedMediaRequest, "tmdbId" | "mediaType"> = {},
  ): Promise<VidSpeedProviderResult[]> {
    return [this.createResult({ ...metadata, tmdbId, mediaType: "movie" })];
  }

  async getTv(
    tmdbId: number,
    season: number,
    episode: number,
    metadata: Omit<
      VidSpeedMediaRequest,
      "tmdbId" | "mediaType" | "season" | "episode"
    > = {},
  ): Promise<VidSpeedProviderResult[]> {
    return [
      this.createResult({
        ...metadata,
        tmdbId,
        mediaType: "tv",
        season,
        episode,
      }),
    ];
  }

  private createResult(request: VidSpeedMediaRequest): VidSpeedProviderResult {
    const embedUrl = this.buildEmbedUrl(request);
    return Object.freeze({
      provider: this.name,
      name: this.name,
      url: embedUrl,
      providerId: VidSpeedProvider.providerId,
      providerName: this.name,
      serverName: "VidSpeed",
      embedUrl,
      referer: `${this.mainUrl}/`,
      ...request,
    });
  }

  private buildEmbedUrl(request: VidSpeedMediaRequest): string {
    const path = request.mediaType === "movie"
      ? `/embed/movie/${request.tmdbId}/`
      : `/embed/tv/${request.tmdbId}/${request.season}/${request.episode}/`;
    return `https://${VidSpeedProvider.embedHost}${path}`;
  }

  private parseMediaRequest(value: string): VidSpeedMediaRequest | null {
    const input = value.trim();
    if (!input) {
      return null;
    }

    const parsedJson = this.parseJsonRequest(input);
    if (parsedJson) {
      return parsedJson;
    }

    let tmdbId: number | undefined;
    let mediaType: VidSpeedMediaType = "movie";
    let season: number | undefined;
    let episode: number | undefined;

    if (/^\d+$/.test(input)) {
      tmdbId = this.toPositiveInteger(input);
    } else {
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(input, this.mainUrl);
      } catch {
        return null;
      }

      const queryId = parsedUrl.searchParams.get("tmdb")
        ?? parsedUrl.searchParams.get("tmdb_id")
        ?? parsedUrl.searchParams.get("fstream_watch");
      const queryType = parsedUrl.searchParams.get("type");
      if (queryType?.toLowerCase() === "tv") {
        mediaType = "tv";
      }

      if (queryId) {
        tmdbId = this.toPositiveInteger(queryId);
        season = this.toPositiveInteger(parsedUrl.searchParams.get("season"));
        episode = this.toPositiveInteger(parsedUrl.searchParams.get("episode"));
      } else {
        const match = /\/embed\/(movie|tv)\/(\d+)(?:\/(\d+)\/(\d+))?/i.exec(
          parsedUrl.pathname,
        );
        if (!match) {
          return null;
        }

        mediaType = match[1].toLowerCase() === "tv" ? "tv" : "movie";
        tmdbId = this.toPositiveInteger(match[2]);
        season = this.toPositiveInteger(match[3]);
        episode = this.toPositiveInteger(match[4]);
      }
    }

    if (!tmdbId) {
      return null;
    }
    if (mediaType === "tv" && (!season || !episode)) {
      return null;
    }

    return Object.freeze({
      tmdbId,
      mediaType,
      ...(season === undefined ? {} : { season }),
      ...(episode === undefined ? {} : { episode }),
    });
  }

  private parseJsonRequest(value: string): VidSpeedMediaRequest | null {
    if (!value.startsWith("{")) {
      return null;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      return null;
    }
    if (typeof parsed !== "object" || parsed === null) {
      return null;
    }

    const record = parsed as Record<string, unknown>;
    const tmdbId = this.toPositiveInteger(record.tmdbId ?? record.tmdb_id ?? record.id);
    const rawType = record.mediaType ?? record.media_type ?? record.type;
    const mediaType: VidSpeedMediaType =
      typeof rawType === "string" && rawType.toLowerCase() === "tv" ? "tv" : "movie";
    const season = this.toPositiveInteger(record.season);
    const episode = this.toPositiveInteger(record.episode);
    const year = this.toPositiveInteger(record.year);
    if (!tmdbId || (mediaType === "tv" && (!season || !episode))) {
      return null;
    }

    return Object.freeze({
      tmdbId,
      mediaType,
      ...(season === undefined ? {} : { season }),
      ...(episode === undefined ? {} : { episode }),
      ...(typeof record.title === "string" ? { title: record.title } : {}),
      ...(year === undefined ? {} : { year }),
      ...(typeof record.imdbId === "string" ? { imdbId: record.imdbId } : {}),
    });
  }

  private toPositiveInteger(value: unknown): number | undefined {
    if (typeof value !== "string" && typeof value !== "number") {
      return undefined;
    }
    const parsed = typeof value === "number" ? value : Number(value);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
  }
}
