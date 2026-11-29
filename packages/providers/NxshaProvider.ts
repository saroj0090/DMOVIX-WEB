import { Provider } from "../provider-engine/Provider";
import { ProviderResult } from "../provider-engine/ProviderResult";

export class NxshaProvider extends Provider {
    readonly id = "nxsha";

    readonly name = "Nxsha";

    readonly mainUrl = "https://nxsha.space";

    priority = 100;

    enabled = true;

    async health(): Promise<boolean> {
        try {
            const res = await fetch(this.mainUrl, {
                method: "HEAD",
            });

            return res.ok;
        } catch {
            return false;
        }
    }

    async getMovie(tmdbId: number): Promise<ProviderResult[]> {
    return [
        {
            providerId: this.id,
            providerName: this.name,
            embedUrl: `https://vidspeed.sbs/embed/movie/${tmdbId}/`,
            tmdbId,
            mediaType: "movie",
        },
    ];
}

    async getTv(
        tmdbId: number,
        season: number,
        episode: number,
    ): Promise<ProviderResult[]> {

        const watchUrl =
            `${this.mainUrl}/watch/tv/${tmdbId}/${season}/${episode}`;

        const response = await fetch(watchUrl, {
            headers: {
                Referer: this.mainUrl,
            },
        });

        if (!response.ok) {
            return [];
        }

        const html = await response.text();

        console.log(html);

        return [];
    }
}