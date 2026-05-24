"use client";

import { FormEvent, startTransition, useEffect, useState } from "react";

type PipelineStage = "download" | "audio" | "transcript" | "complete";
type PipelineState = "queued" | "running" | "paused" | "completed" | "failed";

type ProcessingItem = {
  id: string;
  url: string;
  displayName: string;
  videoId: string | null;
  createdAt: number;
  updatedAt: number;
  stage: PipelineStage;
  state: PipelineState;
  pauseRequested: boolean;
  fileName?: string;
  filePath?: string;
  sizeBytes?: number;
  modifiedAt?: number;
  audioFileName?: string;
  audioFilePath?: string;
  transcriptFileName?: string;
  transcriptFilePath?: string;
  error?: string;
};

type FailureSummary = {
  id: string;
  kind: "download" | "audio" | "transcript";
  label: string;
  message: string;
  createdAt: number;
};

type DependencyStatus = {
  key: "videoDownloader" | "audioExtractor" | "speechToText";
  label: string;
  ready: boolean;
  detail: string;
};

type MediaLibraryState = {
  dependencies: DependencyStatus[];
  pipelines: ProcessingItem[];
  recentFailures: FailureSummary[];
};

type BannerState = {
  status: "idle" | "loading" | "success" | "error";
  message: string;
};

type TranscriptView = "transcript" | "instruction";

type TranscriptPanelState = {
  status: "idle" | "loading" | "ready" | "error";
  transcript?: string;
  agentInstruction?: string;
  error?: string;
};

const initialBanner: BannerState = {
  status: "idle",
  message: "Add one or more YouTube links to the queue.",
};

export default function Home() {
  const [urlInput, setUrlInput] = useState("");
  const [banner, setBanner] = useState<BannerState>(initialBanner);
  const [libraryState, setLibraryState] = useState<MediaLibraryState>({
    dependencies: [],
    pipelines: [],
    recentFailures: [],
  });
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [videoRequests, setVideoRequests] = useState<Record<string, boolean>>({});
  const [selectedViewById, setSelectedViewById] = useState<
    Record<string, TranscriptView>
  >({});
  const [transcriptPanels, setTranscriptPanels] = useState<
    Record<string, TranscriptPanelState>
  >({});

  useEffect(() => {
    let isCancelled = false;

    async function load() {
      try {
        const nextState = await fetchLibraryState();
        if (isCancelled) {
          return;
        }

        startTransition(() => {
          setLibraryState(nextState);
        });
      } catch (error) {
        if (!isCancelled) {
          setBanner({
            status: "error",
            message:
              error instanceof Error
                ? error.message
                : "Unable to load the current processing state.",
          });
        }
      }
    }

    void load();

    const intervalId = window.setInterval(() => {
      void load();
    }, 3000);

    return () => {
      isCancelled = true;
      window.clearInterval(intervalId);
    };
  }, []);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    const urls = parseUrls(urlInput);
    if (urls.length === 0) {
      setBanner({
        status: "error",
        message: "Enter at least one YouTube link before continuing.",
      });
      return;
    }

    setIsSubmitting(true);
    setBanner({
      status: "loading",
      message: "Adding videos to the processing queue...",
    });

    try {
      const response = await fetch("/api/youtube/download", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ urls }),
      });

      const payload = (await response.json()) as
        | {
            queuedCount?: number;
            skippedUrls?: string[];
            invalidUrls?: string[];
            error?: string;
          }
        | null;

      if (!response.ok) {
        throw new Error(payload?.error ?? "Unable to queue the download.");
      }

      const queuedCount = payload?.queuedCount ?? 0;
      const invalidCount = payload?.invalidUrls?.length ?? 0;
      const skippedCount = payload?.skippedUrls?.length ?? 0;

      setBanner({
        status: queuedCount > 0 ? "success" : "error",
        message: buildQueueMessage(queuedCount, invalidCount, skippedCount),
      });

      if (queuedCount > 0) {
        setUrlInput("");
      }

      await refreshLibraryState();
    } catch (error) {
      setBanner({
        status: "error",
        message:
          error instanceof Error
            ? error.message
            : "The videos could not be queued.",
      });
    } finally {
      setIsSubmitting(false);
    }
  }

  async function handleVideoAction(
    item: ProcessingItem,
    action: "pause" | "resume" | "delete",
  ) {
    setVideoRequests((current) => ({ ...current, [item.id]: true }));
    setBanner({
      status: "loading",
      message:
        action === "pause"
          ? `Pausing ${item.displayName}...`
          : action === "resume"
            ? `Continuing ${item.displayName}...`
            : `Deleting ${item.displayName}...`,
    });

    try {
      const response = await fetch("/api/youtube/videos", {
        method: action === "delete" ? "DELETE" : "PATCH",
        headers: {
          "Content-Type": "application/json",
        },
        body:
          action === "delete"
            ? JSON.stringify({ id: item.id })
            : JSON.stringify({ id: item.id, action }),
      });
      const payload = (await response.json()) as { error?: string } | null;

      if (!response.ok) {
        throw new Error(payload?.error ?? "Unable to update the selected video.");
      }

      if (action === "delete") {
        setSelectedViewById((current) => {
          const next = { ...current };
          delete next[item.id];
          return next;
        });
        setTranscriptPanels((current) => {
          const next = { ...current };
          delete next[item.id];
          return next;
        });
      }

      setBanner({
        status: "success",
        message:
          action === "pause"
            ? `${item.displayName} will pause after the current step.`
            : action === "resume"
              ? `${item.displayName} will continue processing.`
              : `${item.displayName} was removed from the queue.`,
      });

      await refreshLibraryState();
    } catch (error) {
      setBanner({
        status: "error",
        message:
          error instanceof Error
            ? error.message
            : "Unable to update the selected video.",
      });
    } finally {
      setVideoRequests((current) => {
        const next = { ...current };
        delete next[item.id];
        return next;
      });
    }
  }

  async function handleInspectorSelection(
    item: ProcessingItem,
    view: TranscriptView,
  ) {
    setSelectedViewById((current) => ({ ...current, [item.id]: view }));

    if (!item.fileName || transcriptPanels[item.id]?.status === "ready") {
      return;
    }

    if (transcriptPanels[item.id]?.status === "loading") {
      return;
    }

    setTranscriptPanels((current) => ({
      ...current,
      [item.id]: { status: "loading" },
    }));

    try {
      const response = await fetch(
        `/api/youtube/transcript?fileName=${encodeURIComponent(item.fileName)}`,
        {
          cache: "no-store",
        },
      );
      const payload = (await response.json()) as
        | {
            transcript?: string;
            agentInstruction?: string;
            error?: string;
          }
        | null;

      if (!response.ok) {
        throw new Error(payload?.error ?? "Unable to load the transcript.");
      }

      setTranscriptPanels((current) => ({
        ...current,
        [item.id]: {
          status: "ready",
          transcript: payload?.transcript ?? "",
          agentInstruction: payload?.agentInstruction ?? "",
        },
      }));
    } catch (error) {
      setTranscriptPanels((current) => ({
        ...current,
        [item.id]: {
          status: "error",
          error:
            error instanceof Error
              ? error.message
              : "Unable to load the transcript.",
        },
      }));
    }
  }

  async function handleCopy(itemId: string, view: TranscriptView) {
    const panel = transcriptPanels[itemId];
    const text =
      view === "instruction" ? panel?.agentInstruction : panel?.transcript;

    if (!text) {
      return;
    }

    try {
      await navigator.clipboard.writeText(text);
      setBanner({
        status: "success",
        message:
          view === "instruction"
            ? "The instruction for agent was copied."
            : "The transcript was copied.",
      });
    } catch {
      setBanner({
        status: "error",
        message: "Unable to copy to the clipboard.",
      });
    }
  }

  async function refreshLibraryState() {
    const nextState = await fetchLibraryState();
    startTransition(() => {
      setLibraryState(nextState);
    });
  }

  const hasPendingSetup = libraryState.dependencies.some(
    (dependency) => !dependency.ready,
  );

  return (
    <main className="flex min-h-screen justify-center px-6 py-10 sm:px-10">
      <section className="w-full max-w-5xl space-y-6 rounded-[2rem] border border-white/60 bg-[linear-gradient(180deg,rgba(255,253,245,0.98),rgba(239,246,255,0.96))] p-6 shadow-[0_30px_120px_rgba(15,23,42,0.14)] backdrop-blur sm:p-8">
        <header className="space-y-2">
          <p className="text-xs font-semibold uppercase tracking-[0.3em] text-slate-600">
            Video To Insights
          </p>
          <h1 className="text-3xl font-semibold tracking-[-0.04em] text-slate-950 sm:text-4xl">
            Local video processing queue
          </h1>
          <p className="text-sm text-slate-600 sm:text-base">
            Videos move from download to audio extraction to transcription
            automatically. All generated files are saved in{" "}
            <code className="rounded bg-white/75 px-2 py-1 text-xs sm:text-sm">
              downloads/
            </code>
            .
          </p>
        </header>

        <section className="rounded-[1.5rem] border border-slate-900/10 bg-white/85 p-5 shadow-[0_16px_40px_rgba(15,23,42,0.06)]">
          <div className="flex items-center justify-between gap-4">
            <h2 className="text-lg font-semibold text-slate-950">Dependencies</h2>
            <span
              className={`rounded-full px-3 py-1 text-xs font-semibold ${
                hasPendingSetup
                  ? "bg-amber-100 text-amber-800"
                  : "bg-emerald-100 text-emerald-800"
              }`}
            >
              {hasPendingSetup ? "Cold start possible" : "All ready"}
            </span>
          </div>

          <div className="mt-4 space-y-3">
            {libraryState.dependencies.map((dependency) => (
              <div
                key={dependency.key}
                className="flex flex-col gap-2 rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
              >
                <div>
                  <p className="text-sm font-medium text-slate-900">
                    {dependency.label}
                  </p>
                  <p className="text-xs text-slate-500">{dependency.detail}</p>
                </div>
                <span
                  className={`inline-flex w-fit items-center rounded-full px-3 py-1 text-xs font-semibold ${
                    dependency.ready
                      ? "bg-emerald-100 text-emerald-800"
                      : "bg-amber-100 text-amber-800"
                  }`}
                >
                  {dependency.ready ? "Available" : "Missing"}
                </span>
              </div>
            ))}
          </div>

          {hasPendingSetup ? (
            <p className="mt-4 text-xs text-slate-500">
              Missing items are fetched automatically, so the first related job
              takes longer.
            </p>
          ) : null}
        </section>

        <section className="rounded-[1.5rem] border border-slate-900/10 bg-white/85 p-5 shadow-[0_16px_40px_rgba(15,23,42,0.06)]">
          <div className="space-y-1">
            <h2 className="text-lg font-semibold text-slate-950">Add links</h2>
            <p className="text-sm text-slate-600">
              Paste one or many YouTube URLs. New videos can be added while the
              queue is running.
            </p>
          </div>

          <form className="mt-4 space-y-4" onSubmit={handleSubmit}>
            <label
              htmlFor="youtube-urls"
              className="block text-sm font-medium text-slate-700"
            >
              YouTube URLs
            </label>
            <textarea
              id="youtube-urls"
              name="youtube-urls"
              required
              placeholder={
                "https://www.youtube.com/watch?v=...\nhttps://youtu.be/..."
              }
              value={urlInput}
              onChange={(event) => setUrlInput(event.target.value)}
              rows={5}
              className="w-full resize-y rounded-2xl border border-slate-300 bg-white px-4 py-3 text-sm text-slate-950 outline-none transition focus:border-slate-950 focus:ring-4 focus:ring-amber-200"
            />
            <button
              type="submit"
              disabled={isSubmitting}
              className="inline-flex h-11 w-full items-center justify-center rounded-2xl bg-slate-950 px-5 text-sm font-semibold text-white transition hover:bg-slate-800 disabled:cursor-wait disabled:bg-slate-500"
            >
              {isSubmitting ? "Adding..." : "Add to queue"}
            </button>
            <div
              aria-live="polite"
              className={`rounded-2xl px-4 py-3 text-sm ${
                banner.status === "error"
                  ? "bg-rose-50 text-rose-700"
                  : banner.status === "success"
                    ? "bg-emerald-50 text-emerald-700"
                    : "bg-slate-100 text-slate-600"
              }`}
            >
              {banner.message}
            </div>
          </form>
        </section>

        <section className="rounded-[1.5rem] border border-slate-900/10 bg-white/85 p-5 shadow-[0_16px_40px_rgba(15,23,42,0.06)]">
          <div className="flex items-center justify-between gap-4">
            <h2 className="text-lg font-semibold text-slate-950">
              Processing queue
            </h2>
            <span className="rounded-full bg-slate-900 px-3 py-1 text-xs font-semibold text-white">
              {libraryState.pipelines.length}
            </span>
          </div>

          <div className="mt-4 space-y-4">
            {libraryState.pipelines.length > 0 ? (
              libraryState.pipelines.map((item) => {
                const selectedView = selectedViewById[item.id] ?? "transcript";
                const panelState = transcriptPanels[item.id];
                const isBusy = videoRequests[item.id] === true;
                const canPause =
                  item.stage !== "complete" &&
                  item.state !== "failed" &&
                  item.state !== "paused" &&
                  !item.pauseRequested;
                const canResume =
                  item.stage !== "complete" &&
                  item.state !== "failed" &&
                  (item.state === "paused" || item.pauseRequested);
                const isComplete =
                  item.stage === "complete" && item.state === "completed";

                return (
                  <article
                    key={item.id}
                    className="rounded-[1.4rem] border border-slate-200 bg-white p-4 shadow-[0_10px_24px_rgba(15,23,42,0.04)]"
                  >
                    <div className="flex flex-col gap-4">
                      <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
                        <div className="min-w-0 space-y-2">
                          <p className="truncate text-base font-semibold text-slate-950">
                            {item.displayName}
                          </p>
                          {item.url ? (
                            <p className="truncate text-xs text-slate-500">
                              {item.url}
                            </p>
                          ) : null}
                          {item.filePath ? (
                            <p className="text-xs text-slate-500">
                              <code>{item.filePath}</code>
                            </p>
                          ) : null}
                          <p className="text-xs text-slate-500">
                            {buildTimestampLine(item)}
                          </p>
                        </div>

                        <div className="flex flex-col items-start gap-2 lg:items-end">
                          <span
                            className={`inline-flex rounded-full px-3 py-1 text-xs font-semibold ${buildStatusClasses(
                              item,
                            )}`}
                          >
                            {buildStatusLabel(item)}
                          </span>
                          <p className="max-w-sm text-xs text-slate-500 lg:text-right">
                            {buildStatusDetail(item)}
                          </p>
                        </div>
                      </div>

                      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
                        {canPause ? (
                          <button
                            type="button"
                            onClick={() => void handleVideoAction(item, "pause")}
                            disabled={isBusy}
                            className="inline-flex h-10 items-center justify-center rounded-2xl border border-slate-300 bg-white px-4 text-sm font-semibold text-slate-900 transition hover:border-slate-950 hover:bg-slate-50 disabled:cursor-wait disabled:border-slate-200 disabled:text-slate-400"
                          >
                            {isBusy ? "Working..." : "Pause"}
                          </button>
                        ) : null}

                        {canResume ? (
                          <button
                            type="button"
                            onClick={() => void handleVideoAction(item, "resume")}
                            disabled={isBusy}
                            className="inline-flex h-10 items-center justify-center rounded-2xl bg-slate-950 px-4 text-sm font-semibold text-white transition hover:bg-slate-800 disabled:cursor-wait disabled:bg-slate-500"
                          >
                            {isBusy ? "Working..." : "Continue"}
                          </button>
                        ) : null}

                        <button
                          type="button"
                          onClick={() => void handleVideoAction(item, "delete")}
                          disabled={isBusy}
                          className="inline-flex h-10 items-center justify-center rounded-2xl bg-rose-50 px-4 text-sm font-semibold text-rose-700 transition hover:bg-rose-100 disabled:cursor-wait disabled:bg-rose-50 disabled:text-rose-400"
                        >
                          {isBusy ? "Working..." : "Delete"}
                        </button>
                      </div>

                      <div className="grid gap-3 sm:grid-cols-3">
                        <div className="rounded-2xl bg-slate-50 px-4 py-3 text-sm text-slate-600">
                          <p className="text-xs font-semibold uppercase tracking-[0.22em] text-slate-500">
                            Video
                          </p>
                          <p className="mt-2 break-words">
                            {item.filePath
                              ? item.sizeBytes
                                ? `${item.filePath} • ${formatBytes(item.sizeBytes)}`
                                : item.filePath
                              : "Waiting for download."}
                          </p>
                        </div>

                        <div className="rounded-2xl bg-slate-50 px-4 py-3 text-sm text-slate-600">
                          <p className="text-xs font-semibold uppercase tracking-[0.22em] text-slate-500">
                            Audio
                          </p>
                          <p className="mt-2 break-words">
                            {item.audioFilePath
                              ? item.audioFilePath
                              : item.stage === "download" && !item.filePath
                                ? "Available after download."
                                : item.stage === "audio" || item.stage === "transcript" || isComplete
                                  ? "Pending or in progress."
                                  : "Not created yet."}
                          </p>
                        </div>

                        <div className="rounded-2xl bg-slate-50 px-4 py-3 text-sm text-slate-600">
                          <p className="text-xs font-semibold uppercase tracking-[0.22em] text-slate-500">
                            Transcript
                          </p>
                          <p className="mt-2 break-words">
                            {item.transcriptFilePath
                              ? item.transcriptFilePath
                              : isComplete
                                ? "Ready."
                                : item.stage === "transcript"
                                  ? "Pending or in progress."
                                  : "Available after audio extraction."}
                          </p>
                        </div>
                      </div>

                      {item.state === "failed" && item.error ? (
                        <div className="rounded-2xl bg-rose-50 px-4 py-3 text-sm text-rose-700">
                          {item.error}
                        </div>
                      ) : null}

                      {isComplete && item.fileName ? (
                        <div className="rounded-[1.35rem] border border-slate-200 bg-slate-50 p-4">
                          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                            <div className="flex flex-wrap gap-2">
                              <button
                                type="button"
                                onClick={() =>
                                  void handleInspectorSelection(item, "transcript")
                                }
                                className={`inline-flex h-10 items-center justify-center rounded-2xl px-4 text-sm font-semibold transition ${
                                  selectedView === "transcript"
                                    ? "bg-slate-950 text-white"
                                    : "border border-slate-300 bg-white text-slate-900 hover:border-slate-950 hover:bg-slate-50"
                                }`}
                              >
                                Transcript
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  void handleInspectorSelection(item, "instruction")
                                }
                                className={`inline-flex h-10 items-center justify-center rounded-2xl px-4 text-sm font-semibold transition ${
                                  selectedView === "instruction"
                                    ? "bg-slate-950 text-white"
                                    : "border border-slate-300 bg-white text-slate-900 hover:border-slate-950 hover:bg-slate-50"
                                }`}
                              >
                                Instruction for agent
                              </button>
                            </div>

                            {panelState?.status === "ready" ? (
                              <button
                                type="button"
                                onClick={() => void handleCopy(item.id, selectedView)}
                                className="inline-flex h-10 items-center justify-center rounded-2xl border border-slate-300 bg-white px-4 text-sm font-semibold text-slate-900 transition hover:border-slate-950 hover:bg-slate-50"
                              >
                                {selectedView === "instruction"
                                  ? "Copy instruction"
                                  : "Copy transcript"}
                              </button>
                            ) : null}
                          </div>

                          <div className="mt-4 rounded-2xl bg-white px-4 py-4 shadow-[inset_0_0_0_1px_rgba(148,163,184,0.18)]">
                            {panelState?.status === "loading" ? (
                              <p className="text-sm text-slate-500">
                                Loading content...
                              </p>
                            ) : panelState?.status === "error" ? (
                              <p className="text-sm text-rose-700">
                                {panelState.error}
                              </p>
                            ) : panelState?.status === "ready" ? (
                              <pre className="max-h-[28rem] overflow-auto whitespace-pre-wrap break-words text-sm leading-6 text-slate-700">
                                {selectedView === "instruction"
                                  ? panelState.agentInstruction
                                  : panelState.transcript}
                              </pre>
                            ) : (
                              <p className="text-sm text-slate-500">
                                Select a tab to load the content.
                              </p>
                            )}
                          </div>
                        </div>
                      ) : null}
                    </div>
                  </article>
                );
              })
            ) : (
              <div className="rounded-2xl border border-dashed border-slate-300 bg-white px-4 py-8 text-sm text-slate-500">
                No videos are queued yet.
              </div>
            )}
          </div>

          {libraryState.recentFailures.length > 0 ? (
            <div className="mt-6 space-y-3">
              <p className="text-xs font-semibold uppercase tracking-[0.24em] text-rose-600">
                Recent failures
              </p>
              {libraryState.recentFailures.slice(0, 3).map((failure) => (
                <div
                  key={failure.id}
                  className="rounded-2xl bg-rose-50 px-4 py-3 text-sm text-rose-700"
                >
                  <p className="font-medium">
                    {failure.kind === "download"
                      ? "Download failed"
                      : failure.kind === "audio"
                        ? "Audio extraction failed"
                        : "Transcription failed"}
                  </p>
                  <p className="mt-1 break-words">{failure.label}</p>
                  <p className="mt-1 text-xs text-rose-600">{failure.message}</p>
                </div>
              ))}
            </div>
          ) : null}
        </section>
      </section>
    </main>
  );
}

function parseUrls(value: string) {
  return Array.from(
    new Set(
      value
        .split(/[\n\r\t ,]+/)
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  );
}

function buildQueueMessage(
  queuedCount: number,
  invalidCount: number,
  skippedCount: number,
) {
  const parts: string[] = [];

  if (queuedCount > 0) {
    parts.push(
      queuedCount === 1
        ? "1 video added to the queue."
        : `${queuedCount} videos added to the queue.`,
    );
  }

  if (skippedCount > 0) {
    parts.push(
      skippedCount === 1
        ? "1 link was skipped because it is already queued or downloaded."
        : `${skippedCount} links were skipped because they are already queued or downloaded.`,
    );
  }

  if (invalidCount > 0) {
    parts.push(
      invalidCount === 1
        ? "1 link was ignored because it is not a supported YouTube video URL."
        : `${invalidCount} links were ignored because they are not supported YouTube video URLs.`,
    );
  }

  if (parts.length === 0) {
    return "No new videos were added to the queue.";
  }

  return parts.join(" ");
}

function formatBytes(sizeBytes: number) {
  if (sizeBytes < 1024) {
    return `${sizeBytes} B`;
  }

  if (sizeBytes < 1024 * 1024) {
    return `${(sizeBytes / 1024).toFixed(1)} KB`;
  }

  if (sizeBytes < 1024 * 1024 * 1024) {
    return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  return `${(sizeBytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

function formatTimestamp(value: number) {
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(value);
}

function buildTimestampLine(item: ProcessingItem) {
  const parts = [`Added ${formatTimestamp(item.createdAt)}`];

  if (item.modifiedAt) {
    parts.push(`Updated ${formatTimestamp(item.modifiedAt)}`);
  }

  return parts.join(" • ");
}

function buildStatusClasses(item: ProcessingItem) {
  if (item.state === "failed") {
    return "bg-rose-100 text-rose-700";
  }

  if (item.stage === "complete" && item.state === "completed") {
    return "bg-emerald-100 text-emerald-800";
  }

  if (item.state === "paused" || item.pauseRequested) {
    return "bg-amber-100 text-amber-800";
  }

  if (item.state === "running") {
    return "bg-sky-100 text-sky-800";
  }

  return "bg-slate-200 text-slate-700";
}

function buildStatusLabel(item: ProcessingItem) {
  if (item.state === "failed") {
    return item.stage === "download"
      ? "Download failed"
      : item.stage === "audio"
        ? "Audio extraction failed"
        : "Transcription failed";
  }

  if (item.stage === "complete" && item.state === "completed") {
    return "Transcript ready";
  }

  if (item.state === "running") {
    return item.stage === "download"
      ? "Downloading"
      : item.stage === "audio"
        ? "Extracting audio"
        : "Transcribing";
  }

  if (item.state === "paused") {
    return item.stage === "download"
      ? "Paused before download"
      : item.stage === "audio"
        ? "Paused before audio extraction"
        : "Paused before transcription";
  }

  return item.stage === "download"
    ? "Queued for download"
    : item.stage === "audio"
      ? "Queued for audio extraction"
      : "Queued for transcription";
}

function buildStatusDetail(item: ProcessingItem) {
  if (item.state === "failed") {
    return item.error ?? "The current step failed.";
  }

  if (item.stage === "complete" && item.state === "completed") {
    return "The transcript is ready to review or copy into another AI tool.";
  }

  if (item.state === "running" && item.pauseRequested) {
    return "The current step will finish, then the video will wait for Continue.";
  }

  if (item.state === "paused") {
    return "Processing is paused until Continue is clicked.";
  }

  if (item.state === "running") {
    return item.stage === "download"
      ? "The video file is being downloaded now."
      : item.stage === "audio"
        ? "The video file is ready and audio extraction is running."
        : "The audio file is ready and transcription is running.";
  }

  return item.stage === "download"
    ? "Waiting for a download slot."
    : item.stage === "audio"
      ? "Waiting for an audio extraction slot."
      : "Waiting for a transcription slot.";
}

async function fetchLibraryState(): Promise<MediaLibraryState> {
  const response = await fetch("/api/youtube/download", {
    cache: "no-store",
  });
  const payload = (await response.json()) as
    | MediaLibraryState
    | { error?: string }
    | null;

  if (!response.ok) {
    throw new Error(
      payload && "error" in payload
        ? payload.error ?? "Unable to load state."
        : "Unable to load state.",
    );
  }

  return payload as MediaLibraryState;
}
