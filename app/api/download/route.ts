
export async function GET() {
  try {
    const githubUrl =
      "https://github.com/saroj0090/DoomsplayAndroid/releases/download/v1.2.0/DMOVIX.apk";

    const response = await fetch(githubUrl, {
      redirect: "follow",
      cache: "no-store",
    });

    if (!response.ok || !response.body) {
      return new Response("APK download unavailable", {
        status: 502,
      });
    }

    return new Response(response.body, {
      status: 200,
      headers: {
        "Content-Type": "application/vnd.android.package-archive",
        "Content-Disposition": 'attachment; filename="DMOVIX.apk"',
        "Cache-Control": "private, no-store",
      },
    });
  } catch (error) {
    console.error("Download error:", error);

    return new Response("Download failed", {
      status: 500,
    });
  }
}
