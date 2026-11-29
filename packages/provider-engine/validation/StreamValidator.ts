import { PlaybackSource } from "../PlaybackSource";

export interface ValidationResult {
  valid: boolean;
  reason?: string;
  source: PlaybackSource;
}

export class StreamValidator {
  async validate(source: PlaybackSource): Promise<ValidationResult> {
    try {
      const response = await fetch(source.url, {
        method: "HEAD",
        headers: source.headers,
      });

      if (!response.ok) {
        return {
          valid: false,
          reason: `HTTP ${response.status}`,
          source,
        };
      }

      const contentType = response.headers.get("content-type") ?? "";

      const playable =
        contentType.includes("mpegurl") ||
        contentType.includes("application/vnd.apple.mpegurl") ||
        contentType.includes("video/mp4") ||
        contentType.includes("dash+xml");

      if (!playable) {
        return {
          valid: false,
          reason: "Unsupported Content-Type",
          source,
        };
      }

      return {
        valid: true,
        source,
      };
    } catch (error) {
      return {
        valid: false,
        reason: error instanceof Error ? error.message : "Unknown Error",
        source,
      };
    }
  }

  async validateMany(
    sources: PlaybackSource[],
  ): Promise<PlaybackSource[]> {
    const validated = await Promise.all(
      sources.map((source) => this.validate(source)),
    );

    return validated
      .filter((result) => result.valid)
      .map((result) => result.source);
  }
}