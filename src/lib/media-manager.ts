import { execFile } from "node:child_process";
import { constants } from "node:fs";
import {
  access,
  chmod,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import { randomUUID } from "node:crypto";

const execFileAsync = promisify(execFile);

const ROOT_DIR = process.cwd();
const DOWNLOADS_DIR = path.join(ROOT_DIR, "downloads");
const APP_SUPPORT_DIR = path.join(os.homedir(), ".video-to-insights");
const LOCAL_BIN_DIR = path.join(ROOT_DIR, ".local-bin");
const LOCAL_PYTHON_DIR = path.join(APP_SUPPORT_DIR, "python");
const LOCAL_CACHE_DIR = path.join(APP_SUPPORT_DIR, "cache");
const LOCAL_TMP_DIR = path.join(APP_SUPPORT_DIR, "tmp");
const YT_DLP_PATH = path.join(
  LOCAL_BIN_DIR,
  process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp",
);
const FFMPEG_PATH = path.join(
  LOCAL_BIN_DIR,
  process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg",
);
const WHISPER_VENV_DIR = path.join(LOCAL_PYTHON_DIR, "whisper");
const WHISPER_PYTHON_PATH = path.join(
  WHISPER_VENV_DIR,
  process.platform === "win32" ? "Scripts/python.exe" : "bin/python",
);
const WHISPER_CLI_PATH = path.join(
  WHISPER_VENV_DIR,
  process.platform === "win32" ? "Scripts/whisper.exe" : "bin/whisper",
);
const WHISPER_CACHE_DIR = path.join(LOCAL_CACHE_DIR, "whisper");
const WHISPER_MODEL = process.env.WHISPER_MODEL?.trim() || "base.en";

const VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".mkv", ".webm"]);
const AUDIO_EXTENSIONS = new Set([".mp3", ".m4a", ".aac", ".wav"]);
const TRANSCRIPT_EXTENSION = ".txt";
const MAX_CONCURRENT_DOWNLOADS = 2;
const MAX_CONCURRENT_AUDIO_JOBS = 1;
const MAX_CONCURRENT_TRANSCRIPT_JOBS = 1;
const MAX_FAILURES = 8;
const FFMPEG_RELEASE = "b6.1.1";

export type PipelineStage = "download" | "audio" | "transcript" | "complete";
export type PipelineState = "queued" | "running" | "paused" | "completed" | "failed";

type PipelineRecord = {
  id: string;
  url: string;
  normalizedUrl: string;
  videoId: string | null;
  displayName: string;
  createdAt: number;
  updatedAt: number;
  stage: PipelineStage;
  state: PipelineState;
  pauseRequested: boolean;
  deleted: boolean;
  fileName?: string;
  filePath?: string;
  sizeBytes?: number;
  modifiedAt?: number;
  audioFileName?: string;
  audioFilePath?: string;
  transcriptFileName?: string;
  transcriptFilePath?: string;
  error?: string;
  startedAt?: number;
  finishedAt?: number;
  activeController?: AbortController;
};

type ExistingVideoAsset = {
  fileName: string;
  filePath: string;
  displayName: string;
  videoId: string | null;
  sizeBytes: number;
  modifiedAt: number;
  audioFileName?: string;
  audioFilePath?: string;
  transcriptFileName?: string;
  transcriptFilePath?: string;
};

type FailureRecord = {
  id: string;
  kind: "download" | "audio" | "transcript";
  label: string;
  message: string;
  createdAt: number;
};

type MediaManagerStore = {
  pipelines: Map<string, PipelineRecord>;
  recentFailures: FailureRecord[];
  activeDownloads: number;
  activeAudioJobs: number;
  activeTranscriptJobs: number;
  downloadPumpScheduled: boolean;
  audioPumpScheduled: boolean;
  transcriptPumpScheduled: boolean;
  ytDlpInstallPromise: Promise<string> | null;
  ffmpegInstallPromise: Promise<string> | null;
  whisperInstallPromise: Promise<string> | null;
};

export type ProcessingItem = {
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

export type FailureSummary = {
  id: string;
  kind: "download" | "audio" | "transcript";
  label: string;
  message: string;
  createdAt: number;
};

export type DependencyStatus = {
  key: "videoDownloader" | "audioExtractor" | "speechToText";
  label: string;
  ready: boolean;
  detail: string;
};

export type MediaLibraryState = {
  dependencies: DependencyStatus[];
  pipelines: ProcessingItem[];
  recentFailures: FailureSummary[];
};

export type EnqueueDownloadsResult = {
  queuedCount: number;
  skippedUrls: string[];
  invalidUrls: string[];
};

export type TranscriptBundle = {
  transcript: string;
  agentInstruction: string;
};

declare global {
  var __videoToInsightsMediaManager: MediaManagerStore | undefined;
}

const mediaManager =
  globalThis.__videoToInsightsMediaManager ??
  (globalThis.__videoToInsightsMediaManager = createMediaManagerStore());

export async function getMediaLibraryState(): Promise<MediaLibraryState> {
  await syncPipelineStoreFromDisk();

  const dependencies = await getDependencyStatuses();
  const pipelines = Array.from(mediaManager.pipelines.values())
    .filter((record) => !record.deleted)
    .sort(comparePipelineRecords)
    .map(toProcessingItem);

  return {
    dependencies,
    pipelines,
    recentFailures: [...mediaManager.recentFailures].sort(
      (left, right) => right.createdAt - left.createdAt,
    ),
  };
}

export async function enqueueDownloads(
  rawUrls: string[],
): Promise<EnqueueDownloadsResult> {
  await mkdir(DOWNLOADS_DIR, { recursive: true });
  await syncPipelineStoreFromDisk();

  const invalidUrls: string[] = [];
  const skippedUrls: string[] = [];
  const existingAssets = await collectDownloadedMedia();
  const existingVideoIds = new Set(
    existingAssets
      .map((asset) => asset.videoId)
      .filter((value): value is string => Boolean(value)),
  );
  const seenUrls = new Set<string>();
  let queuedCount = 0;

  for (const rawUrl of rawUrls) {
    const url = rawUrl.trim();
    if (!url || seenUrls.has(url)) {
      continue;
    }

    seenUrls.add(url);

    if (!isYoutubeUrl(url)) {
      invalidUrls.push(url);
      continue;
    }

    const normalizedUrl = normalizeYoutubeUrl(url);
    const videoId = extractYoutubeVideoId(url);
    const alreadyTracked = Array.from(mediaManager.pipelines.values()).some(
      (record) =>
        !record.deleted &&
        (record.normalizedUrl === normalizedUrl ||
          (videoId !== null && record.videoId === videoId)),
    );

    if (alreadyTracked || (videoId !== null && existingVideoIds.has(videoId))) {
      skippedUrls.push(url);
      continue;
    }

    const id = randomUUID();

    mediaManager.pipelines.set(id, {
      id,
      url,
      normalizedUrl,
      videoId,
      displayName: buildQueuedDisplayName(videoId, url),
      createdAt: Date.now(),
      updatedAt: Date.now(),
      stage: "download",
      state: "queued",
      pauseRequested: false,
      deleted: false,
    });
    queuedCount += 1;
  }

  scheduleDownloadPump();

  return {
    queuedCount,
    skippedUrls,
    invalidUrls,
  };
}

export async function pauseProcessingItem(id: string) {
  await syncPipelineStoreFromDisk();

  const record = mediaManager.pipelines.get(id);
  if (!record || record.deleted) {
    throw new Error("The selected video is no longer available.");
  }

  if (record.state === "completed" || record.stage === "complete") {
    return;
  }

  record.pauseRequested = true;
  if (record.state === "queued") {
    record.state = "paused";
  }
  record.updatedAt = Date.now();
}

export async function resumeProcessingItem(id: string) {
  await syncPipelineStoreFromDisk();

  const record = mediaManager.pipelines.get(id);
  if (!record || record.deleted) {
    throw new Error("The selected video is no longer available.");
  }

  record.pauseRequested = false;
  record.updatedAt = Date.now();

  if (record.stage === "complete" && record.state === "completed") {
    return;
  }

  if (record.state === "paused") {
    record.state = "queued";
    schedulePumpForStage(record.stage);
  }
}

export async function deleteProcessingItem(id: string) {
  await syncPipelineStoreFromDisk();

  const record = mediaManager.pipelines.get(id);
  if (!record || record.deleted) {
    return;
  }

  record.deleted = true;
  record.pauseRequested = false;
  record.updatedAt = Date.now();

  if (record.activeController) {
    record.activeController.abort();
    return;
  }

  await deletePipelineFiles(record);
  mediaManager.pipelines.delete(id);
}

export async function getTranscriptBundle(
  videoFileName: string,
): Promise<TranscriptBundle> {
  await syncPipelineStoreFromDisk();

  const safeFileName = path.basename(videoFileName);
  const videoExtension = path.extname(safeFileName).toLowerCase();

  if (!VIDEO_EXTENSIONS.has(videoExtension)) {
    throw new Error("A downloaded video file is required.");
  }

  const videoStem = path.basename(safeFileName, videoExtension);
  const transcriptPath = path.join(DOWNLOADS_DIR, `${videoStem}${TRANSCRIPT_EXTENSION}`);

  await access(transcriptPath, constants.R_OK).catch(() => {
    throw new Error("The transcript is not available yet.");
  });

  const transcript = await readFile(transcriptPath, "utf8");

  return {
    transcript,
    agentInstruction: buildAgentInstruction(transcript),
  };
}

function createMediaManagerStore(): MediaManagerStore {
  return {
    pipelines: new Map(),
    recentFailures: [],
    activeDownloads: 0,
    activeAudioJobs: 0,
    activeTranscriptJobs: 0,
    downloadPumpScheduled: false,
    audioPumpScheduled: false,
    transcriptPumpScheduled: false,
    ytDlpInstallPromise: null,
    ffmpegInstallPromise: null,
    whisperInstallPromise: null,
  };
}

async function syncPipelineStoreFromDisk() {
  await mkdir(DOWNLOADS_DIR, { recursive: true });

  const assets = await collectDownloadedMedia();
  const deletedFileNames = new Set(
    Array.from(mediaManager.pipelines.values())
      .filter((record) => record.deleted && record.fileName)
      .map((record) => record.fileName as string),
  );
  const deletedVideoIds = new Set(
    Array.from(mediaManager.pipelines.values())
      .filter((record) => record.deleted && record.videoId)
      .map((record) => record.videoId as string),
  );
  let needsDownloadPump = false;
  let needsAudioPump = false;
  let needsTranscriptPump = false;

  for (const asset of assets) {
    if (deletedFileNames.has(asset.fileName)) {
      continue;
    }

    if (asset.videoId && deletedVideoIds.has(asset.videoId)) {
      continue;
    }

    const record = findTrackedRecordForAsset(asset) ?? createHydratedPipelineRecord(asset);
    if (!mediaManager.pipelines.has(record.id)) {
      mediaManager.pipelines.set(record.id, record);
    }

    applyAssetToRecord(record, asset);

    if (record.deleted || record.state !== "queued") {
      continue;
    }

    if (record.stage === "download") {
      needsDownloadPump = true;
    } else if (record.stage === "audio") {
      needsAudioPump = true;
    } else if (record.stage === "transcript") {
      needsTranscriptPump = true;
    }
  }

  if (needsDownloadPump) {
    scheduleDownloadPump();
  }

  if (needsAudioPump) {
    scheduleAudioPump();
  }

  if (needsTranscriptPump) {
    scheduleTranscriptPump();
  }
}

async function collectDownloadedMedia(): Promise<ExistingVideoAsset[]> {
  const entries = await readdir(DOWNLOADS_DIR, { withFileTypes: true });
  const files = await Promise.all(
    entries
      .filter((entry) => entry.isFile())
      .map(async (entry) => {
        const fullPath = path.join(DOWNLOADS_DIR, entry.name);
        const fileStats = await stat(fullPath);

        return {
          name: entry.name,
          fullPath,
          sizeBytes: fileStats.size,
          modifiedAt: fileStats.mtimeMs,
        };
      }),
  );

  const audioByStem = new Map<string, { fileName: string; filePath: string }>();
  const transcriptByStem = new Map<string, { fileName: string; filePath: string }>();

  for (const file of files) {
    const extension = path.extname(file.name).toLowerCase();
    const stem = path.basename(file.name, extension);

    if (AUDIO_EXTENSIONS.has(extension)) {
      audioByStem.set(stem, {
        fileName: file.name,
        filePath: path.relative(ROOT_DIR, file.fullPath),
      });
      continue;
    }

    if (extension === TRANSCRIPT_EXTENSION) {
      transcriptByStem.set(stem, {
        fileName: file.name,
        filePath: path.relative(ROOT_DIR, file.fullPath),
      });
    }
  }

  return files
    .filter((file) => VIDEO_EXTENSIONS.has(path.extname(file.name).toLowerCase()))
    .map((file) => {
      const extension = path.extname(file.name).toLowerCase();
      const stem = path.basename(file.name, extension);
      const videoId = extractVideoIdFromFileStem(stem);
      const normalizedStem = videoId ? stem.slice(0, -(videoId.length + 1)) : stem;

      return {
        fileName: file.name,
        filePath: path.relative(ROOT_DIR, file.fullPath),
        displayName: formatDisplayName(normalizedStem),
        videoId,
        sizeBytes: file.sizeBytes,
        modifiedAt: file.modifiedAt,
        audioFileName: audioByStem.get(stem)?.fileName,
        audioFilePath: audioByStem.get(stem)?.filePath,
        transcriptFileName: transcriptByStem.get(stem)?.fileName,
        transcriptFilePath: transcriptByStem.get(stem)?.filePath,
      };
    });
}

function findTrackedRecordForAsset(asset: ExistingVideoAsset) {
  return Array.from(mediaManager.pipelines.values()).find((record) => {
    if (record.deleted) {
      return false;
    }

    return (
      record.fileName === asset.fileName ||
      (asset.videoId !== null && record.videoId === asset.videoId)
    );
  });
}

function createHydratedPipelineRecord(asset: ExistingVideoAsset): PipelineRecord {
  const { stage, state } = getStageFromAsset(asset);

  return {
    id: randomUUID(),
    url: "",
    normalizedUrl: asset.filePath,
    videoId: asset.videoId,
    displayName: asset.displayName,
    createdAt: asset.modifiedAt,
    updatedAt: asset.modifiedAt,
    stage,
    state,
    pauseRequested: false,
    deleted: false,
    fileName: asset.fileName,
    filePath: asset.filePath,
    sizeBytes: asset.sizeBytes,
    modifiedAt: asset.modifiedAt,
    audioFileName: asset.audioFileName,
    audioFilePath: asset.audioFilePath,
    transcriptFileName: asset.transcriptFileName,
    transcriptFilePath: asset.transcriptFilePath,
  };
}

function applyAssetToRecord(record: PipelineRecord, asset: ExistingVideoAsset) {
  record.fileName = asset.fileName;
  record.filePath = asset.filePath;
  record.displayName = asset.displayName;
  record.videoId = asset.videoId;
  record.sizeBytes = asset.sizeBytes;
  record.modifiedAt = asset.modifiedAt;
  record.audioFileName = asset.audioFileName;
  record.audioFilePath = asset.audioFilePath;
  record.transcriptFileName = asset.transcriptFileName;
  record.transcriptFilePath = asset.transcriptFilePath;
  record.updatedAt = Date.now();

  if (record.deleted) {
    return;
  }

  if (asset.transcriptFilePath) {
    record.stage = "complete";
    record.state = "completed";
    record.pauseRequested = false;
    record.error = undefined;
    return;
  }

  if (asset.audioFilePath) {
    if (record.stage !== "transcript") {
      record.stage = "transcript";
      record.state = record.pauseRequested ? "paused" : "queued";
      record.error = undefined;
    } else if (record.state !== "running" && record.state !== "failed") {
      record.state = record.pauseRequested ? "paused" : "queued";
      record.error = undefined;
    }
    return;
  }

  if (record.stage === "download" && record.state !== "running") {
    record.stage = "audio";
    record.state = record.pauseRequested ? "paused" : "queued";
    record.error = undefined;
  }
}

function getStageFromAsset(asset: ExistingVideoAsset): Pick<PipelineRecord, "stage" | "state"> {
  if (asset.transcriptFilePath) {
    return {
      stage: "complete",
      state: "completed",
    };
  }

  if (asset.audioFilePath) {
    return {
      stage: "transcript",
      state: "queued",
    };
  }

  return {
    stage: "audio",
    state: "queued",
  };
}

function comparePipelineRecords(left: PipelineRecord, right: PipelineRecord) {
  const leftCompleted = left.stage === "complete" && left.state === "completed";
  const rightCompleted = right.stage === "complete" && right.state === "completed";

  if (leftCompleted !== rightCompleted) {
    return leftCompleted ? 1 : -1;
  }

  return left.createdAt - right.createdAt;
}

function toProcessingItem(record: PipelineRecord): ProcessingItem {
  return {
    id: record.id,
    url: record.url,
    displayName: record.displayName,
    videoId: record.videoId,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    stage: record.stage,
    state: record.state,
    pauseRequested: record.pauseRequested,
    fileName: record.fileName,
    filePath: record.filePath,
    sizeBytes: record.sizeBytes,
    modifiedAt: record.modifiedAt,
    audioFileName: record.audioFileName,
    audioFilePath: record.audioFilePath,
    transcriptFileName: record.transcriptFileName,
    transcriptFilePath: record.transcriptFilePath,
    error: record.error,
  };
}

async function getDependencyStatuses(): Promise<DependencyStatus[]> {
  const [ytDlpReady, ffmpegReady, whisperReady, whisperModelReady] =
    await Promise.all([
      hasExecutable(YT_DLP_PATH),
      hasExecutable(FFMPEG_PATH),
      hasExecutable(WHISPER_CLI_PATH),
      fileExists(getWhisperModelPath()),
    ]);

  return [
    {
      key: "videoDownloader",
      label: "Video downloader",
      ready: ytDlpReady,
      detail: ytDlpReady
        ? "Ready"
        : "Will be downloaded on the first video import.",
    },
    {
      key: "audioExtractor",
      label: "Audio extractor",
      ready: ffmpegReady,
      detail: ffmpegReady
        ? "Ready"
        : "Will be downloaded on the first audio extraction.",
    },
    {
      key: "speechToText",
      label: `Speech to text (${WHISPER_MODEL})`,
      ready: whisperReady && whisperModelReady,
      detail:
        whisperReady && whisperModelReady
          ? "Ready"
          : whisperReady
            ? `${WHISPER_MODEL} will be downloaded on the first transcription.`
            : `Whisper and ${WHISPER_MODEL} will be installed on the first transcription.`,
    },
  ];
}

function schedulePumpForStage(stage: PipelineStage) {
  if (stage === "download") {
    scheduleDownloadPump();
    return;
  }

  if (stage === "audio") {
    scheduleAudioPump();
    return;
  }

  if (stage === "transcript") {
    scheduleTranscriptPump();
  }
}

function scheduleDownloadPump() {
  if (mediaManager.downloadPumpScheduled) {
    return;
  }

  mediaManager.downloadPumpScheduled = true;

  queueMicrotask(() => {
    mediaManager.downloadPumpScheduled = false;

    while (mediaManager.activeDownloads < MAX_CONCURRENT_DOWNLOADS) {
      const nextRecord = Array.from(mediaManager.pipelines.values())
        .filter(
          (record) =>
            !record.deleted &&
            record.stage === "download" &&
            record.state === "queued",
        )
        .sort((left, right) => left.createdAt - right.createdAt)[0];

      if (!nextRecord) {
        break;
      }

      void runDownloadJob(nextRecord);
    }
  });
}

async function runDownloadJob(record: PipelineRecord) {
  mediaManager.activeDownloads += 1;
  record.state = "running";
  record.startedAt = Date.now();
  record.updatedAt = Date.now();
  record.activeController = new AbortController();

  try {
    await mkdir(DOWNLOADS_DIR, { recursive: true });

    const ytDlpPath = await ensureYtDlpBinary();
    const outputTemplate = path.join(
      DOWNLOADS_DIR,
      "%(title).180B-%(id)s.%(ext)s",
    );
    const args = [
      "--no-playlist",
      "--no-progress",
      "--no-warnings",
      "--js-runtimes",
      "node",
      "--restrict-filenames",
      "--print",
      "after_move:filepath",
      "--output",
      outputTemplate,
      "--format",
      "b[ext=mp4]/b",
      record.url,
    ];

    const { stdout, stderr } = await execFileAsync(ytDlpPath, args, {
      env: {
        ...process.env,
        PYTHONIOENCODING: "utf-8",
      },
      maxBuffer: 1024 * 1024 * 10,
      signal: record.activeController.signal,
    });

    const savedPath = extractSavedPath(stdout);
    if (!savedPath) {
      throw new Error(stderr.trim() || "The downloaded file path was not returned.");
    }

    await populateVideoMetadata(record, savedPath);
    record.finishedAt = Date.now();
    record.error = undefined;

    advanceToNextStage(record);
  } catch (error) {
    if (!shouldRecordPipelineFailure(record, error)) {
      return;
    }

    const message =
      error instanceof Error ? error.message : "Unable to download the video.";

    record.state = "failed";
    record.finishedAt = Date.now();
    record.updatedAt = Date.now();
    record.error = message;

    recordFailure({
      kind: "download",
      label: record.url,
      message,
    });
  } finally {
    mediaManager.activeDownloads -= 1;
    record.activeController = undefined;

    if (record.deleted) {
      await deletePipelineFiles(record);
      mediaManager.pipelines.delete(record.id);
    }

    scheduleDownloadPump();
  }
}

function scheduleAudioPump() {
  if (mediaManager.audioPumpScheduled) {
    return;
  }

  mediaManager.audioPumpScheduled = true;

  queueMicrotask(() => {
    mediaManager.audioPumpScheduled = false;

    while (mediaManager.activeAudioJobs < MAX_CONCURRENT_AUDIO_JOBS) {
      const nextRecord = Array.from(mediaManager.pipelines.values())
        .filter(
          (record) =>
            !record.deleted &&
            record.stage === "audio" &&
            record.state === "queued",
        )
        .sort((left, right) => left.createdAt - right.createdAt)[0];

      if (!nextRecord) {
        break;
      }

      void runAudioJob(nextRecord);
    }
  });
}

async function runAudioJob(record: PipelineRecord) {
  if (!record.fileName) {
    record.state = "failed";
    record.error = "The downloaded video file is no longer available.";
    record.updatedAt = Date.now();
    return;
  }

  mediaManager.activeAudioJobs += 1;
  record.state = "running";
  record.startedAt = Date.now();
  record.updatedAt = Date.now();
  record.activeController = new AbortController();

  const videoPath = path.join(DOWNLOADS_DIR, record.fileName);
  const videoStem = path.basename(record.fileName, path.extname(record.fileName));
  const audioPath = path.join(DOWNLOADS_DIR, `${videoStem}.mp3`);
  const tempAudioPath = path.join(DOWNLOADS_DIR, `${videoStem}.partial.mp3`);

  try {
    await access(videoPath, constants.R_OK);

    if (await fileExists(audioPath)) {
      record.audioFileName = path.basename(audioPath);
      record.audioFilePath = path.relative(ROOT_DIR, audioPath);
      record.finishedAt = Date.now();
      record.error = undefined;
      advanceToNextStage(record);
      return;
    }

    await unlink(tempAudioPath).catch(() => undefined);

    const ffmpegPath = await ensureFfmpegBinary();
    const args = [
      "-y",
      "-i",
      videoPath,
      "-vn",
      "-codec:a",
      "libmp3lame",
      "-q:a",
      "2",
      tempAudioPath,
    ];

    await execFileAsync(ffmpegPath, args, {
      maxBuffer: 1024 * 1024 * 10,
      signal: record.activeController.signal,
    });

    await rename(tempAudioPath, audioPath);

    record.audioFileName = path.basename(audioPath);
    record.audioFilePath = path.relative(ROOT_DIR, audioPath);
    record.finishedAt = Date.now();
    record.error = undefined;

    advanceToNextStage(record);
  } catch (error) {
    await unlink(tempAudioPath).catch(() => undefined);

    if (!shouldRecordPipelineFailure(record, error)) {
      return;
    }

    const message =
      error instanceof Error
        ? error.message
        : "Unable to extract the audio track.";

    record.state = "failed";
    record.finishedAt = Date.now();
    record.updatedAt = Date.now();
    record.error = message;

    recordFailure({
      kind: "audio",
      label: record.fileName,
      message,
    });
  } finally {
    mediaManager.activeAudioJobs -= 1;
    record.activeController = undefined;

    if (record.deleted) {
      await deletePipelineFiles(record);
      mediaManager.pipelines.delete(record.id);
    }

    scheduleAudioPump();
  }
}

function scheduleTranscriptPump() {
  if (mediaManager.transcriptPumpScheduled) {
    return;
  }

  mediaManager.transcriptPumpScheduled = true;

  queueMicrotask(() => {
    mediaManager.transcriptPumpScheduled = false;

    while (mediaManager.activeTranscriptJobs < MAX_CONCURRENT_TRANSCRIPT_JOBS) {
      const nextRecord = Array.from(mediaManager.pipelines.values())
        .filter(
          (record) =>
            !record.deleted &&
            record.stage === "transcript" &&
            record.state === "queued",
        )
        .sort((left, right) => left.createdAt - right.createdAt)[0];

      if (!nextRecord) {
        break;
      }

      void runTranscriptJob(nextRecord);
    }
  });
}

async function runTranscriptJob(record: PipelineRecord) {
  if (!record.audioFileName || !record.fileName) {
    record.state = "failed";
    record.error = "The audio file is no longer available.";
    record.updatedAt = Date.now();
    return;
  }

  mediaManager.activeTranscriptJobs += 1;
  record.state = "running";
  record.startedAt = Date.now();
  record.updatedAt = Date.now();
  record.activeController = new AbortController();

  const audioPath = path.join(DOWNLOADS_DIR, record.audioFileName);
  const videoStem = path.basename(record.fileName, path.extname(record.fileName));
  const transcriptPath = path.join(
    DOWNLOADS_DIR,
    `${videoStem}${TRANSCRIPT_EXTENSION}`,
  );
  const tempOutputDir = path.join(LOCAL_TMP_DIR, `whisper-${randomUUID()}`);

  try {
    await access(audioPath, constants.R_OK);

    if (await fileExists(transcriptPath)) {
      record.transcriptFileName = path.basename(transcriptPath);
      record.transcriptFilePath = path.relative(ROOT_DIR, transcriptPath);
      record.finishedAt = Date.now();
      record.error = undefined;
      advanceToNextStage(record);
      return;
    }

    await mkdir(tempOutputDir, { recursive: true });

    const whisperCliPath = await ensureWhisperRuntime();
    try {
      await runWhisperCli(
        whisperCliPath,
        audioPath,
        tempOutputDir,
        record.activeController.signal,
      );
    } catch (error) {
      if (!isWhisperChecksumError(error)) {
        throw error;
      }

      await removeCorruptedWhisperModel();
      await runWhisperCli(
        whisperCliPath,
        audioPath,
        tempOutputDir,
        record.activeController.signal,
      );
    }

    const tempTranscriptPath = path.join(
      tempOutputDir,
      `${videoStem}${TRANSCRIPT_EXTENSION}`,
    );
    await access(tempTranscriptPath, constants.R_OK).catch(() => {
      throw new Error("Whisper did not produce a transcript file.");
    });

    await rename(tempTranscriptPath, transcriptPath);

    record.transcriptFileName = path.basename(transcriptPath);
    record.transcriptFilePath = path.relative(ROOT_DIR, transcriptPath);
    record.finishedAt = Date.now();
    record.error = undefined;

    advanceToNextStage(record);
  } catch (error) {
    if (!shouldRecordPipelineFailure(record, error)) {
      return;
    }

    const message =
      error instanceof Error ? error.message : "Unable to transcribe the audio.";

    record.state = "failed";
    record.finishedAt = Date.now();
    record.updatedAt = Date.now();
    record.error = message;

    recordFailure({
      kind: "transcript",
      label: record.fileName,
      message,
    });
  } finally {
    mediaManager.activeTranscriptJobs -= 1;
    record.activeController = undefined;
    await rm(tempOutputDir, { recursive: true, force: true }).catch(
      () => undefined,
    );

    if (record.deleted) {
      await deletePipelineFiles(record);
      mediaManager.pipelines.delete(record.id);
    }

    scheduleTranscriptPump();
  }
}

function advanceToNextStage(record: PipelineRecord) {
  if (record.deleted) {
    return;
  }

  record.updatedAt = Date.now();

  if (record.stage === "download") {
    record.stage = "audio";
  } else if (record.stage === "audio") {
    record.stage = "transcript";
  } else if (record.stage === "transcript") {
    record.stage = "complete";
    record.state = "completed";
    record.pauseRequested = false;
    record.error = undefined;
    return;
  }

  record.state = record.pauseRequested ? "paused" : "queued";
  record.error = undefined;

  if (record.state === "queued") {
    schedulePumpForStage(record.stage);
  }
}

async function populateVideoMetadata(record: PipelineRecord, savedPath: string) {
  const videoStats = await stat(savedPath);
  const fileName = path.basename(savedPath);
  const videoExtension = path.extname(fileName).toLowerCase();
  const videoStem = path.basename(fileName, videoExtension);
  const videoId = extractVideoIdFromFileStem(videoStem);
  const normalizedStem = videoId ? videoStem.slice(0, -(videoId.length + 1)) : videoStem;

  record.fileName = fileName;
  record.filePath = path.relative(ROOT_DIR, savedPath);
  record.displayName = formatDisplayName(normalizedStem);
  record.videoId = videoId;
  record.sizeBytes = videoStats.size;
  record.modifiedAt = videoStats.mtimeMs;
  record.updatedAt = Date.now();
}

function shouldRecordPipelineFailure(record: PipelineRecord, error: unknown) {
  if (record.deleted) {
    return false;
  }

  return !isAbortError(error);
}

async function deletePipelineFiles(record: PipelineRecord) {
  const partialAudioPath =
    record.fileName && record.stage !== "download"
      ? path.join(
          DOWNLOADS_DIR,
          `${path.basename(record.fileName, path.extname(record.fileName))}.partial.mp3`,
        )
      : undefined;
  const absolutePaths = [
    record.fileName ? path.join(DOWNLOADS_DIR, record.fileName) : undefined,
    record.audioFileName ? path.join(DOWNLOADS_DIR, record.audioFileName) : undefined,
    record.transcriptFileName
      ? path.join(DOWNLOADS_DIR, record.transcriptFileName)
      : undefined,
    partialAudioPath,
  ].filter((value): value is string => Boolean(value));

  await Promise.all(absolutePaths.map((filePath) => unlink(filePath).catch(() => undefined)));
}

function recordFailure(failure: Omit<FailureRecord, "id" | "createdAt">) {
  mediaManager.recentFailures.unshift({
    ...failure,
    id: randomUUID(),
    createdAt: Date.now(),
  });
  mediaManager.recentFailures = mediaManager.recentFailures.slice(0, MAX_FAILURES);
}

function buildQueuedDisplayName(videoId: string | null, url: string) {
  if (videoId) {
    return `YouTube video ${videoId}`;
  }

  return url;
}

function formatDisplayName(value: string) {
  return value.replaceAll("_", " ").trim();
}

function buildAgentInstruction(transcript: string) {
  return [
    "You are reviewing a video transcript and need to extract the most useful insights from it.",
    "",
    "Return the result in clear Markdown using the structure below.",
    "",
    "Rules:",
    "- Use only information supported by the transcript.",
    "- Do not invent facts, examples, principles, or guidance that are not present or strongly implied.",
    "- Keep the output concise, concrete, and easy to scan.",
    "- Preserve chronological order in the Topics Covered section.",
    "- If a section is not supported by the transcript, omit that section entirely.",
    "- Prefer practical takeaways, frameworks, lessons, and examples over filler.",
    "",
    "Required structure:",
    "## Summary",
    "Write one short paragraph explaining what the video is about and what a viewer can expect from it.",
    "",
    "## Topics Covered",
    "- List the topics covered in chronological order.",
    "",
    "Optional sections to include only when supported by the transcript:",
    "## Principles",
    "- List clear principles, lessons, frameworks, or mental models that can be extracted from the video.",
    "",
    "## Practical Guidance",
    "For each practical method or recommendation, use this format:",
    "### Short title",
    "1. Step one",
    "2. Step two",
    "3. Step three",
    "",
    "## Cases and Examples",
    "For each case or example, use this format:",
    "### Short title",
    "Write a short explanation of the example, case, or scenario discussed in the video.",
    "",
    "Transcript:",
    transcript.trim(),
  ].join("\n");
}

function extractSavedPath(stdout: string) {
  return stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .at(-1);
}

function isAbortError(error: unknown) {
  return (
    error instanceof Error &&
    (error.name === "AbortError" || error.message.toLowerCase().includes("aborted"))
  );
}

async function runWhisperCli(
  whisperCliPath: string,
  audioPath: string,
  outputDir: string,
  signal: AbortSignal,
) {
  const args = [
    audioPath,
    "--model",
    WHISPER_MODEL,
    "--output_dir",
    outputDir,
    "--output_format",
    "txt",
    "--language",
    "en",
    "--fp16",
    "False",
  ];

  await execFileAsync(whisperCliPath, args, {
    env: {
      ...process.env,
      PATH: buildSubprocessPath(path.dirname(whisperCliPath), LOCAL_BIN_DIR),
      PYTHONIOENCODING: "utf-8",
      XDG_CACHE_HOME: LOCAL_CACHE_DIR,
    },
    maxBuffer: 1024 * 1024 * 10,
    signal,
  });
}

function isYoutubeUrl(value: string) {
  try {
    const url = new URL(value);
    const hostname = url.hostname.toLowerCase();

    return (
      (((hostname === "youtu.be" || hostname.endsWith(".youtu.be")) &&
        url.pathname.length > 1) ||
        hostname === "youtube.com" ||
        hostname.endsWith(".youtube.com")) &&
      extractYoutubeVideoId(value) !== null
    );
  } catch {
    return false;
  }
}

function normalizeYoutubeUrl(value: string) {
  try {
    const url = new URL(value);
    url.hash = "";

    if (url.hostname === "youtu.be") {
      const videoId = url.pathname.slice(1);
      return `https://www.youtube.com/watch?v=${videoId}`;
    }

    return url.toString();
  } catch {
    return value;
  }
}

function extractYoutubeVideoId(value: string) {
  try {
    const url = new URL(value);
    const hostname = url.hostname.toLowerCase();

    if (hostname === "youtu.be" || hostname.endsWith(".youtu.be")) {
      const id = url.pathname.split("/").filter(Boolean)[0];
      return isYoutubeVideoId(id) ? id : null;
    }

    if (hostname === "youtube.com" || hostname.endsWith(".youtube.com")) {
      if (url.pathname === "/watch") {
        const id = url.searchParams.get("v");
        return isYoutubeVideoId(id) ? id : null;
      }

      const parts = url.pathname.split("/").filter(Boolean);
      const candidate = parts.at(-1);
      return isYoutubeVideoId(candidate) ? candidate : null;
    }

    return null;
  } catch {
    return null;
  }
}

function extractVideoIdFromFileStem(stem: string) {
  const candidate = stem.split("-").at(-1);
  return isYoutubeVideoId(candidate) ? candidate : null;
}

function isYoutubeVideoId(value: string | null | undefined): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{11}$/.test(value);
}

async function ensureYtDlpBinary() {
  if (!mediaManager.ytDlpInstallPromise) {
    mediaManager.ytDlpInstallPromise = installBinary({
      filePath: YT_DLP_PATH,
      url: getYtDlpDownloadUrl(),
      gzip: false,
    }).catch((error) => {
      mediaManager.ytDlpInstallPromise = null;
      throw error;
    });
  }

  return mediaManager.ytDlpInstallPromise;
}

async function ensureFfmpegBinary() {
  if (!mediaManager.ffmpegInstallPromise) {
    mediaManager.ffmpegInstallPromise = installBinary({
      filePath: FFMPEG_PATH,
      url: getFfmpegDownloadUrl(),
      gzip: true,
    }).catch((error) => {
      mediaManager.ffmpegInstallPromise = null;
      throw error;
    });
  }

  return mediaManager.ffmpegInstallPromise;
}

async function ensureWhisperRuntime() {
  if (!mediaManager.whisperInstallPromise) {
    mediaManager.whisperInstallPromise = installWhisperRuntime().catch((error) => {
      mediaManager.whisperInstallPromise = null;
      throw error;
    });
  }

  return mediaManager.whisperInstallPromise;
}

async function installBinary({
  filePath,
  url,
  gzip,
}: {
  filePath: string;
  url: string;
  gzip: boolean;
}) {
  await mkdir(LOCAL_BIN_DIR, { recursive: true });

  if (await hasExecutable(filePath)) {
    return filePath;
  }

  const response = await fetch(url, {
    redirect: "follow",
  });

  if (!response.ok || !response.body) {
    throw new Error(`Unable to fetch ${path.basename(filePath)}.`);
  }

  const tempPath = `${filePath}.tmp`;
  const binaryBuffer = Buffer.from(await response.arrayBuffer());
  const outputBuffer = gzip ? gunzipSync(binaryBuffer) : binaryBuffer;

  await writeFile(tempPath, outputBuffer, { mode: 0o755 });
  await chmod(tempPath, 0o755);

  try {
    await rename(tempPath, filePath);
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }

  return filePath;
}

async function installWhisperRuntime() {
  await mkdir(LOCAL_PYTHON_DIR, { recursive: true });
  await mkdir(LOCAL_CACHE_DIR, { recursive: true });
  await mkdir(WHISPER_CACHE_DIR, { recursive: true });

  if (await hasExecutable(WHISPER_CLI_PATH)) {
    return WHISPER_CLI_PATH;
  }

  const pythonPath = await resolveWhisperPython();
  await execFileAsync(pythonPath, ["-m", "venv", WHISPER_VENV_DIR], {
    maxBuffer: 1024 * 1024 * 10,
  });

  await execFileAsync(
    WHISPER_PYTHON_PATH,
    ["-m", "pip", "install", "--upgrade", "pip"],
    {
      env: {
        ...process.env,
        PIP_DISABLE_PIP_VERSION_CHECK: "1",
      },
      maxBuffer: 1024 * 1024 * 10,
    },
  );

  await execFileAsync(
    WHISPER_PYTHON_PATH,
    ["-m", "pip", "install", "-U", "openai-whisper"],
    {
      env: {
        ...process.env,
        PIP_DISABLE_PIP_VERSION_CHECK: "1",
        XDG_CACHE_HOME: LOCAL_CACHE_DIR,
      },
      maxBuffer: 1024 * 1024 * 20,
    },
  );

  if (!(await hasExecutable(WHISPER_CLI_PATH))) {
    throw new Error("Whisper was installed, but the CLI executable was not created.");
  }

  return WHISPER_CLI_PATH;
}

async function resolveWhisperPython() {
  const explicit = process.env.WHISPER_PYTHON?.trim();
  const candidates = [
    explicit,
    "python3.11",
    "python3.10",
    "python3.9",
    "python3.8",
    "python3",
    "/usr/bin/python3",
  ].filter((value): value is string => Boolean(value));

  for (const candidate of candidates) {
    try {
      const { stdout } = await execFileAsync(
        candidate,
        [
          "-c",
          "import sys; print(f'{sys.version_info[0]}.{sys.version_info[1]}')",
        ],
        {
          maxBuffer: 1024,
        },
      );
      const version = stdout.trim();
      const [majorString, minorString] = version.split(".");
      const major = Number(majorString);
      const minor = Number(minorString);

      if (major === 3 && minor >= 8 && minor <= 11) {
        return candidate;
      }
    } catch {
      continue;
    }
  }

  throw new Error(
    "Whisper needs Python 3.8 through 3.11. Install a supported Python version or set WHISPER_PYTHON.",
  );
}

async function hasExecutable(filePath: string) {
  try {
    await access(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function fileExists(filePath: string) {
  try {
    await access(filePath, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function buildSubprocessPath(...entries: string[]) {
  const filteredEntries = entries.filter(Boolean);

  return filteredEntries.length > 0
    ? `${filteredEntries.join(path.delimiter)}${path.delimiter}${process.env.PATH ?? ""}`
    : process.env.PATH ?? "";
}

function getWhisperModelPath() {
  return path.join(WHISPER_CACHE_DIR, `${WHISPER_MODEL}.pt`);
}

function isWhisperChecksumError(error: unknown) {
  return (
    error instanceof Error &&
    error.message.toLowerCase().includes("sha256 checksum")
  );
}

async function removeCorruptedWhisperModel() {
  await unlink(getWhisperModelPath()).catch(() => undefined);
}

function getYtDlpDownloadUrl() {
  switch (process.platform) {
    case "darwin":
      return "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_macos";
    case "linux":
      return "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp";
    case "win32":
      return "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe";
    default:
      throw new Error(`Unsupported platform: ${process.platform}`);
  }
}

function getFfmpegDownloadUrl() {
  const platform = process.platform;
  const arch = process.arch;

  if (!isSupportedFfmpegTarget(platform, arch)) {
    throw new Error(`Unsupported platform for ffmpeg: ${platform} ${arch}`);
  }

  return `https://github.com/eugeneware/ffmpeg-static/releases/download/${FFMPEG_RELEASE}/ffmpeg-${platform}-${arch}.gz`;
}

function isSupportedFfmpegTarget(platform: NodeJS.Platform, arch: string) {
  switch (platform) {
    case "darwin":
      return arch === "arm64" || arch === "x64";
    case "linux":
      return arch === "arm" || arch === "arm64" || arch === "ia32" || arch === "x64";
    case "win32":
      return arch === "ia32" || arch === "x64";
    default:
      return false;
  }
}
