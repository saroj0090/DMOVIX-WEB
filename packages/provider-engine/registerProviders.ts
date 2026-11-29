import { ProviderRegistry } from "./ProviderRegistry";
import { NxshaProvider } from "../providers/NxshaProvider";

export const providerRegistry = new ProviderRegistry();

providerRegistry.register(new NxshaProvider());