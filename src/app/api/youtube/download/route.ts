import { enqueueDownloads, getMediaLibraryState } from "@/lib/media-manager";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const state = await getMediaLibraryState();
    return Response.json(state);
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : "Unable to load the media library state.";

    return Response.json({ error: message }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    const body = (await request.json()) as { url?: unknown; urls?: unknown };
    const urls = collectUrls(body);

    if (urls.length === 0) {
      return Response.json(
        { error: "At least one YouTube link is required." },
        { status: 400 },
      );
    }

    const result = await enqueueDownloads(urls);
    return Response.json(result, { status: 202 });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Unable to queue the download.";

    return Response.json({ error: message }, { status: 500 });
  }
}

function collectUrls(body: { url?: unknown; urls?: unknown }) {
  const values: string[] = [];

  if (typeof body.url === "string") {
    values.push(body.url);
  }

  if (Array.isArray(body.urls)) {
    values.push(
      ...body.urls.filter((value): value is string => typeof value === "string"),
    );
  }

  return values.map((value) => value.trim()).filter(Boolean);
}
