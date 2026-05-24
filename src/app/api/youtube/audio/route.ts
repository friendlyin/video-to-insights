export const runtime = "nodejs";

export async function POST() {
  return Response.json(
    { error: "Manual audio queueing is no longer supported." },
    { status: 410 },
  );
}
