# Video Downloader (TikTok)
Self-hosted TikTok video downloader web server. Android app available in a separate repo: [https://github.com/najmulnirob80/videodownloader-app](https://github.com/najmulnirob80/videodownloader-app).
The app supports sharing directly from the TikTok app (Share -> select the app) and auto-downloads the video.

Simple Node.js service that analyzes TikTok links and prepares downloadable MP4s via `yt-dlp`.

## Features
- TikTok URL validation
- Quality selection (480p / 720p / 1080p)
- Download caching with automatic cleanup

## Requirements
- Node.js 18+
- `yt-dlp`
- `ffmpeg`

Install dependencies on Ubuntu/Debian:

```bash
sudo apt update
sudo apt install -y ffmpeg python3-pip
sudo pip3 install -U yt-dlp
```

## Setup
1. Copy `.env.example` to `.env` and edit as needed.
1. Install Node dependencies.
1. Start the server.

```bash
npm install
npm start
```

Default port is `3055` (override with `PORT`).

## Configuration
Environment variables:
- `PORT`: Server port. Default `3055`.
- `HOST`: Bind address. Default `0.0.0.0`.
- `DEBUG_YTDLP`: Set to `1` to enable debug logging.
- `LOG_PATH`: Debug log file location. Default `./logs/videodownload-debug.log`.

## Notes
- This server only allows TikTok URLs by default.
- The `logs/` directory is not created automatically.
