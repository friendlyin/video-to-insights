import {
  deleteProcessingItem,
  pauseProcessingItem,
  resumeProcessingItem,
} from "@/lib/media-manager";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function PATCH(request: Request) {
  try {
    const body = (await request.json()) as { id?: unknown; action?: unknown };
    const id = typeof body.id === "string" ? body.id.trim() : "";
    const action = typeof body.action === "string" ? body.action.trim() : "";

    if (!id) {
      return Response.json({ error: "A video id is required." }, { status: 400 });
    }

    if (action === "pause") {
      await pauseProcessingItem(id);
      return Response.json({ ok: true });
    }

    if (action === "resume") {
      await resumeProcessingItem(id);
      return Response.json({ ok: true });
    }

    return Response.json(
      { error: "The requested action is not supported." },
      { status: 400 },
    );
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : "Unable to update the selected video.";

    return Response.json({ error: message }, { status: 500 });
  }
}

export async function DELETE(request: Request) {
  try {
    const body = (await request.json()) as { id?: unknown };
    const id = typeof body.id === "string" ? body.id.trim() : "";

    if (!id) {
      return Response.json({ error: "A video id is required." }, { status: 400 });
    }

    await deleteProcessingItem(id);
    return Response.json({ ok: true });
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : "Unable to delete the selected video.";

    return Response.json({ error: message }, { status: 500 });
  }
}
