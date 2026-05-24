"use client";

import { FormEvent, startTransition, useEffect, useState } from "react";

type ActiveDownload = {
  id: string;
  url: string;
  status: "queued" | "downloading";
  createdAt: number;
  startedAt?: number;
};

type VideoRecord = {
  fileName: string;
  filePath: string;
  displayName: string;
  videoId: string | null;
  sizeBytes: number;
  modifiedAt: number;
  audioStatus: "missing" | "queued" | "extracting" | "available" | "failed";
  audioFileName?: string;
  audioFilePath?: string;
  audioError?: string;
  transcriptStatus:
    | "missing"
    | "queued"
    | "transcribing"
    | "available"
    | "failed";
  transcriptFileName?: string;
  transcriptFilePath?: string;
  transcriptError?: string;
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
  activeDownloads: ActiveDownload[];
  videos: VideoRecord[];
  recentFailures: FailureSummary[];
};

type BannerState = {
  status: "idle" | "loading" | "success" | "error";
  message: string;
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
    activeDownloads: [],
    videos: [],
    recentFailures: [],
  });
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [audioRequests, setAudioRequests] = useState<Record<string, boolean>>({});
  const [transcriptRequests, setTranscriptRequests] = useState<
    Record<string, boolean>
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
                : "Unable to load the current download state.",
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
      message: "Queueing video downloads...",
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

      const nextState = await fetchLibraryState();
      startTransition(() => {
        setLibraryState(nextState);
      });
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

  async function handleAudioExtraction(fileName: string) {
    setAudioRequests((current) => ({ ...current, [fileName]: true }));
    setBanner({
      status: "loading",
      message: `Queueing audio extraction for ${fileName}...`,
    });

    try {
      const response = await fetch("/api/youtube/audio", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ fileName }),
      });
      const payload = (await response.json()) as
        | { status?: string; error?: string }
        | null;

      if (!response.ok) {
        throw new Error(payload?.error ?? "Unable to start audio extraction.");
      }

      setBanner({
        status: "success",
        message:
          payload?.status === "available"
            ? `Audio already exists for ${fileName}.`
            : `Audio extraction queued for ${fileName}.`,
      });
      const nextState = await fetchLibraryState();
      startTransition(() => {
        setLibraryState(nextState);
      });
    } catch (error) {
      setBanner({
        status: "error",
        message:
          error instanceof Error
            ? error.message
            : "Unable to start audio extraction.",
      });
    } finally {
      setAudioRequests((current) => {
        const next = { ...current };
        delete next[fileName];
        return next;
      });
    }
  }

  async function handleTranscriptGeneration(fileName: string) {
    setTranscriptRequests((current) => ({ ...current, [fileName]: true }));
    setBanner({
      status: "loading",
      message: `Queueing transcription for ${fileName}...`,
    });

    try {
      const response = await fetch("/api/youtube/transcript", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ fileName }),
      });
      const payload = (await response.json()) as
        | { status?: string; error?: string }
        | null;

      if (!response.ok) {
        throw new Error(payload?.error ?? "Unable to start transcription.");
      }

      setBanner({
        status: "success",
        message:
          payload?.status === "available"
            ? `Transcript already exists for ${fileName}.`
            : `Transcription queued for ${fileName}.`,
      });
      const nextState = await fetchLibraryState();
      startTransition(() => {
        setLibraryState(nextState);
      });
    } catch (error) {
      setBanner({
        status: "error",
        message:
          error instanceof Error
            ? error.message
            : "Unable to start transcription.",
      });
    } finally {
      setTranscriptRequests((current) => {
        const next = { ...current };
        delete next[fileName];
        return next;
      });
    }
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
            Imports, audio tracks, and transcripts are saved in{" "}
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
              Paste one or many YouTube URLs. New items can be added while the queue
              is running.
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
              Active downloads
            </h2>
            <span className="rounded-full bg-slate-900 px-3 py-1 text-xs font-semibold text-white">
              {libraryState.activeDownloads.length}
            </span>
          </div>

          <div className="mt-4 space-y-3">
            {libraryState.activeDownloads.length > 0 ? (
              libraryState.activeDownloads.map((download) => (
                <article
                  key={download.id}
                  className="rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3"
                >
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium text-slate-900">
                        {download.url}
                      </p>
                      <p className="mt-1 text-xs text-slate-500">
                        Added {formatTimestamp(download.createdAt)}
                      </p>
                    </div>
                    <span
                      className={`inline-flex w-fit rounded-full px-3 py-1 text-xs font-semibold ${
                        download.status === "downloading"
                          ? "bg-amber-100 text-amber-800"
                          : "bg-slate-200 text-slate-700"
                      }`}
                    >
                      {download.status === "downloading" ? "Downloading" : "Queued"}
                    </span>
                  </div>
                </article>
              ))
            ) : (
              <div className="rounded-2xl border border-dashed border-slate-300 bg-white px-4 py-8 text-sm text-slate-500">
                No downloads in progress.
              </div>
            )}
          </div>

          {libraryState.recentFailures.length > 0 ? (
            <div className="mt-4 space-y-3">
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

        <section className="rounded-[1.5rem] border border-slate-900/10 bg-white/85 p-5 shadow-[0_16px_40px_rgba(15,23,42,0.06)]">
          <div className="flex items-center justify-between gap-4">
            <h2 className="text-lg font-semibold text-slate-950">
              Downloaded videos
            </h2>
            <span className="rounded-full bg-white px-3 py-1 text-xs font-semibold text-slate-700 shadow-sm">
              {libraryState.videos.length}
            </span>
          </div>

          <div className="mt-4 space-y-3">
            {libraryState.videos.length > 0 ? (
              libraryState.videos.map((video) => (
                <article
                  key={video.fileName}
                  className="rounded-[1.4rem] border border-slate-200 bg-white p-4 shadow-[0_10px_24px_rgba(15,23,42,0.04)]"
                >
                  <div className="flex flex-col gap-4">
                    <div className="space-y-2">
                      <p className="truncate text-base font-semibold text-slate-950">
                        {video.displayName}
                      </p>
                      <p className="text-xs text-slate-500">
                        <code>{video.filePath}</code>
                      </p>
                      <p className="text-xs text-slate-500">
                        {formatBytes(video.sizeBytes)} • Updated{" "}
                        {formatTimestamp(video.modifiedAt)}
                      </p>
                    </div>

                    <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
                      {video.audioStatus === "missing" ? (
                        <button
                          type="button"
                          onClick={() => void handleAudioExtraction(video.fileName)}
                          disabled={audioRequests[video.fileName] === true}
                          className="inline-flex h-10 items-center justify-center rounded-2xl bg-slate-950 px-4 text-sm font-semibold text-white transition hover:bg-slate-800 disabled:cursor-wait disabled:bg-slate-500"
                        >
                          {audioRequests[video.fileName] ? "Queueing..." : "Extract audio"}
                        </button>
                      ) : (
                        <span
                          className={`inline-flex h-10 items-center justify-center rounded-2xl px-4 text-xs font-semibold ${
                            video.audioStatus === "available"
                              ? "bg-emerald-100 text-emerald-800"
                              : video.audioStatus === "queued"
                                ? "bg-slate-200 text-slate-700"
                                : video.audioStatus === "extracting"
                                  ? "bg-amber-100 text-amber-800"
                                  : "bg-rose-100 text-rose-700"
                          }`}
                        >
                          {video.audioStatus === "available"
                            ? "Audio ready"
                            : video.audioStatus === "queued"
                              ? "Audio queued"
                              : video.audioStatus === "extracting"
                                ? "Extracting audio"
                                : "Audio failed"}
                        </span>
                      )}

                      {video.audioStatus === "available" &&
                      video.transcriptStatus === "missing" ? (
                        <button
                          type="button"
                          onClick={() => void handleTranscriptGeneration(video.fileName)}
                          disabled={transcriptRequests[video.fileName] === true}
                          className="inline-flex h-10 items-center justify-center rounded-2xl border border-slate-300 bg-white px-4 text-sm font-semibold text-slate-900 transition hover:border-slate-950 hover:bg-slate-50 disabled:cursor-wait disabled:border-slate-200 disabled:text-slate-400"
                        >
                          {transcriptRequests[video.fileName]
                            ? "Queueing..."
                            : "Transcribe audio"}
                        </button>
                      ) : (
                        <span
                          className={`inline-flex h-10 items-center justify-center rounded-2xl px-4 text-xs font-semibold ${
                            video.audioStatus !== "available"
                              ? "bg-slate-100 text-slate-500"
                              : video.transcriptStatus === "available"
                                ? "bg-emerald-100 text-emerald-800"
                                : video.transcriptStatus === "queued"
                                  ? "bg-slate-200 text-slate-700"
                                  : video.transcriptStatus === "transcribing"
                                    ? "bg-amber-100 text-amber-800"
                                    : video.transcriptStatus === "failed"
                                      ? "bg-rose-100 text-rose-700"
                                      : "bg-slate-100 text-slate-500"
                          }`}
                        >
                          {video.audioStatus !== "available"
                            ? "Waiting for audio"
                            : video.transcriptStatus === "available"
                              ? "Transcript ready"
                              : video.transcriptStatus === "queued"
                                ? "Transcript queued"
                                : video.transcriptStatus === "transcribing"
                                  ? "Transcribing"
                                  : video.transcriptStatus === "failed"
                                    ? "Transcript failed"
                                    : "Transcript missing"}
                        </span>
                      )}
                    </div>

                    <div className="grid gap-3 sm:grid-cols-2">
                      <div className="rounded-2xl bg-slate-50 px-4 py-3 text-sm text-slate-600">
                        <p className="text-xs font-semibold uppercase tracking-[0.22em] text-slate-500">
                          Audio
                        </p>
                        <p className="mt-2">
                          {describeAudioState(video)}
                        </p>
                      </div>

                      <div className="rounded-2xl bg-slate-50 px-4 py-3 text-sm text-slate-600">
                        <p className="text-xs font-semibold uppercase tracking-[0.22em] text-slate-500">
                          Transcript
                        </p>
                        <p className="mt-2">
                          {describeTranscriptState(video)}
                        </p>
                      </div>
                    </div>
                  </div>
                </article>
              ))
            ) : (
              <div className="rounded-2xl border border-dashed border-slate-300 bg-white px-4 py-8 text-sm text-slate-500">
                Downloaded videos appear here.
              </div>
            )}
          </div>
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
      queuedCount === 1 ? "1 video added to the queue." : `${queuedCount} videos added to the queue.`,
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

function describeAudioState(video: VideoRecord) {
  if (video.audioStatus === "available") {
    return `Saved to ${video.audioFilePath ?? video.audioFileName}.`;
  }

  if (video.audioStatus === "failed") {
    return video.audioError ?? "Audio extraction failed.";
  }

  if (video.audioStatus === "queued") {
    return "Waiting for an extraction slot.";
  }

  if (video.audioStatus === "extracting") {
    return "Extraction in progress.";
  }

  return "Not created yet.";
}

function describeTranscriptState(video: VideoRecord) {
  if (video.audioStatus !== "available") {
    return "Available after audio extraction.";
  }

  if (video.transcriptStatus === "available") {
    return `Saved to ${video.transcriptFilePath ?? video.transcriptFileName}.`;
  }

  if (video.transcriptStatus === "failed") {
    return video.transcriptError ?? "Transcription failed.";
  }

  if (video.transcriptStatus === "queued") {
    return "Waiting for a transcription slot.";
  }

  if (video.transcriptStatus === "transcribing") {
    return "Transcription in progress.";
  }

  return "Not created yet.";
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
