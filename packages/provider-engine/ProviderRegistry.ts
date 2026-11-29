import { Provider } from "./Provider";

export class ProviderRegistry {
    private readonly providers: Provider[] = [];

    register(provider: Provider): void {
        this.providers.push(provider);
    }

    getAll(): Provider[] {
        return this.providers;
    }

    getEnabled(): Provider[] {
        return this.providers.filter(p => p.enabled);
    }

    get(name: string): Provider | undefined {
        return this.providers.find(
            p => p.name.toLowerCase() === name.toLowerCase(),
        );
    }
}