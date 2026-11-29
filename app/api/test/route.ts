import { NextResponse } from "next/server";
import { NxshaProvider } from "@/packages/providers/NxshaProvider";

export async function GET() {
  const provider = new NxshaProvider();

  const result = await provider.getMovie(271110);

  return NextResponse.json(result);
}