import type {
  PlaybackSource,
  ProviderResult,
} from "../extractor-engine/ExtractorDispatcher";

interface VidSpeedPageConfig {
  readonly restUrl?: string;
  readonly nonce?: string;
}

interface VidSpeedPlayerSettings {
  readonly streamTok?: string;
  readonly tokIssued?: string | number;
  readonly urlKey?: string;
}

interface VidSpeedTokenResponse {
  readonly tok?: string;
  readonly urlKey?: string;
  readonly nonce?: string;
  readonly issued?: number;
}

interface VidSpeedDirectResponse {
  readonly url?: string;
  readonly subs?: readonly Readonly<Record<string, unknown>>[];
}

interface VidSpeedStreamResponse {
  readonly hls_url?: string;
  readonly mirrors?: readonly string[];
  readonly labels?: readonly string[];
  readonly subtitles?: readonly Readonly<Record<string, unknown>>[];
  readonly error?: boolean | string;
}

interface SessionTokens {
  token: string;
  urlKey: string;
  nonce: string;
  issuedAt: number;
}

interface HlsTracks {
  readonly audioTracks: readonly Readonly<Record<string, unknown>>[];
  readonly subtitles: readonly Readonly<Record<string, unknown>>[];
  readonly quality?: number;
}

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";

export class VidSpeedExtractor {
  readonly id = "vidspeed";
  readonly name = "VidSpeed";
  readonly mainUrl = "https://vidspeed.sbs";
  readonly supportedHosts = ["vidspeed.sbs", "ww1.vidspeed.sbs"] as const;
  priority = 0;
  enabled = true;

  canHandle(url: string): boolean {
    const hostname = this.hostname(url);
    return hostname !== undefined && this.supportedHosts.some(
      (host) => hostname === host || hostname.endsWith(`.${host}`),
    );
  }

  async health(): Promise<boolean> {
    return this.enabled && this.supportedHosts.length > 0;
  }

  async extract(
    providerResult: ProviderResult,
    signal?: AbortSignal,
  ): Promise<PlaybackSource[]> {
    const embedUrl = providerResult.embedUrl.trim();
    if (!this.canHandle(embedUrl)) {
      return [];
    }

    const page = await this.fetchPage(embedUrl, signal);
    const pageUrl = page.url || embedUrl;
    const html = await page.text();
    const pageConfig = this.readAssignment<VidSpeedPageConfig>(html, "FSTREAM");
    const playerSettings = this.readAssignment<VidSpeedPlayerSettings>(
      html,
      "FSTREAM_PLAYER_SETTINGS",
    );
    const restUrl = this.resolveRestUrl(pageConfig.restUrl, pageUrl);
    const tokens = this.readTokens(pageConfig, playerSettings);

    if (this.isStale(tokens.issuedAt)) {
      await this.refreshTokens(restUrl, pageUrl, tokens, signal);
    }

    try {
      const direct = await this.requestJson<VidSpeedDirectResponse>(
        restUrl,
        "cxd",
        "src",
        "stream",
        pageUrl,
        tokens,
        signal,
      );
      const directUrl = this.resolveMediaUrl(direct.url, restUrl);
      if (directUrl) {
        const tracks = await this.readHlsTracks(directUrl, pageUrl, signal);
        return [
          this.createSource(
            providerResult,
            directUrl,
            pageUrl,
            "Robin HD",
            tracks,
          ),
        ];
      }
    } catch (error: unknown) {
      if (signal?.aborted) {
        throw error;
      }
    }

    const stream = await this.requestJson<VidSpeedStreamResponse>(
      restUrl,
      "stream",
      undefined,
      undefined,
      pageUrl,
      tokens,
      signal,
    );
    if (stream.error || !stream.hls_url) {
      return [];
    }

    const encryptedUrls = [stream.hls_url, ...(stream.mirrors ?? [])];
    const labels = stream.labels ?? [];
    const sources: PlaybackSource[] = [];
    const seen = new Set<string>();

    encryptedUrls.forEach((encryptedUrl, index) => {
      const url = this.decryptUrl(encryptedUrl, tokens.urlKey);
      const resolvedUrl = this.resolveMediaUrl(url, restUrl);
      if (!resolvedUrl || seen.has(resolvedUrl)) {
        return;
      }
      seen.add(resolvedUrl);
      sources.push(
        this.createSource(
          providerResult,
          resolvedUrl,
          pageUrl,
          labels[index] ?? `VidSpeed server ${index + 1}`,
          stream.subtitles,
        ),
      );
    });

    return sources;
  }

  private async fetchPage(url: string, signal?: AbortSignal): Promise<Response> {
    const response = await fetch(url, {
      method: "GET",
      redirect: "follow",
      signal,
      headers: {
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "User-Agent": USER_AGENT,
      },
    });
    if (!response.ok) {
      if (response.status === 403 || response.status === 503) {
        throw new Error(
          "VidSpeed denied the browserless request; Cloudflare clearance is required",
        );
      }
      throw new Error(`VidSpeed embed request failed with HTTP ${response.status}`);
    }
    return response;
  }

  private async requestJson<T>(
    restUrl: string,
    route: string,
    queryName: string | undefined,
    queryValue: string | undefined,
    referer: string,
    tokens: SessionTokens,
    signal?: AbortSignal,
  ): Promise<T> {
    const request = async (): Promise<Response> => {
      const endpoint = new URL(route, restUrl);
      endpoint.searchParams.set("tok", tokens.token);
      if (queryName && queryValue !== undefined) {
        endpoint.searchParams.set(queryName, queryValue);
      }

      return fetch(endpoint, {
        method: "GET",
        cache: "no-store",
        redirect: "follow",
        signal,
        headers: {
          Accept: "application/json, text/plain, */*",
          Referer: referer,
          "User-Agent": USER_AGENT,
          "X-WP-Nonce": tokens.nonce,
        },
      });
    };

    let response = await request();
    if (response.status === 401 || response.status === 403) {
      try {
        await this.refreshTokens(restUrl, referer, tokens, signal);
      } catch {
        throw new Error(
          "VidSpeed REST request requires a valid Cloudflare clearance cookie",
        );
      }
      response = await request();
    }
    if (!response.ok) {
      throw new Error(`VidSpeed ${route} request failed with HTTP ${response.status}`);
    }

    return response.json() as Promise<T>;
  }

  private async refreshTokens(
    restUrl: string,
    referer: string,
    tokens: SessionTokens,
    signal?: AbortSignal,
  ): Promise<void> {
    const endpoint = new URL("tok-refresh", restUrl);
    endpoint.searchParams.set("tok", tokens.token);

    const response = await fetch(url, {
    headers: {
        Accept: "application/json, text/plain, */*",
        Referer: referer,
        "User-Agent": USER_AGENT,
        "X-WP-Nonce": tokens.nonce,
    },
});
    if (!response.ok) {
      throw new Error(`VidSpeed token refresh failed with HTTP ${response.status}`);
    }

    const refreshed = await response.json() as VidSpeedTokenResponse;
    if (!refreshed.tok || !refreshed.urlKey) {
      throw new Error("VidSpeed token refresh returned incomplete token data");
    }

    tokens.token = refreshed.tok;
    tokens.urlKey = refreshed.urlKey;
    tokens.nonce = refreshed.nonce ?? tokens.nonce;
    tokens.issuedAt = refreshed.issued ?? Math.floor(Date.now() / 1000);
  }

  private readTokens(
    pageConfig: VidSpeedPageConfig,
    settings: VidSpeedPlayerSettings,
  ): SessionTokens {
    const token = settings.streamTok;
    const urlKey = settings.urlKey;
    const nonce = pageConfig.nonce;
    if (!token || !urlKey || !nonce) {
      throw new Error("VidSpeed embed page did not provide player tokens");
    }

    const parsedIssuedAt = Number(settings.tokIssued);
    return {
      token,
      urlKey,
      nonce,
      issuedAt: Number.isFinite(parsedIssuedAt) ? parsedIssuedAt : 0,
    };
  }

  private readAssignment<T>(html: string, variable: string): T {
    const escapedVariable = variable.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const expression = new RegExp(
      `(?:window\\.)?${escapedVariable}\\s*=\\s*(\\{[\\s\\S]*?\\})\\s*;`,
    );
    const match = expression.exec(html);
    if (!match) {
      throw new Error(`VidSpeed embed page is missing ${variable}`);
    }

    try {
      return JSON.parse(match[1]) as T;
    } catch {
      throw new Error(`VidSpeed embed page contains invalid ${variable} data`);
    }
  }

  private resolveRestUrl(configuredRestUrl: string | undefined, pageUrl: string): string {
    const base = configuredRestUrl || new URL("/wp-json/fstream/v1/", pageUrl).toString();
    return new URL(base, pageUrl).toString().replace(/\/?$/, "/");
  }

  private resolveMediaUrl(value: string | undefined, baseUrl: string): string | undefined {
    if (!value?.trim()) {
      return undefined;
    }

    try {
      const url = new URL(value, baseUrl);
      return url.protocol === "https:" || url.protocol === "http:"
        ? url.toString()
        : undefined;
    } catch {
      return undefined;
    }
  }

  private isStale(issuedAt: number): boolean {
    return issuedAt > 0 && Date.now() / 1000 - issuedAt > 1_200;
  }

  private decryptUrl(value: string, urlKey: string): string {
    if (!value.startsWith("enc:")) {
      return value;
    }

    const key = this.hexToBytes(urlKey);
    if (key.length === 0) {
      throw new Error("VidSpeed URL decryption key is invalid");
    }

    const encoded = value.slice(4).replace(/-/g, "+").replace(/_/g, "/");
    const encrypted = this.decodeBase64(encoded);
    const decoded = encrypted.map((byte, index) => byte ^ key[index % key.length]);
    return new TextDecoder().decode(decoded);
  }

  private hexToBytes(value: string): Uint8Array {
    if (!/^(?:[\da-f]{2})+$/i.test(value)) {
      return new Uint8Array();
    }

    const bytes = new Uint8Array(value.length / 2);
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
    }
    return bytes;
  }

  private decodeBase64(value: string): Uint8Array {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const input = value.replace(/=+$/, "");
    const output: number[] = [];
    let buffer = 0;
    let bits = 0;

    for (const character of input) {
      const digit = alphabet.indexOf(character);
      if (digit < 0) {
        throw new Error("VidSpeed returned an invalid encoded media URL");
      }
      buffer = (buffer << 6) | digit;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        output.push((buffer >> bits) & 0xff);
      }
    }

    return Uint8Array.from(output);
  }

  private createSource(
    providerResult: ProviderResult,
    url: string,
    referer: string,
    serverName: string,
    subtitles: readonly Readonly<Record<string, unknown>>[] = [],
    tracks?: HlsTracks,
  ): PlaybackSource {
    const providerId = providerResult.providerId;
    const providerName = providerResult.providerName;
    const serverHost = this.hostname(url);

    return Object.freeze({
      url,
      headers: Object.freeze({
        Referer: referer,
        Origin: new URL(referer).origin,
        "User-Agent": USER_AGENT,
      }),
      referer,
      origin: new URL(referer).origin,
      quality: tracks?.quality ?? this.qualityFromLabel(serverName),
      streamType: "hls",
      audioTracks: tracks?.audioTracks ?? Object.freeze([]),
      subtitles: tracks?.subtitles.length ? tracks.subtitles : Object.freeze([...subtitles]),
      language: providerResult.language,
      providerId,
      providerName,
      serverName,
      season: providerResult.season,
      episode: providerResult.episode,
      imdbId: providerResult.imdbId,
      tmdbId: providerResult.tmdbId,
      mediaType: providerResult.mediaType,
      title: providerResult.title,
      year: providerResult.year,
      metadata: Object.freeze({
        provider: Object.freeze({ id: providerId, name: providerName }),
        server: Object.freeze({ name: serverName, host: serverHost }),
      }),
    });
  }

  private async readHlsTracks(
    manifestUrl: string,
    referer: string,
    signal?: AbortSignal,
  ): Promise<HlsTracks> {
    try {
      const response = await fetch(manifestUrl, {
        method: "GET",
        cache: "no-store",
        redirect: "follow",
        signal,
        headers: {
          Accept: "application/vnd.apple.mpegurl,application/x-mpegURL,*/*;q=0.8",
          Referer: referer,
          "User-Agent": USER_AGENT,
        },
      });
      if (!response.ok) {
        return { audioTracks: [], subtitles: [] };
      }

      const manifest = await response.text();
      const audioTracks: Readonly<Record<string, unknown>>[] = [];
      const subtitles: Readonly<Record<string, unknown>>[] = [];
      let quality: number | undefined;

      for (const line of manifest.split(/\r?\n/)) {
        if (line.startsWith("#EXT-X-MEDIA:")) {
          const attributes = this.parseHlsAttributes(line.slice("#EXT-X-MEDIA:".length));
          const uri = attributes.URI;
          const type = attributes.TYPE;
          if (!uri || !type) continue;

          const track = Object.freeze({
            url: new URL(uri, manifestUrl).toString(),
            language: attributes.LANGUAGE ?? "und",
            label: attributes.NAME ?? attributes.LANGUAGE ?? type,
            headers: Object.freeze({ Referer: referer, "User-Agent": USER_AGENT }),
          });
          if (type === "AUDIO") audioTracks.push(track);
          if (type === "SUBTITLES") {
            subtitles.push(Object.freeze({ ...track, format: "m3u8" }));
          }
        } else if (line.startsWith("#EXT-X-STREAM-INF:")) {
          const attributes = this.parseHlsAttributes(line.slice("#EXT-X-STREAM-INF:".length));
          const resolution = /\d+x(\d+)/i.exec(attributes.RESOLUTION ?? "");
          if (resolution) {
            const height = Number(resolution[1]);
            quality = quality === undefined ? height : Math.max(quality, height);
          }
        }
      }

      return {
        audioTracks: Object.freeze(audioTracks),
        subtitles: Object.freeze(subtitles),
        quality,
      };
    } catch {
      return { audioTracks: [], subtitles: [] };
    }
  }

  private parseHlsAttributes(value: string): Record<string, string> {
    const attributes: Record<string, string> = {};
    const pattern = /([A-Z0-9-]+)=("([^"]*)"|([^,]*))/g;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(value)) !== null) {
      attributes[match[1]] = match[3] ?? match[4] ?? "";
    }
    return attributes;
  }

  private qualityFromLabel(label: string): number | undefined {
    const match = /(2160|1080|720|480|360)\s*p?/i.exec(label);
    if (match) {
      return Number(match[1]);
    }
    return /\b4k\b/i.test(label) ? 2160 : undefined;
  }

  private hostname(value: string): string | undefined {
    try {
      return new URL(value).hostname.toLowerCase();
    } catch {
      return undefined;
    }
  }
}
