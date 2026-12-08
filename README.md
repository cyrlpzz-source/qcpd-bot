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

The free plan also caps outbound traffic at 1 GB per day. Audio comes down at
roughly 60 MB per hour, so a bot that plays all day for several servers can run
into that; it is a plan limit, and the first thing to check if YouTube suddenly
stops answering on day two.

### Files

The container filesystem is read-only except `/data`, and a redeploy resets the
application directory. Stickies and the cookie file live under `/data` (or
`DATA_DIR`, or the system temp folder when `/data` is missing).

## YouTube blocking the server

FadeHost's containers come from datacenter IP ranges, and YouTube answers those
with *"Sign in to confirm you're not a bot"*. The bot logs it as
`could not start "...": ... Sign in to confirm you're not a bot`. Two fixes,
best first.

**A. Give the bot cookies from a Google account.** Use a spare account, not
your main one — Google can flag an account used this way.

1. In a browser signed in to that account, go to youtube.com and accept the
   cookie banner.
2. Export with a "Get cookies.txt LOCALLY" style extension, Netscape format.
3. Panel → your bot → **Files** tab → upload it as `cookies.txt` (the tab only
   shows `/data`).
4. Optional, only if you name it something else: **Settings → Environment
   variables** → `YOUTUBE_COOKIES_FILE=/data/cookies.txt` → Save.

The boot log confirms which file it took, e.g.
`cookies: loaded 56 cookies from /data/cookies.txt`. It searches `cookies.txt`
in the data directory and in the app folder, so a missing or mistyped
environment variable no longer loses the cookies. If it still says
`none configured`, the next line lists what is actually in the data directory,
which shows where the panel put the upload.

Upload into the **data** directory rather than the app folder if the file
manager offers both: the app folder is a deployment checkout and can be replaced,
while the data directory survives. The bot also keeps a working copy named
`youtube-cookies.txt` in the data directory, and yt-dlp prunes a few rows from it
on every run, so the copy is used only when no upload is present — the log marks
that case with `resuming … left by an earlier run`.

If the Files tab will not take the upload, encode it instead: run
`node split-cookies.js cookies.txt`, then paste the `cookies_b64_N.txt` files
into `YOUTUBE_COOKIES_B64_1`, `YOUTUBE_COOKIES_B64_2` ... in order. FadeHost
stores one `KEY=value` per line, so the raw file cannot be pasted as text —
that is why this route is base64.

**B. Let the bot switch YouTube player clients.** When the default client
answers with the sign-in demand, the bot retries `tv_simul`, then
`tv_embedded`, then `mweb_safari` — the only clients that still serve WebM/Opus
in yt-dlp 2026.12, so passthrough survives — and keeps whichever one played. The
log shows it as
`youtube blocked the default player client, trying tv_simul`. Set
`YTDLP_PLAYER_CLIENT` to pin one client yourself, which also stops the automatic
retries.

When every one of them refuses *with cookies loaded*, the demand is coming from
the server's IP address rather than the account, and no client choice fixes it.
The log distinguishes the two cases:

```
[bot] every Opus-capable player client was blocked (…) even with cookies — YouTube is challenging this server's IP
[bot] every Opus-capable player client was blocked (…) — cookies needed
```

Datacenter ranges are usually in the first state. The options are a different
outbound IP — a home connection, another host, another region on the same host —
or a residential proxy.

**C. Find out which clients the host's IP can use.** Set `YTDLP_PROBE=1` and
redeploy. The probe asks YouTube for one audio format per player client from
inside the container and prints the outcome next to the server's egress IP:

```
[bot] probe: egress IP 203.0.113.9
[bot] probe: tv_simul      blocked: bot check
[bot] probe: web_safari    answers, needs ffmpeg (96 mp4 mp4a.40.2)
[bot] probe: mweb_safari   answers, Opus passthrough (251 webm opus)
```

`answers, Opus passthrough` means playback works as-is. `answers, needs ffmpeg`
means put that client in `YTDLP_PLAYER_CLIENT` and the bot plays it through the
transcoding path instead, which costs CPU. Expect about 5 MB of traffic, once;
remove the variable when done.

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
| `YOUTUBE_COOKIES_FILE` | `cookies.txt` in the data or app dir | Netscape cookie file to use |
| `YOUTUBE_COOKIES`, `YOUTUBE_COOKIES_n` | — | Cookie text via environment |
| `YOUTUBE_COOKIES_B64`, `YOUTUBE_COOKIES_B64_n` | — | Base64 cookies, for panels that store one line per value |
| `YTDLP_PLAYER_CLIENT` | — | Pin a YouTube player client, e.g. `tv_simul` (disables the automatic retries) |
| `YTDLP_PROBE` | — | `1` (or a video URL) to log which player clients the host's IP can reach |
| `MAX_QUEUE` | `200` | Queue cap per server |
| `EMPTY_CHANNEL_LEAVE_MIN` | `2` | Leave after this many minutes with no listeners (`0` disables) |
| `IDLE_LEAVE_MIN` | `5` | Leave after this many minutes with nothing queued (`0` disables) |
| `STREAM_TIMEOUT_MS` | `30000` | How long to wait for first audio bytes |
| `INFO_TIMEOUT_MS` | `45000` | How long a search/playlist lookup may take |
