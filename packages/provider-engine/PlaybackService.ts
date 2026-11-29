import { ProviderRegistry } from "./ProviderRegistry";
import { Provider } from "./Provider";
import { ProviderResult } from "./ProviderResult";
import {
    ExtractorDispatcher,
    DispatchableExtractor,
    PlaybackSource,
} from "./ExtractorDispatcher";
import { ExtractorRegistry } from "./ExtractorRegistry";

export interface PlaybackRequest {
    tmdbId: number;
    imdbId?: string;

    mediaType: "movie" | "tv";

    season?: number;
    episode?: number;
}

export class PlaybackService {

    constructor(
        private readonly providers: ProviderRegistry,
        private readonly extractors: ExtractorRegistry<DispatchableExtractor>,
    ) {}

    async load(request: PlaybackRequest): Promise<PlaybackSource[]> {

        const dispatcher = new ExtractorDispatcher(this.extractors);

        const providerResults: ProviderResult[] = [];

        const enabledProviders = this.providers.getEnabled();

        for (const provider of enabledProviders) {

            try {

                let results: ProviderResult[] = [];

                if (request.mediaType === "movie") {

                    results = await provider.getMovie(
                        request.tmdbId,
                    );

                } else {

                    results = await provider.getTv(
                        request.tmdbId,
                        request.season!,
                        request.episode!,
                    );

                }

                providerResults.push(...results);

            } catch (e) {

                console.error(
                    `[Provider] ${provider.name} failed`,
                    e,
                );

            }

        }

        const playbackSources: PlaybackSource[] = [];

        for (const result of providerResults) {

            try {

                const sources =
                    await dispatcher.dispatch(result);

                playbackSources.push(...sources);

            } catch (e) {

                console.error(
                    `[Extractor] ${result.serverName} failed`,
                    e,
                );

            }

        }

        return playbackSources.sort((a, b) =>
            (b.quality ?? 0) - (a.quality ?? 0),
        );

    }

}