import { execFile } from "node:child_process";
import { constants } from "node:fs";
import {
  access,
  chmod,
  mkdir,
  readdir,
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

export type DownloadJobStatus = "queued" | "downloading";
export type AudioStatus =
  | "missing"
  | "queued"
  | "extracting"
  | "available"
  | "failed";
export type TranscriptStatus =
  | "missing"
  | "queued"
  | "transcribing"
  | "available"
  | "failed";

type DownloadJob = {
  id: string;
  url: string;
  normalizedUrl: string;
  videoId: string | null;
  status: "queued" | "downloading" | "completed" | "failed";
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  fileName?: string;
  filePath?: string;
  error?: string;
};

type AudioJob = {
  videoFileName: string;
  videoStem: string;
  status: "queued" | "extracting" | "completed" | "failed";
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  audioFileName?: string;
  audioFilePath?: string;
  error?: string;
};

type TranscriptJob = {
  videoFileName: string;
  videoStem: string;
  audioFileName: string;
  status: "queued" | "transcribing" | "completed" | "failed";
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  transcriptFileName?: string;
  transcriptFilePath?: string;
  error?: string;
};

type FailureRecord = {
  id: string;
  kind: "download" | "audio" | "transcript";
  label: string;
  message: string;
  createdAt: number;
};

type MediaManagerStore = {
  downloadJobs: Map<string, DownloadJob>;
  audioJobs: Map<string, AudioJob>;
  transcriptJobs: Map<string, TranscriptJob>;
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

export type ActiveDownload = {
  id: string;
  url: string;
  status: DownloadJobStatus;
  createdAt: number;
  startedAt?: number;
};

export type VideoRecord = {
  fileName: string;
  filePath: string;
  displayName: string;
  videoId: string | null;
  sizeBytes: number;
  modifiedAt: number;
  audioStatus: AudioStatus;
  audioFileName?: string;
  audioFilePath?: string;
  audioError?: string;
  transcriptStatus: TranscriptStatus;
  transcriptFileName?: string;
  transcriptFilePath?: string;
  transcriptError?: string;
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
  activeDownloads: ActiveDownload[];
  videos: VideoRecord[];
  recentFailures: FailureSummary[];
};

export type EnqueueDownloadsResult = {
  queuedCount: number;
  skippedUrls: string[];
  invalidUrls: string[];
};

export type QueueAudioResult = {
  status: "queued" | "available" | "extracting";
  audioFileName?: string;
  audioFilePath?: string;
};

export type QueueTranscriptResult = {
  status: "queued" | "available" | "transcribing";
  transcriptFileName?: string;
  transcriptFilePath?: string;
};

declare global {
  var __videoToInsightsMediaManager: MediaManagerStore | undefined;
}

const mediaManager =
  globalThis.__videoToInsightsMediaManager ??
  (globalThis.__videoToInsightsMediaManager = createMediaManagerStore());

export async function getMediaLibraryState(): Promise<MediaLibraryState> {
  const dependencies = await getDependencyStatuses();
  const videos = await listDownloadedVideos();
  const activeDownloads = Array.from(mediaManager.downloadJobs.values())
    .filter(isActiveDownloadJob)
    .sort((left, right) => left.createdAt - right.createdAt)
    .map((job) => ({
      id: job.id,
      url: job.url,
      status: job.status,
      createdAt: job.createdAt,
      startedAt: job.startedAt,
    }));

  return {
    dependencies,
    activeDownloads,
    videos,
    recentFailures: [...mediaManager.recentFailures].sort(
      (left, right) => right.createdAt - left.createdAt,
    ),
  };
}

export async function enqueueDownloads(
  rawUrls: string[],
): Promise<EnqueueDownloadsResult> {
  await mkdir(DOWNLOADS_DIR, { recursive: true });

  const invalidUrls: string[] = [];
  const skippedUrls: string[] = [];
  const existingVideos = await listDownloadedVideos();
  const existingVideoIds = new Set(
    existingVideos
      .map((video) => video.videoId)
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
    const alreadyQueued = Array.from(mediaManager.downloadJobs.values()).some(
      (job) =>
        (job.status === "queued" || job.status === "downloading") &&
        (job.normalizedUrl === normalizedUrl ||
          (videoId !== null && job.videoId === videoId)),
    );

    if (alreadyQueued || (videoId !== null && existingVideoIds.has(videoId))) {
      skippedUrls.push(url);
      continue;
    }

    const jobId = randomUUID();

    mediaManager.downloadJobs.set(jobId, {
      id: jobId,
      url,
      normalizedUrl,
      videoId,
      status: "queued",
      createdAt: Date.now(),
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

export async function queueAudioExtraction(
  videoFileName: string,
): Promise<QueueAudioResult> {
  await mkdir(DOWNLOADS_DIR, { recursive: true });

  const safeFileName = path.basename(videoFileName);
  const videoExtension = path.extname(safeFileName).toLowerCase();

  if (!VIDEO_EXTENSIONS.has(videoExtension)) {
    throw new Error("Only downloaded video files can be processed.");
  }

  const videoPath = path.join(DOWNLOADS_DIR, safeFileName);
  await access(videoPath, constants.R_OK).catch(() => {
    throw new Error("The selected video file is no longer available.");
  });

  const videoStem = path.basename(safeFileName, videoExtension);
  const audioPath = path.join(DOWNLOADS_DIR, `${videoStem}.mp3`);

  if (await fileExists(audioPath)) {
    return {
      status: "available",
      audioFileName: path.basename(audioPath),
      audioFilePath: path.relative(ROOT_DIR, audioPath),
    };
  }

  const existingJob = mediaManager.audioJobs.get(videoStem);
  if (existingJob?.status === "queued" || existingJob?.status === "extracting") {
    return { status: existingJob.status };
  }

  mediaManager.audioJobs.set(videoStem, {
    videoFileName: safeFileName,
    videoStem,
    status: "queued",
    createdAt: Date.now(),
  });

  scheduleAudioPump();

  return { status: "queued" };
}

export async function queueTranscriptGeneration(
  videoFileName: string,
): Promise<QueueTranscriptResult> {
  await mkdir(DOWNLOADS_DIR, { recursive: true });

  const safeFileName = path.basename(videoFileName);
  const videoExtension = path.extname(safeFileName).toLowerCase();

  if (!VIDEO_EXTENSIONS.has(videoExtension)) {
    throw new Error("Only downloaded video files can be transcribed.");
  }

  const videoStem = path.basename(safeFileName, videoExtension);
  const audioPath = path.join(DOWNLOADS_DIR, `${videoStem}.mp3`);
  const transcriptPath = path.join(DOWNLOADS_DIR, `${videoStem}${TRANSCRIPT_EXTENSION}`);

  await access(audioPath, constants.R_OK).catch(() => {
    throw new Error("Extract the audio track before starting transcription.");
  });

  if (await fileExists(transcriptPath)) {
    return {
      status: "available",
      transcriptFileName: path.basename(transcriptPath),
      transcriptFilePath: path.relative(ROOT_DIR, transcriptPath),
    };
  }

  const existingJob = mediaManager.transcriptJobs.get(videoStem);
  if (
    existingJob?.status === "queued" ||
    existingJob?.status === "transcribing"
  ) {
    return { status: existingJob.status };
  }

  mediaManager.transcriptJobs.set(videoStem, {
    videoFileName: safeFileName,
    videoStem,
    audioFileName: path.basename(audioPath),
    status: "queued",
    createdAt: Date.now(),
  });

  scheduleTranscriptPump();

  return { status: "queued" };
}

function createMediaManagerStore(): MediaManagerStore {
  return {
    downloadJobs: new Map(),
    audioJobs: new Map(),
    transcriptJobs: new Map(),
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

function isActiveDownloadJob(
  job: DownloadJob,
): job is DownloadJob & { status: DownloadJobStatus } {
  return job.status === "queued" || job.status === "downloading";
}

async function listDownloadedVideos(): Promise<VideoRecord[]> {
  await mkdir(DOWNLOADS_DIR, { recursive: true });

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

  const audioByStem = new Map<
    string,
    { fileName: string; filePath: string; modifiedAt: number }
  >();
  const transcriptByStem = new Map<
    string,
    { fileName: string; filePath: string; modifiedAt: number }
  >();

  for (const file of files) {
    const extension = path.extname(file.name).toLowerCase();
    if (!AUDIO_EXTENSIONS.has(extension)) {
      if (extension !== TRANSCRIPT_EXTENSION) {
        continue;
      }

      const stem = path.basename(file.name, extension);
      transcriptByStem.set(stem, {
        fileName: file.name,
        filePath: path.relative(ROOT_DIR, file.fullPath),
        modifiedAt: file.modifiedAt,
      });
      continue;
    }

    const stem = path.basename(file.name, extension);
    audioByStem.set(stem, {
      fileName: file.name,
      filePath: path.relative(ROOT_DIR, file.fullPath),
      modifiedAt: file.modifiedAt,
    });
  }

  const videos = files
    .filter((file) => VIDEO_EXTENSIONS.has(path.extname(file.name).toLowerCase()))
    .sort((left, right) => right.modifiedAt - left.modifiedAt);

  return videos.map((video) => {
    const extension = path.extname(video.name);
    const stem = path.basename(video.name, extension);
    const audioFile = audioByStem.get(stem);
    const audioJob = mediaManager.audioJobs.get(stem);
    const transcriptFile = transcriptByStem.get(stem);
    const transcriptJob = mediaManager.transcriptJobs.get(stem);

    let audioStatus: AudioStatus = "missing";
    let audioFileName = audioFile?.fileName;
    let audioFilePath = audioFile?.filePath;
    let audioError: string | undefined;
    let transcriptStatus: TranscriptStatus = "missing";
    let transcriptFileName = transcriptFile?.fileName;
    let transcriptFilePath = transcriptFile?.filePath;
    let transcriptError: string | undefined;

    if (audioFile) {
      audioStatus = "available";
    } else if (audioJob?.status === "queued" || audioJob?.status === "extracting") {
      audioStatus = audioJob.status;
    } else if (audioJob?.status === "failed") {
      audioStatus = "failed";
      audioError = audioJob.error;
    } else if (audioJob?.status === "completed") {
      audioFileName = audioJob.audioFileName;
      audioFilePath = audioJob.audioFilePath;
      audioStatus = audioJob.audioFilePath ? "available" : "missing";
    }

    if (transcriptFile) {
      transcriptStatus = "available";
    } else if (
      transcriptJob?.status === "queued" ||
      transcriptJob?.status === "transcribing"
    ) {
      transcriptStatus = transcriptJob.status;
    } else if (transcriptJob?.status === "failed") {
      transcriptStatus = "failed";
      transcriptError = transcriptJob.error;
    } else if (transcriptJob?.status === "completed") {
      transcriptFileName = transcriptJob.transcriptFileName;
      transcriptFilePath = transcriptJob.transcriptFilePath;
      transcriptStatus = transcriptJob.transcriptFilePath ? "available" : "missing";
    }

    return {
      fileName: video.name,
      filePath: path.relative(ROOT_DIR, video.fullPath),
      displayName: stem.replaceAll("_", " "),
      videoId: extractVideoIdFromFileStem(stem),
      sizeBytes: video.sizeBytes,
      modifiedAt: video.modifiedAt,
      audioStatus,
      audioFileName,
      audioFilePath,
      audioError,
      transcriptStatus,
      transcriptFileName,
      transcriptFilePath,
      transcriptError,
    };
  });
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

function scheduleDownloadPump() {
  if (mediaManager.downloadPumpScheduled) {
    return;
  }

  mediaManager.downloadPumpScheduled = true;

  queueMicrotask(() => {
    mediaManager.downloadPumpScheduled = false;

    while (mediaManager.activeDownloads < MAX_CONCURRENT_DOWNLOADS) {
      const nextJob = Array.from(mediaManager.downloadJobs.values())
        .filter((job) => job.status === "queued")
        .sort((left, right) => left.createdAt - right.createdAt)[0];

      if (!nextJob) {
        break;
      }

      void runDownloadJob(nextJob);
    }
  });
}

async function runDownloadJob(job: DownloadJob) {
  mediaManager.activeDownloads += 1;
  job.status = "downloading";
  job.startedAt = Date.now();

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
      job.url,
    ];

    const { stdout, stderr } = await execFileAsync(ytDlpPath, args, {
      env: {
        ...process.env,
        PYTHONIOENCODING: "utf-8",
      },
      maxBuffer: 1024 * 1024 * 10,
    });

    const savedPath = extractSavedPath(stdout);
    if (!savedPath) {
      throw new Error(stderr.trim() || "The downloaded file path was not returned.");
    }

    job.status = "completed";
    job.finishedAt = Date.now();
    job.fileName = path.basename(savedPath);
    job.filePath = path.relative(ROOT_DIR, savedPath);
    job.error = undefined;
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Unable to download the video.";

    job.status = "failed";
    job.finishedAt = Date.now();
    job.error = message;

    recordFailure({
      kind: "download",
      label: job.url,
      message,
    });
  } finally {
    mediaManager.activeDownloads -= 1;
    pruneFinishedJobs();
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
      const nextJob = Array.from(mediaManager.audioJobs.values())
        .filter((job) => job.status === "queued")
        .sort((left, right) => left.createdAt - right.createdAt)[0];

      if (!nextJob) {
        break;
      }

      void runAudioJob(nextJob);
    }
  });
}

async function runAudioJob(job: AudioJob) {
  mediaManager.activeAudioJobs += 1;
  job.status = "extracting";
  job.startedAt = Date.now();

  const videoPath = path.join(DOWNLOADS_DIR, job.videoFileName);
  const audioPath = path.join(DOWNLOADS_DIR, `${job.videoStem}.mp3`);
  const tempAudioPath = path.join(DOWNLOADS_DIR, `${job.videoStem}.partial.mp3`);

  try {
    await access(videoPath, constants.R_OK);

    if (await fileExists(audioPath)) {
      job.status = "completed";
      job.finishedAt = Date.now();
      job.audioFileName = path.basename(audioPath);
      job.audioFilePath = path.relative(ROOT_DIR, audioPath);
      job.error = undefined;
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
    });

    await rename(tempAudioPath, audioPath);

    job.status = "completed";
    job.finishedAt = Date.now();
    job.audioFileName = path.basename(audioPath);
    job.audioFilePath = path.relative(ROOT_DIR, audioPath);
    job.error = undefined;
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : "Unable to extract the audio track.";

    job.status = "failed";
    job.finishedAt = Date.now();
    job.error = message;

    await unlink(tempAudioPath).catch(() => undefined);

    recordFailure({
      kind: "audio",
      label: job.videoFileName,
      message,
    });
  } finally {
    mediaManager.activeAudioJobs -= 1;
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
      const nextJob = Array.from(mediaManager.transcriptJobs.values())
        .filter((job) => job.status === "queued")
        .sort((left, right) => left.createdAt - right.createdAt)[0];

      if (!nextJob) {
        break;
      }

      void runTranscriptJob(nextJob);
    }
  });
}

async function runTranscriptJob(job: TranscriptJob) {
  mediaManager.activeTranscriptJobs += 1;
  job.status = "transcribing";
  job.startedAt = Date.now();

  const audioPath = path.join(DOWNLOADS_DIR, job.audioFileName);
  const transcriptPath = path.join(
    DOWNLOADS_DIR,
    `${job.videoStem}${TRANSCRIPT_EXTENSION}`,
  );
  const tempOutputDir = path.join(LOCAL_TMP_DIR, `whisper-${randomUUID()}`);

  try {
    await access(audioPath, constants.R_OK);

    if (await fileExists(transcriptPath)) {
      job.status = "completed";
      job.finishedAt = Date.now();
      job.transcriptFileName = path.basename(transcriptPath);
      job.transcriptFilePath = path.relative(ROOT_DIR, transcriptPath);
      job.error = undefined;
      return;
    }

    await mkdir(tempOutputDir, { recursive: true });

    const whisperCliPath = await ensureWhisperRuntime();
    try {
      await runWhisperCli(whisperCliPath, audioPath, tempOutputDir);
    } catch (error) {
      if (!isWhisperChecksumError(error)) {
        throw error;
      }

      await removeCorruptedWhisperModel();
      await runWhisperCli(whisperCliPath, audioPath, tempOutputDir);
    }

    const tempTranscriptPath = path.join(
      tempOutputDir,
      `${job.videoStem}${TRANSCRIPT_EXTENSION}`,
    );
    await access(tempTranscriptPath, constants.R_OK).catch(() => {
      throw new Error("Whisper did not produce a transcript file.");
    });

    await rename(tempTranscriptPath, transcriptPath);

    job.status = "completed";
    job.finishedAt = Date.now();
    job.transcriptFileName = path.basename(transcriptPath);
    job.transcriptFilePath = path.relative(ROOT_DIR, transcriptPath);
    job.error = undefined;
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Unable to transcribe the audio.";

    job.status = "failed";
    job.finishedAt = Date.now();
    job.error = message;

    recordFailure({
      kind: "transcript",
      label: job.videoFileName,
      message,
    });
  } finally {
    mediaManager.activeTranscriptJobs -= 1;
    await rm(tempOutputDir, { recursive: true, force: true }).catch(
      () => undefined,
    );
    scheduleTranscriptPump();
  }
}

async function runWhisperCli(
  whisperCliPath: string,
  audioPath: string,
  outputDir: string,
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
  });
}

function pruneFinishedJobs() {
  const finishedJobs = Array.from(mediaManager.downloadJobs.values())
    .filter((job) => job.status === "completed" || job.status === "failed")
    .sort((left, right) => (right.finishedAt ?? 0) - (left.finishedAt ?? 0));

  for (const job of finishedJobs.slice(25)) {
    mediaManager.downloadJobs.delete(job.id);
  }
}

function recordFailure(failure: Omit<FailureRecord, "id" | "createdAt">) {
  mediaManager.recentFailures.unshift({
    ...failure,
    id: randomUUID(),
    createdAt: Date.now(),
  });
  mediaManager.recentFailures = mediaManager.recentFailures.slice(0, MAX_FAILURES);
}

function extractSavedPath(stdout: string) {
  return stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .at(-1);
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
