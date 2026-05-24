# Video To Insights

Turn YouTube videos into transcripts and ready-to-use AI prompts.

![Video To Insights app screenshot](public/Screenshot%202026-05-24%20at%205.08.35%E2%80%AFPM.png)

## What It Does

Video To Insights is a small local app for turning useful videos into something you can review fast.

Paste one or more YouTube links and the app will:

- download the video
- extract the audio
- transcribe the audio into text
- show the transcript in the app
- generate a ready-made prompt you can paste into an AI tool to get structured insights

Transcription is done locally with OpenAI Whisper. By default, this app uses the `base.en` model, which is a practical balance between speed and quality for English-language videos.

## Good Use Cases

- turn educational videos into readable notes
- pull key ideas from interviews and podcasts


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

## Terminal Commands

If you just want the shortest version:

```bash
git clone https://github.com/friendlyin/video-to-insights
cd video-to-insights
pnpm install
pnpm dev
```
