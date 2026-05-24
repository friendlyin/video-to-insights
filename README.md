# Video To Insights

Turn YouTube videos into transcripts and ready-to-use AI prompts.

![Video To Insights app screenshot](public/Screenshot%202026-05-24%20at%205.08.35%E2%80%AFPM.png)

## What It Does

Video To Insights is a small local app for turning useful videos into something you can work with fast.

Paste one or more YouTube links and the app will:

- download the video
- extract the audio
- transcribe the audio into text
- show the transcript in the app
- generate a ready-made prompt you can paste into an AI tool to get structured insights

Everything runs through one queue. You can pause a video, continue it later, or delete it at any stage.

Transcription is done locally with OpenAI Whisper. By default, this app uses the `base.en` model, which is a practical balance between speed and quality for English-language videos.

## Good Use Cases

- turn educational videos into readable notes
- pull key ideas from interviews and podcasts
- prepare transcripts for research or content review
- create a clean prompt for an AI agent to summarize lessons, principles, examples, and practical guidance

## What You Get

For completed videos, the app gives you:

- the plain transcript
- a copy button for the transcript
- an "Instruction for agent" view
- a copy button for that instruction

The instruction is designed to help an AI tool return:

- a short summary
- topics covered in order
- principles and frameworks, when present
- practical guidance, when present
- cases and examples, when present

## Install Locally

### Requirements

- Node.js `20.9+`
- `pnpm`
- Python `3.8` to `3.11` for transcription

### 1. Clone the project

```bash
git clone https://github.com/friendlyin/video-to-insights
cd video-to-insights
```

### 2. Install dependencies

```bash
pnpm install
```

### 3. Start the app

```bash
pnpm dev
```

Open `http://localhost:3000` in your browser.

## First Run Notes

- Downloaded files are saved in `downloads/`
- The app fetches its helper tools automatically when needed
- The first transcription can take longer because Whisper and its model may need to be installed

## Typical Flow

1. Paste YouTube links into the app.
2. Let the queue process each video.
3. Open the transcript when it is ready.
4. Copy the transcript or the AI instruction.
5. Paste the instruction into your AI tool of choice.

## Terminal Commands

If you just want the shortest version:

```bash
git clone https://github.com/friendlyin/video-to-insights
cd video-to-insights
pnpm install
pnpm dev
```
