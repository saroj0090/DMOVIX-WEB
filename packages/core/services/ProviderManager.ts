import { ProviderRegistry } from "@/packages/provider-engine/ProviderRegistry";
import { ExtractorRegistry } from "@/packages/provider-engine/ExtractorRegistry";
import { ExtractorDispatcher } from "@/packages/provider-engine/ExtractorDispatcher";

import { NxshaProvider } from "@/packages/provider-engine/providers/NxshaProvider";
import { NxshaExtractor } from "@/packages/provider-engine/extractors/NxshaExtractor";

export const providerRegistry = new ProviderRegistry();
providerRegistry.register(new NxshaProvider());

export const extractorRegistry = new ExtractorRegistry();
extractorRegistry.register(new NxshaExtractor());

export const extractorDispatcher = new ExtractorDispatcher(
  extractorRegistry,
);