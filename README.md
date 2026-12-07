# QCPD Music Bot

Discord music bot (discord.js v14 + `@discordjs/voice`) built to run on
FadeHost bot hosting, including the free plan.

Playback uses **Opus passthrough**: `yt-dlp` streams the WebM/Opus track
straight into the voice socket, so nothing is decoded or re-encoded. That is
what makes it viable on a 0.25 vCPU / 256 MB sandbox. `ffmpeg` is only used
for the rare video that has no Opus format, and it is optional.

## Commands

Prefix is `!` (change with `PREFIX`).

| Command | Does |
| --- | --- |
| `!play <song>` | Searches YouTube and plays the top result |
| `!play <YouTube link>` | Plays one video |
| `!play <YouTube playlist link>` | Queues the whole playlist |
| `!queue` | Now playing + next 15 |
| `!pause` / `!resume` | Pause and resume the current track |
| `!skip` | Stop this track, start the next |
| `!stop` | Stop and clear the queue |
| `!join` / `!leave` | Voice channel control |
| `!sticky <note>` / `!unsticky` | Keeps a note reposted at the bottom of a channel (needs Manage Messages) |
| `!ping` | Gateway latency |
| `!help` | Command list |

## Run it on FadeHost

1. Push this repository to GitHub.
2. Panel → **Bots → Host a bot** → *Discord bot* → your repository.
   The **Discord bot token** field is stored as `DISCORD_TOKEN`, which this bot
   reads automatically.
3. Language stays on **Auto-detect** (it finds `package.json`), start command
   stays `npm start`.
4. Add any optional variables from `.env.example` under
   **Settings → Environment variables**, then **Deploy**.

`npm install` runs `scripts/setup-yt-dlp.js`, which downloads a standalone
yt-dlp build (no Python needed) into `bin/`. Nothing else has to be installed,
and no root access is required.

Enable **Message Content Intent** in the Discord Developer Portal or the bot
will not see commands. The bot needs **Connect** and **Speak** in the voice
channel.

### The free plan

Free bots get 256 MB RAM and 0.25 vCPU. That runs Discord plus one stream, so
the bot keeps its footprint small: one voice connection and one ffmpeg-free
stream per server, the queue is capped at 200 tracks, and it leaves voice
automatically after 2 minutes of an empty channel or 5 minutes with nothing
queued.

If you see stuttering while several servers play at once, the plan is the
limit, not the code.

### Files

The container filesystem is read-only except `/data`, and a redeploy resets the
application directory. Stickies and the cookie file live under `/data` (or
`DATA_DIR`, or the system temp folder when `/data` is missing).

## YouTube blocking the server

Datacenter IPs often get *"Sign in to confirm you're not a bot"*. Fix it with
cookies from a Google account you are willing to use for this:

1. Export cookies in Netscape format with a browser extension into `cookies.txt`.
2. Panel → your bot → **Files** → upload it under `/data`.
3. Set `YOUTUBE_COOKIES_FILE=/data/cookies.txt` and redeploy.

If the panel will not take a file that large, run `node split-cookies.js` and
paste the pieces into `YOUTUBE_COOKIES_1`, `YOUTUBE_COOKIES_2`, ... in order.

Never commit a cookie file. It holds a live Google session.

## Run it locally

```bash
npm install
copy .env.example .env   # then fill in TOKEN
npm start
```

## Configuration

All optional; defaults are in `.env.example`.

| Variable | Default | Meaning |
| --- | --- | --- |
| `DISCORD_TOKEN` / `TOKEN` | — | Bot token, `DISCORD_TOKEN` first (FadeHost) |
| `PREFIX` | `!` | Command prefix |
| `YTDLP_PATH` | `./bin/yt-dlp`, then on `PATH` | Downloader binary |
| `FFMPEG_PATH` | `ffmpeg` on `PATH`, then `ffmpeg-static` | Encoder for the fallback path |
| `DATA_DIR` | `/data`, then temp, then repo | Writable directory |
| `YOUTUBE_COOKIES_FILE` | — | Netscape cookie file to use |
| `YOUTUBE_COOKIES`, `YOUTUBE_COOKIES_n` | — | Cookie text via environment |
| `MAX_QUEUE` | `200` | Queue cap per server |
| `EMPTY_CHANNEL_LEAVE_MIN` | `2` | Leave after this many minutes with no listeners (`0` disables) |
| `IDLE_LEAVE_MIN` | `5` | Leave after this many minutes with nothing queued (`0` disables) |
| `STREAM_TIMEOUT_MS` | `30000` | How long to wait for first audio bytes |
| `INFO_TIMEOUT_MS` | `45000` | How long a search/playlist lookup may take |
