export type PlaybackStreamType = "hls" | "dash" | "mp4" | (string & {});

export interface PlaybackSubtitle {
  readonly url: string;
  readonly language: string;
  readonly label?: string;
  readonly format?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface PlaybackAudioTrack {
  readonly url: string;
  readonly language?: string;
  readonly label?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface PlaybackDrmInfo {
  readonly scheme: string;
  readonly licenseUrl?: string;
  readonly licenseHeaders?: Readonly<Record<string, string>>;
  readonly keyIds?: readonly string[];
  readonly initData?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface PlaybackProviderMetadata {
  readonly id: string;
  readonly name: string;
  readonly language?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface PlaybackServerMetadata {
  readonly id?: string;
  readonly name: string;
  readonly host?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface PlaybackSourceInit {
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly referer?: string;
  readonly origin?: string;
  readonly quality?: number;
  readonly streamType: PlaybackStreamType;
  readonly drm?: PlaybackDrmInfo;
  readonly subtitles?: readonly PlaybackSubtitle[];
  readonly audioTracks?: readonly PlaybackAudioTrack[];
  readonly language?: string;
  readonly provider: PlaybackProviderMetadata;
  readonly server: PlaybackServerMetadata;
  readonly title?: string;
  readonly year?: number;
  readonly season?: number;
  readonly episode?: number;
  readonly imdbId?: string;
  readonly tmdbId?: string | number;
  readonly mediaType?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export class PlaybackSource implements PlaybackSourceInit {
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly referer?: string;
  readonly origin?: string;
  readonly quality?: number;
  readonly streamType: PlaybackStreamType;
  readonly drm?: PlaybackDrmInfo;
  readonly subtitles: readonly PlaybackSubtitle[];
  readonly audioTracks: readonly PlaybackAudioTrack[];
  readonly language?: string;
  readonly provider: PlaybackProviderMetadata;
  readonly server: PlaybackServerMetadata;
  readonly title?: string;
  readonly year?: number;
  readonly season?: number;
  readonly episode?: number;
  readonly imdbId?: string;
  readonly tmdbId?: string | number;
  readonly mediaType?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;

  constructor(input: PlaybackSourceInit) {
    if (!input.url.trim()) {
      throw new TypeError("Playback source URL must be a non-empty string");
    }
    if (!input.streamType.trim()) {
      throw new TypeError("Playback source stream type must be a non-empty string");
    }
    if (!input.provider.id.trim() || !input.provider.name.trim()) {
      throw new TypeError("Playback source provider metadata must include an id and name");
    }
    if (!input.server.name.trim()) {
      throw new TypeError("Playback source server metadata must include a name");
    }

    this.url = input.url;
    this.headers = input.headers ? Object.freeze({ ...input.headers }) : undefined;
    this.referer = input.referer;
    this.origin = input.origin;
    this.quality = input.quality;
    this.streamType = input.streamType;
    this.drm = input.drm
      ? Object.freeze({
          ...input.drm,
          licenseHeaders: input.drm.licenseHeaders
            ? Object.freeze({ ...input.drm.licenseHeaders })
            : undefined,
          keyIds: input.drm.keyIds ? Object.freeze([...input.drm.keyIds]) : undefined,
          metadata: input.drm.metadata
            ? Object.freeze({ ...input.drm.metadata })
            : undefined,
        })
      : undefined;
    this.subtitles = Object.freeze(
      (input.subtitles ?? []).map((subtitle) =>
        Object.freeze({
          ...subtitle,
          headers: subtitle.headers ? Object.freeze({ ...subtitle.headers }) : undefined,
          metadata: subtitle.metadata
            ? Object.freeze({ ...subtitle.metadata })
            : undefined,
        }),
      ),
    );
    this.audioTracks = Object.freeze(
      (input.audioTracks ?? []).map((track) =>
        Object.freeze({
          ...track,
          headers: track.headers ? Object.freeze({ ...track.headers }) : undefined,
          metadata: track.metadata ? Object.freeze({ ...track.metadata }) : undefined,
        }),
      ),
    );
    this.language = input.language;
    this.provider = Object.freeze({
      ...input.provider,
      metadata: input.provider.metadata
        ? Object.freeze({ ...input.provider.metadata })
        : undefined,
    });
    this.server = Object.freeze({
      ...input.server,
      metadata: input.server.metadata
        ? Object.freeze({ ...input.server.metadata })
        : undefined,
    });
    this.title = input.title;
    this.year = input.year;
    this.season = input.season;
    this.episode = input.episode;
    this.imdbId = input.imdbId;
    this.tmdbId = input.tmdbId;
    this.mediaType = input.mediaType;
    this.metadata = input.metadata ? Object.freeze({ ...input.metadata }) : undefined;

    Object.freeze(this);
  }
}
