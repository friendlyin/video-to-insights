import { getTranscriptBundle } from "@/lib/media-manager";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const fileName = searchParams.get("fileName")?.trim() ?? "";

    if (!fileName) {
      return Response.json(
        { error: "A downloaded video file is required." },
        { status: 400 },
      );
    }

    const result = await getTranscriptBundle(fileName);
    return Response.json(result);
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : "Unable to load the transcript.";

    return Response.json(
      { error: message },
      { status: message === "The transcript is not available yet." ? 404 : 500 },
    );
  }
}

export async function POST() {
  return Response.json(
    { error: "Manual transcript queueing is no longer supported." },
    { status: 410 },
  );
}
