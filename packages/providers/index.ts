import { ProviderRegistry } from "@/packages/provider-engine/ProviderRegistry";

import { VidSrcProvider } from "./VidSrcProvider";
// import { NxshaProvider } from "./NxshaProvider";

export function createProviderRegistry() {

    const registry = new ProviderRegistry();

    registry.register(
        new VidSrcProvider(),
    );

    // registry.register(
    //     new NxshaProvider(),
    // );

    return registry;

}