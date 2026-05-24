import { queueAudioExtraction } from "@/lib/media-manager";

export const runtime = "nodejs";

export async function POST(request: Request) {
  try {
    const body = (await request.json()) as { fileName?: unknown };
    const fileName =
      typeof body.fileName === "string" ? body.fileName.trim() : "";

    if (!fileName) {
      return Response.json(
        { error: "A downloaded video file is required." },
        { status: 400 },
      );
    }

    const result = await queueAudioExtraction(fileName);
    return Response.json(result, { status: 202 });
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : "Unable to start audio extraction.";

    return Response.json({ error: message }, { status: 500 });
  }
}
