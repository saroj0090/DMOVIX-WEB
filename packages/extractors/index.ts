import { ExtractorRegistry } from "@/packages/provider-engine/ExtractorRegistry";

import { VidSrcExtractor } from "./VidSrcExtractor";

export function createExtractorRegistry() {

    const registry =
        new ExtractorRegistry();

    registry.register(
        new VidSrcExtractor(),
    );

    return registry;

}