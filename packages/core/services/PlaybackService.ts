import { ProviderRegistry } from "@/packages/provider-engine/ProviderRegistry";
import { ExtractorDispatcher } from "@/packages/provider-engine/ExtractorDispatcher";
import { StreamValidator } from "@/packages/provider-engine/validation/StreamValidator";
import { StreamRanker } from "@/packages/provider-engine/ranking/StreamRanker";

import type { PlaybackSource } from "@/packages/provider-engine/PlaybackSource";
import type { ProviderResult } from "@/packages/provider-engine/ProviderResult";

export class PlaybackService {
  constructor(
    private readonly providers: ProviderRegistry,
    private readonly dispatcher: ExtractorDispatcher,
  ) {}

  async getMovie(tmdbId: number): Promise<PlaybackSource[]> {
    const provider = this.providers.getEnabled()[0];

    if (!provider) {
      throw new Error("No enabled provider found.");
    }

    const results: ProviderResult[] = await provider.getMovie(tmdbId);

    return this.resolve(results);
  }

  async getEpisode(
    tmdbId: number,
    season: number,
    episode: number,
  ): Promise<PlaybackSource[]> {
    const provider = this.providers.getEnabled()[0];

    if (!provider) {
      throw new Error("No enabled provider found.");
    }

    const results: ProviderResult[] =
      await provider.getTv(tmdbId, season, episode);

    return this.resolve(results);
  }

  private async resolve(
    results: ProviderResult[],
  ): Promise<PlaybackSource[]> {
    let streams: PlaybackSource[] = [];

    for (const result of results) {
      const extracted = await this.dispatcher.dispatch(result);

      if (extracted.length > 0) {
        streams.push(...extracted);
      }
    }

    const validator = new StreamValidator();
    streams = await validator.validateMany(streams);

    const ranker = new StreamRanker();
    streams = ranker.rank(streams);

    return streams;
  }
}