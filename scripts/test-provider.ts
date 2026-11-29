import { NxshaProvider } from "../packages/providers/NxshaProvider";

async function main() {
    const provider = new NxshaProvider();

    const result = await provider.getMovie(271110);

    console.log(result);
}

main().catch(console.error);