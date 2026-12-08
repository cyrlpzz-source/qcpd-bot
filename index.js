"use strict";

require("dotenv").config();

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn, spawnSync } = require("child_process");

const {
  Client,
  GatewayIntentBits,
  ActivityType,
  PermissionsBitField,
} = require("discord.js");

const {
  joinVoiceChannel,
  createAudioPlayer,
  createAudioResource,
  AudioPlayerStatus,
  VoiceConnectionStatus,
  StreamType,
  entersState,
} = require("@discordjs/voice");

/* =========================================================
   CONFIG
   FadeHost runs the bot as a non-root user on a read-only
   filesystem; /data is the only directory that survives a
   redeploy, so every file the bot writes goes there.
========================================================= */

function intEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function isWritableDir(dir) {
  if (!dir) return false;
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

const DATA_DIR =
  [process.env.DATA_DIR, "/data", os.tmpdir(), __dirname].find(isWritableDir) ||
  os.tmpdir();

const COOKIE_FILE = path.join(DATA_DIR, "youtube-cookies.txt");
const STICKY_FILE = process.env.STICKY_PATH || path.join(DATA_DIR, "stickies.json");

// Deploy logs need something that identifies the build, or a stale container
// and a new one with broken cookies look identical.
const APP_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8")).version || "unknown";
  } catch {
    return "unknown";
  }
})();

const BOT_TOKEN = process.env.TOKEN || process.env.DISCORD_TOKEN || "";
const PREFIX = (process.env.PREFIX || "!").slice(0, 3);

const MAX_QUEUE = intEnv("MAX_QUEUE", 200);
const STREAM_TIMEOUT_MS = intEnv("STREAM_TIMEOUT_MS", 30000);
const INFO_TIMEOUT_MS = intEnv("INFO_TIMEOUT_MS", 45000);
const EMPTY_CHANNEL_LEAVE_MS = intEnv("EMPTY_CHANNEL_LEAVE_MIN", 2) * 60000;
const IDLE_LEAVE_MS = intEnv("IDLE_LEAVE_MIN", 5) * 60000;

const log = (...args) => console.log("[bot]", ...args);
const logError = (...args) => console.error("[bot]", ...args);

/* =========================================================
   TOOLING DETECTION
   The bot downloads its own yt-dlp at install time
   (scripts/setup-yt-dlp.js) because bot hosting sandboxes
   have no package manager. ffmpeg is optional: it is only
   needed for streams without an Opus track.
========================================================= */

function which(bin) {
  const probe = spawnSync(process.platform === "win32" ? "where" : "which", [bin], {
    encoding: "utf8",
  });
  return probe.status === 0 ? probe.stdout.trim().split(/\r?\n/)[0] : null;
}

function resolveBinary(explicit, packaged, onPath) {
  return [explicit, packaged, onPath].find((candidate) => candidate && fs.existsSync(candidate)) || null;
}

const YTDLP = resolveBinary(
  process.env.YTDLP_PATH,
  path.join(__dirname, "bin", process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp"),
  which("yt-dlp")
);

function optionalRequire(id) {
  try {
    return require(id);
  } catch {
    return null;
  }
}

const FFMPEG = resolveBinary(process.env.FFMPEG_PATH, which("ffmpeg"), optionalRequire("ffmpeg-static"));

const HAS_OPUS_ENCODER = Boolean(
  optionalRequire("@discordjs/opus") || optionalRequire("opusscript")
);

const CAN_TRANSCODE = Boolean(FFMPEG && HAS_OPUS_ENCODER);

function run(binary, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`${path.basename(binary)} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdout = stdout.slice(0, 12 * 1024 * 1024) + chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.length < 64 * 1024) stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

// yt-dlp caches the YouTube player JS it needs to sign requests under
// ~/.cache, which does not exist on a read-only container, and it needs a JS
// runtime to solve the current signature challenge. Both are probed rather
// than assumed, so an older yt-dlp that rejects a flag is still usable.
const CACHE_DIR = path.join(DATA_DIR, "yt-dlp-cache");

try {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
} catch {
  /* yt-dlp falls back to its own default */
}

async function detectYtDlpFlags() {
  // Each group lists alternatives, best first; the first one this yt-dlp
  // accepts is kept so later probes build on a known-good set.
  const groups = [
    [["--cache-dir", CACHE_DIR]],
    [
      ["--js-runtimes", `node:${process.execPath}`, "--remote-components", "ejs:github"],
      ["--js-runtimes", "node"],
    ],
  ];

  const accepted = [];
  for (const alternatives of groups) {
    for (const group of alternatives) {
      const flags = [...accepted, ...group];
      let acceptedGroup = false;
      try {
        acceptedGroup = (await run(YTDLP, [...flags, "--version"], 30000)).code === 0;
      } catch (error) {
        logError("yt-dlp flag probe failed:", error.message);
      }
      if (acceptedGroup) {
        accepted.push(...group);
        break;
      }
    }
  }
  return accepted;
}

let ytFlags = [];

/* =========================================================
   YOUTUBE COOKIES
========================================================= */

function readCookieEnv() {
  // FadeHost's environment table is one KEY=value per line, so a raw
  // cookies.txt cannot be entered there; the base64 form can.
  const b64 = collectEnvParts("YOUTUBE_COOKIES_B64");
  if (b64) {
    const decoded = Buffer.from(b64.replace(/\s+/g, ""), "base64").toString("utf8");
    if (!/\t/.test(decoded)) {
      logError("cookies: YOUTUBE_COOKIES_B64 did not decode to a cookies.txt — paste it again without edits");
      return "";
    }
    return decoded;
  }

  const raw = collectEnvParts("YOUTUBE_COOKIES");
  if (!raw) return "";
  // Numbered pieces are joined with newlines because a form field cannot hold them.
  return /\t/.test(raw) ? raw : raw.replace(/\\n/g, "\n");
}

function collectEnvParts(prefix) {
  const numbered = Object.keys(process.env)
    .filter((key) => new RegExp(`^${prefix}_\\d+$`).test(key))
    .sort((a, b) => Number(a.split("_").pop()) - Number(b.split("_").pop()))
    .map((key) => (process.env[key] || "").trim());

  if (numbered.some(Boolean)) return numbered.join("");
  return (process.env[prefix] || "").trim();
}

// A panel upload can land in the data dir or the app checkout, and one mistyped
// character in the environment table hides the whole file, so the usual names
// are tried before the variable alone decides whether cookies exist. Ranked so a
// real upload beats the copy below, which yt-dlp prunes a little on every run.
function findCookieFiles() {
  const configured = (process.env.YOUTUBE_COOKIES_FILE || "").trim();
  const candidates = [
    configured,
    path.join(DATA_DIR, "cookies.txt"),
    path.join(__dirname, "cookies.txt"),
    COOKIE_FILE,
  ].filter(Boolean);

  const found = [];
  for (const candidate of candidates) {
    try {
      if (!fs.statSync(candidate).isFile()) continue;
      if (!found.includes(candidate)) found.push(candidate);
    } catch { /* not there */ }
  }
  if (!found.length && configured) logError(`cookies: ${configured} was set but is not a file here`);
  return found;
}

// Row count plus a Google check, so the log distinguishes "wrong file" from
// "right file, signed out" without claiming more than a jar yt-dlp has rewritten
// can support: LOGIN_INFO is the only true sign-in marker and write-back drops it.
function describeCookieFile(file) {
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return "unreadable";
  }
  const rows = text.split("\n").filter((line) => line && (!line.startsWith("#") || line.startsWith("#HttpOnly_")));
  const google = /\t(SID|HSID|SSID|SAPISID|LOGIN_INFO|__Secure-[13]PSID)\t/.test(text);
  return `${rows.length} ${rows.length === 1 ? "cookie" : "cookies"}${google ? "" : ", no Google cookies here"}`;
}

// Where the file manager actually put the upload is the one question a log can
// answer for us; names only, never contents.
function listDataDir() {
  try {
    const names = fs.readdirSync(DATA_DIR).filter((name) => !name.startsWith(".yt-meta-"));
    if (!names.length) return;
    const shown = names.slice(0, 15).join(", ");
    log(`cookies: files in ${DATA_DIR}: ${shown}${names.length > 15 ? ` (+${names.length - 15} more)` : ""}`);
  } catch { /* unreadable directory */ }
}

function writeCookieFile() {
  const found = findCookieFiles();
  // The copy is the jar yt-dlp left behind, and it throws away rows on every
  // run, so an upload or an environment value both outrank it.
  const fromFile = found.find((file) => path.resolve(file) !== path.resolve(COOKIE_FILE)) || "";
  const raw = fromFile ? "" : readCookieEnv();
  try {
    if (fromFile) {
      if (path.resolve(fromFile) !== path.resolve(COOKIE_FILE)) {
        fs.copyFileSync(fromFile, COOKIE_FILE);
        fs.chmodSync(COOKIE_FILE, 0o600);
      }
      // Naming the runners-up shows whether a deploy wiped the upload.
      const others = found
        .filter((file) => file !== fromFile)
        .map((file) => `${file} (${describeCookieFile(file)})`)
        .join(", ");
      log(`cookies: loaded ${describeCookieFile(fromFile)} from ${fromFile}${others ? ` | also present: ${others}` : ""}`);
      return true;
    }

    if (raw) {
      fs.writeFileSync(COOKIE_FILE, raw, { encoding: "utf8", mode: 0o600 });
      log(`cookies: wrote ${raw.length} bytes to ${COOKIE_FILE}`);
      return true;
    }

    if (found.length) {
      log(`cookies: resuming ${describeCookieFile(COOKIE_FILE)} from ${COOKIE_FILE}, left by an earlier run`);
      return true;
    }

    log("cookies: none configured, running anonymously");
    listDataDir();
    return false;
  } catch (error) {
    logError("cookies: could not prepare cookie file:", error.message);
    return false;
  }
}

let cookiesReady = false;

/* =========================================================
   YOUTUBE LOOKUPS
========================================================= */

// Escape hatch for hosts whose IP YouTube has flagged: pin one player client
// instead of letting the bot work out which one answers.
const PLAYER_CLIENT = (process.env.YTDLP_PLAYER_CLIENT || "").trim();

// The bot check is per client as well as per IP, so when the default client
// demands a sign-in these sometimes answer. Checked against yt-dlp 2026.12.06:
// these three are the only clients that still list WebM/Opus, so they are the
// only ones passthrough can use. The first that plays is kept for the rest of
// the process, so the failed attempts are paid once.
const CLIENT_FALLBACKS = ["tv_simul", "tv_embedded", "mweb_safari"];
let activeClient = PLAYER_CLIENT;

// The stream command can name the track it is downloading, which saves a
// second yt-dlp run (several seconds and a whole YouTube page) per link.
// Builds older than the 2023 print options have it switched off at startup.
let canPrintMeta = true;
const META_TEMPLATE = "%(id)s\t%(title)s\t%(duration)s";
let metaSeq = 0;

function supportsMetaPrint(version) {
  const parts = String(version).split(/[.\s]+/).map((part) => Number.parseInt(part, 10));
  if (!parts.length || !Number.isFinite(parts[0])) return false;
  return parts[0] > 2023 || (parts[0] === 2023 && Number.isFinite(parts[1]) && parts[1] >= 7);
}

function readMeta(file) {
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return null; // not flushed yet, or the flag was ignored
  }
  try {
    fs.unlinkSync(file);
  } catch {
    /* already gone */
  }
  const [id, title, duration] = text.trim().split("\t");
  if (!title || title === "NA") return null;
  const seconds = Number.parseInt(duration, 10);
  return {
    id: id && id !== "NA" ? id : "",
    title: title.trim(),
    duration: Number.isFinite(seconds) && seconds > 0 ? seconds : null,
  };
}

// A hard kill mid-stream is the only way these survive, and /data is small.
function sweepMetaFiles() {
  try {
    for (const name of fs.readdirSync(DATA_DIR)) {
      if (name.startsWith(".yt-meta-")) fs.unlinkSync(path.join(DATA_DIR, name));
    }
  } catch {
    /* nothing readable to clean */
  }
}

function baseArgs(extra = []) {
  const args = ["--no-warnings", "--no-progress", ...extra, ...ytFlags];
  if (activeClient) args.push("--extractor-args", `youtube:player_client=${activeClient}`);
  if (cookiesReady) args.push("--cookies", COOKIE_FILE);
  return args;
}

/* =========================================================
   PLAYER CLIENT PROBE
========================================================= */

// Whether YouTube trusts this host's IP is a property of the network, not of
// the code, and a panel offers no shell to test it from. The probe asks each
// client for one audio format and reports what came back, so the answer ends
// up in the deploy log. Costs roughly a page per client, once, on request.
const PROBE_URL = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
const PROBE_CLIENTS = [
  "default",
  "web",
  "web_safari",
  "web_embedded",
  "mweb",
  "mweb_safari",
  "tv",
  "tv_simul",
  "tv_embedded",
  "android",
  "android_vr",
  "ios",
];

async function probePlayerClients() {
  const setting = (process.env.YTDLP_PROBE || "").trim();
  if (!setting) return;
  if (!YTDLP) {
    logError("probe: yt-dlp missing, nothing to probe");
    return;
  }
  const target = /^https?:\/\//.test(setting) ? setting : PROBE_URL;
  const egress = await fetch("https://api.ipify.org")
    .then((response) => response.text())
    .catch(() => "unknown");
  log(`probe: egress IP ${egress}`);
  for (const client of PROBE_CLIENTS) {
    const args = [
      "--no-warnings",
      "--no-progress",
      "--no-playlist",
      "-f",
      // Muxed-only clients still carry usable audio once ffmpeg splits it out,
      // so an empty audio-only request is not the same as a client that failed.
      "bestaudio/best",
      "--print",
      "%(format_id)s %(ext)s %(acodec)s",
      ...ytFlags,
    ];
    if (client !== "default") args.push("--extractor-args", `youtube:player_client=${client}`);
    if (cookiesReady) args.push("--cookies", COOKIE_FILE);
    const outcome = await run(YTDLP, args.concat(["--", target]), 25000).then(
      ({ code, stdout, stderr }) => {
        const lastLine = (text) => text.trim().split("\n").filter(Boolean).pop() || "";
        if (code === 0) {
          const line = lastLine(stdout);
          return /opus/i.test(line) ? `answers, Opus passthrough (${line})` : `answers, needs ffmpeg (${line})`;
        }
        if (/sign in to confirm/i.test(stderr)) return "blocked: bot check";
        if (/no video formats|Requested format is not available/i.test(stderr)) return "no audio format offered";
        return `failed: ${(lastLine(stderr) || `exit ${code}`).slice(0, 120)}`;
      },
      () => "timed out",
    );
    log(`probe: ${client.padEnd(12)} ${outcome}`);
  }
  log("probe: put the first client that answers into YTDLP_PLAYER_CLIENT");
}

async function ytJson(args, target) {
  const { code, stdout, stderr } = await run(YTDLP, baseArgs(args).concat(["--", target]), INFO_TIMEOUT_MS);
  if (code !== 0) throw new Error(stderr.trim().split("\n").slice(-2).join(" ") || `yt-dlp exited with ${code}`);
  return JSON.parse(stdout);
}

async function searchYouTube(query) {
  const data = await ytJson(["--flat-playlist", "-J"], `ytsearch1:${query}`);
  const entry = data && Array.isArray(data.entries) ? data.entries[0] : null;
  if (!entry || !entry.id) return null;
  return toTrack(entry);
}

async function getVideoInfo(url) {
  const info = await ytJson(["--no-playlist", "-J"], url);
  if (!info || info._type === "playlist" || !info.id) return null;
  return toTrack(info, info.webpage_url || url);
}

async function getPlaylist(url) {
  const data = await ytJson(["--flat-playlist", "-J"], url);
  if (!data || !Array.isArray(data.entries)) return [];
  return data.entries
    .filter((entry) => entry && entry.id)
    .slice(0, MAX_QUEUE)
    .map(toTrack);
}

function toTrack(entry, url) {
  return {
    id: entry.id,
    title: entry.title || entry.fulltitle || "Unknown title",
    url: url || `https://www.youtube.com/watch?v=${entry.id}`,
    duration: entry.duration || null,
  };
}

// A bare link starts with no title until the stream reports one; a track
// queued behind another can still be nameless when the queue is printed.
function titleOf(track) {
  return (track && String(track.title || "").trim()) || "Unknown title";
}

function isUrl(input) {
  try {
    const url = new URL(input);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function hostOf(input) {
  try {
    return new URL(input).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

function isYouTubeUrl(input) {
  if (!isUrl(input)) return false;
  const host = hostOf(input);
  return host === "youtube.com" || host === "youtu.be" || host.endsWith(".youtube.com") || host === "music.youtube.com";
}

function isPlaylistUrl(input) {
  if (!isYouTubeUrl(input)) return false;
  try {
    return new URL(input).searchParams.has("list");
  } catch {
    return false;
  }
}

/* =========================================================
   AUDIO PIPELINE
   Preferred path is Opus passthrough:

     yt-dlp -> WebM/Opus -> @discordjs/voice -> Discord

   No decode, no re-encode, so a 0.25 vCPU sandbox keeps up.
   The ffmpeg path below only runs for the rare video with no
   Opus format, and needs a real CPU to stay realtime.
========================================================= */

const SOURCE_ATTEMPTS = [
  {
    format: "bestaudio[ext=webm][acodec=opus]",
    inputType: StreamType.WebmOpus,
    transcode: false,
  },
  {
    format: "bestaudio[ext=opus][acodec=opus]",
    inputType: StreamType.OggOpus,
    transcode: false,
  },
  {
    format: "bestaudio/best",
    inputType: StreamType.Raw,
    transcode: true,
  },
];

function startAudioStream(url, attempt) {
  return new Promise((resolve, reject) => {
    // Only the passthrough attempts carry a container header yt-dlp can name
    // before the download; the transcode attempt pipes through ffmpeg anyway.
    const metaFile = canPrintMeta && !attempt.transcode
      ? path.join(DATA_DIR, `.yt-meta-${process.pid}-${++metaSeq}.txt`)
      : null;
    const ytArgs = baseArgs([
      "--no-playlist",
      "-f",
      attempt.format,
      ...(metaFile ? ["--no-simulate", "--print-to-file", META_TEMPLATE, metaFile] : []),
      "-o",
      "-",
    ]);
    const yt = spawn(YTDLP, ytArgs.concat(["--", url]), { stdio: ["ignore", "pipe", "pipe"] });

    let ffmpeg = null;
    let audio = yt.stdout;
    let stderr = "";
    let settled = false;

    if (attempt.transcode) {
      ffmpeg = spawn(
        FFMPEG,
        ["-hide_banner", "-loglevel", "error", "-i", "pipe:0", "-vn", "-ac", "2", "-ar", "48000", "-f", "s16le", "pipe:1"],
        { stdio: ["pipe", "pipe", "pipe"] }
      );
      yt.stdout.on("error", () => {});
      ffmpeg.stdin.on("error", () => {});
      yt.stdout.pipe(ffmpeg.stdin);
      audio = ffmpeg.stdout;
    }

    const kill = () => {
      for (const child of [yt, ffmpeg]) {
        try {
          if (child && !child.killed) child.kill("SIGKILL");
        } catch {
          /* already gone */
        }
      }
      if (metaFile) {
        try {
          fs.unlinkSync(metaFile);
        } catch {
          /* already gone */
        }
      }
    };

    const fail = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      kill();
      reject(error);
    };

    const timer = setTimeout(
      () => fail(new Error(`no audio data within ${Math.round(STREAM_TIMEOUT_MS / 1000)}s${tail(stderr)}`)),
      STREAM_TIMEOUT_MS
    );

    const summary = (label) => fail(streamError(label, stderr));

    yt.stderr.on("data", (chunk) => {
      if (stderr.length < 32 * 1024) stderr += chunk.toString("utf8");
    });
    if (ffmpeg) ffmpeg.stderr.on("data", (chunk) => {
      if (stderr.length < 32 * 1024) stderr += chunk.toString("utf8");
    });

    audio.on("error", (error) => fail(error));
    audio.on("close", () => {
      if (!settled) summary("audio stream closed before any data");
    });

    // The first chunk is the container header, so hand it back to the
    // stream instead of dropping it after resolving.
    const onFirstData = (chunk) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      audio.removeListener("data", onFirstData);
      audio.pause();
      audio.unshift(chunk);
      resolve({ stream: audio, inputType: attempt.inputType, kill, meta: metaFile ? readMeta(metaFile) : null });
    };
    audio.on("data", onFirstData);

    yt.on("error", (error) => fail(error));
    if (ffmpeg) ffmpeg.on("error", (error) => fail(error));

    yt.on("close", (code) => {
      if (settled || code === 0) return;
      if (/Requested format is not available/i.test(stderr)) {
        fail(Object.assign(new Error("format unavailable"), { retryNextFormat: true }));
        return;
      }
      summary(`yt-dlp exited with code ${code}`);
    });
  });
}

function tail(text) {
  const last = (text || "").trim().split("\n").filter(Boolean).slice(-1)[0];
  return last ? `: ${last.slice(0, 240)}` : "";
}

// yt-dlp's own words decide what the caller may still do about the failure.
function streamError(label, stderr) {
  const error = new Error(`${label}${tail(stderr)}`);
  if (/sign in to confirm you.?re not a bot|not a bot/i.test(stderr)) error.botCheck = true;
  if (/Requested format is not available/i.test(stderr)) error.retryNextFormat = true;
  return error;
}

async function openTrackStream(url) {
  while (true) {
    try {
      return await openTrackFormats(url);
    } catch (error) {
      if (!error.botCheck || PLAYER_CLIENT) throw error;
      // With activeClient still "" indexOf gives -1, so the whole list is ahead.
      const remaining = CLIENT_FALLBACKS.slice(CLIENT_FALLBACKS.indexOf(activeClient) + 1);
      if (!remaining.length) {
        log(
          `every Opus-capable player client was blocked (${["default", ...CLIENT_FALLBACKS].join(", ")})${
            cookiesReady ? " even with cookies — YouTube is challenging this server's IP" : " — cookies needed"
          }`,
        );
        throw error;
      }
      const blocked = activeClient || "the default player client";
      activeClient = remaining[0];
      log(`youtube blocked ${blocked}, trying ${activeClient}`);
    }
  }
}

async function openTrackFormats(url) {
  let lastError = null;
  for (const attempt of SOURCE_ATTEMPTS) {
    if (attempt.transcode && !CAN_TRANSCODE) continue;
    try {
      return await startAudioStream(url, attempt);
    } catch (error) {
      lastError = error;
      if (!error.retryNextFormat) throw error;
      log(`format ${attempt.format} unavailable, trying the next source`);
    }
  }
  throw lastError || new Error("no usable audio source");
}

/* =========================================================
   PER-GUILD PLAYBACK
========================================================= */

class MusicSession {
  constructor(guildId) {
    this.guildId = guildId;
    this.player = createAudioPlayer();
    this.connection = null;
    this.channelId = null;
    this.queue = [];
    this.current = null;
    this.process = null;
    this.token = 0;
    this.starting = false;
    this.failures = 0;
    this.lastError = null;
    this.pausedForEmptyRoom = false;
    this.destroyed = false;
    this.timers = {};

    this.player.on(AudioPlayerStatus.Playing, () => {
      this.failures = 0;
    });

    // The only place playback advances. Commands stop the player and let
    // this event pick the next track, so nothing can double-start a stream.
    this.player.on(AudioPlayerStatus.Idle, () => {
      this.killProcess();
      this.current = null;
      this.playNext().catch((error) => logError("advance error:", error.message));
    });

    this.player.on("error", (error) => {
      this.failures++;
      logError(`player error in guild ${this.guildId}:`, error.message);
    });
  }

  setTimer(name, fn, ms) {
    clearTimeout(this.timers[name]);
    this.timers[name] = setTimeout(() => {
      this.timers[name] = null;
      fn();
    }, ms);
  }

  clearTimer(name) {
    clearTimeout(this.timers[name]);
    this.timers[name] = null;
  }

  clearTimers() {
    for (const name of Object.keys(this.timers)) this.clearTimer(name);
  }

  get connectionReady() {
    return this.connection && this.connection.state.status === VoiceConnectionStatus.Ready;
  }

  async connect(voiceChannel, guild) {
    if (this.connectionReady && this.channelId === voiceChannel.id) return;

    if (this.connection) {
      try {
        this.connection.destroy();
      } catch {
        /* ignore */
      }
      this.connection = null;
    }

    const connection = joinVoiceChannel({
      channelId: voiceChannel.id,
      guildId: guild.id,
      adapterCreator: guild.voiceAdapterCreator,
      selfDeaf: true,
      selfMute: false,
    });

    this.connection = connection;
    this.channelId = voiceChannel.id;
    connection.subscribe(this.player);

    connection.on(VoiceConnectionStatus.Disconnected, async () => {
      if (this.destroyed) return;
      // Discord uses Disconnected for both reconnects and being kicked/moved;
      // only give up if it does not start re-signalling within 5s.
      try {
        await Promise.race([
          entersState(connection, VoiceConnectionStatus.Signalling, 5000),
          entersState(connection, VoiceConnectionStatus.Connecting, 5000),
        ]);
      } catch {
        this.leave();
      }
    });

    connection.on(VoiceConnectionStatus.Error, (event) => {
      logError(`voice error in guild ${this.guildId}:`, event.error ? event.error.message : "unknown");
    });

    await entersState(connection, VoiceConnectionStatus.Ready, 25000);
    log(`guild ${this.guildId}: joined #${voiceChannel.name}`);
  }

  enqueue(track) {
    if (this.queue.length >= MAX_QUEUE) return false;
    this.queue.push(track);
    return true;
  }

  async playNext() {
    if (this.destroyed || this.starting) return null;

    if (this.failures >= 4) {
      this.queue = [];
      this.failures = 0;
      logError(`guild ${this.guildId}: stopped after 4 failed tracks`);
      return null;
    }

    const track = this.queue.shift();
    if (!track) {
      this.current = null;
      this.scheduleIdleLeave();
      return null;
    }

    this.starting = true;
    this.current = track;
    this.lastError = null;
    const token = ++this.token;

    try {
      const audio = await openTrackStream(track.url);
      if (token !== this.token) {
        audio.kill();
        this.starting = false;
        // A skip can land while this track is still loading. The Idle event
        // that would advance fires before `starting` clears, so do it here.
        if (!this.destroyed && !this.current && this.queue.length) {
          this.setTimer("advance", () => this.playNext().catch(() => {}), 50);
        }
        return null;
      }
      if (audio.meta) {
        if (audio.meta.title) track.title = audio.meta.title;
        if (audio.meta.duration && !track.duration) track.duration = audio.meta.duration;
        if (audio.meta.id && !track.id) track.id = audio.meta.id;
      }
      this.process = audio;
      this.player.play(
        createAudioResource(audio.stream, { inputType: audio.inputType, inlineVolume: false })
      );
      log(`guild ${this.guildId}: playing "${titleOf(track)}" (${audio.inputType})`);
    } catch (error) {
      this.current = null;
      this.lastError = error;
      this.failures++;
      logError(`guild ${this.guildId}: could not start "${titleOf(track)}": ${error.message}`);
      this.starting = false;
      if (token === this.token && this.queue.length) {
        this.setTimer("advance", () => this.playNext().catch(() => {}), 300);
      }
      return null;
    }

    this.starting = false;
    return track;
  }

  killProcess() {
    if (this.process) {
      try {
        this.process.kill();
      } catch {
        /* ignore */
      }
      this.process = null;
    }
  }

  // Stops the current track; the Idle event queues up whatever is next.
  stopCurrent() {
    this.token++;
    this.killProcess();
    this.pausedForEmptyRoom = false;
    try {
      this.player.stop(true);
    } catch {
      /* ignore */
    }
    this.current = null;
  }

  scheduleIdleLeave() {
    if (!IDLE_LEAVE_MS || !this.connection) return;
    this.setTimer("idle", () => {
      if (!this.current && !this.queue.length) {
        log(`guild ${this.guildId}: idle, leaving voice`);
        this.leave();
      } else {
        this.scheduleIdleLeave();
      }
    }, IDLE_LEAVE_MS);
  }

  onChannelEmpty() {
    if (this.player.state.status === AudioPlayerStatus.Playing) {
      this.player.pause(true);
      this.pausedForEmptyRoom = true;
    }
    if (!EMPTY_CHANNEL_LEAVE_MS || this.timers.room) return;
    this.setTimer("room", () => {
      log(`guild ${this.guildId}: voice channel was empty, leaving`);
      this.leave();
    }, EMPTY_CHANNEL_LEAVE_MS);
  }

  onChannelActive() {
    this.clearTimer("room");
    if (this.pausedForEmptyRoom) {
      this.player.unpause();
      this.pausedForEmptyRoom = false;
    }
    this.scheduleIdleLeave();
  }

  leave() {
    this.queue = [];
    this.stopCurrent();
    this.clearTimers();
    if (this.connection) {
      try {
        this.connection.destroy();
      } catch {
        /* ignore */
      }
      this.connection = null;
      this.channelId = null;
    }
  }

  destroy() {
    this.destroyed = true;
    this.leave();
  }
}

const sessions = new Map();

function getSession(guildId) {
  let session = sessions.get(guildId);
  if (!session) {
    session = new MusicSession(guildId);
    sessions.set(guildId, session);
  }
  return session;
}

/* =========================================================
   STICKY NOTES
========================================================= */

let stickies = {};
const stickyTimers = new Map();

function loadStickies() {
  try {
    if (fs.existsSync(STICKY_FILE)) stickies = JSON.parse(fs.readFileSync(STICKY_FILE, "utf8"));
  } catch (error) {
    logError("stickies: unreadable file, starting empty:", error.message);
    stickies = {};
  }
}

function saveStickies() {
  try {
    const tmp = `${STICKY_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(stickies, null, 2));
    fs.renameSync(tmp, STICKY_FILE);
  } catch (error) {
    logError("stickies: save failed:", error.message);
  }
}

async function repostSticky(channel) {
  const sticky = stickies[channel.id];
  if (!sticky) return;

  try {
    if (sticky.lastMessageId) {
      const old = await channel.messages.fetch(sticky.lastMessageId).catch(() => null);
      if (old) await old.delete().catch(() => {});
    }
    const sent = await channel.send(`📌 **Sticky note**\n${sticky.content}`);
    sticky.lastMessageId = sent.id;
    saveStickies();
  } catch (error) {
    logError("stickies: repost failed:", error.message);
  }
}

function scheduleSticky(channel) {
  if (!stickies[channel.id]) return;
  clearTimeout(stickyTimers.get(channel.id));
  stickyTimers.set(
    channel.id,
    setTimeout(() => {
      stickyTimers.delete(channel.id);
      repostSticky(channel).catch(() => {});
    }, 2000)
  );
}

/* =========================================================
   DISCORD
========================================================= */

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildVoiceStates,
  ],
});

const NO_DOWNLOADER =
  "I can't reach YouTube right now: the downloader is not installed. Set `YTDLP_PATH` or run `npm run setup-yt-dlp`.";

function respond(message, text) {
  const body = String(text).slice(0, 1900);
  return message.reply(body).catch(async (error) => {
    logError("reply failed:", error.message);
    await message.channel.send(body).catch(() => {});
  });
}

function explainYouTubeError(error) {
  const text = String(error && error.message ? error.message : error);
  if (/sign in to confirm you.?re not a bot|not a bot|cookies/i.test(text)) {
    if (cookiesReady) {
      return "YouTube is running a human check on this server even with cookies loaded. Try again in a minute — if it keeps happening the host IP needs changing.";
    }
    return "YouTube wants to verify this server isn't a bot. Add account cookies with `YOUTUBE_COOKIES` or `YOUTUBE_COOKIES_FILE`.";
  }
  if (/private video|members-only|age.?restrict/i.test(text)) {
    return "That video is private, age-restricted, or members-only.";
  }
  if (/video unavailable|not a valid/i.test(text)) {
    return "That video isn't available.";
  }
  if (/timed out/i.test(text)) {
    return "YouTube took too long to answer. Try again.";
  }
  return text.slice(0, 240);
}

function voiceChannelOf(message) {
  return message.member && message.member.voice ? message.member.voice.channel : null;
}

function requireSameRoom(message, session) {
  const channel = voiceChannelOf(message);
  if (!channel) return { error: "Join a voice channel first." };
  if (session.connection && session.channelId && session.channelId !== channel.id) {
    return { error: `I'm already playing in <#${session.channelId}>. Join that channel to control the music.` };
  }
  return { channel };
}

client.once("clientReady", () => {
  log(`logged in as ${client.user.tag}`);
  log(`data dir: ${DATA_DIR} | yt-dlp: ${YTDLP || "MISSING"} | ffmpeg: ${FFMPEG || "none"}`);
  client.user.setActivity(`${PREFIX}help`, { type: ActivityType.Listening });
});

client.on("voiceStateUpdate", (_oldState, newState) => {
  const session = sessions.get(newState.guild.id);
  if (!session || !session.connection || !session.channelId) return;
  const channel = client.channels.cache.get(session.channelId);
  if (!channel || !channel.members) return;
  const humans = channel.members.filter((member) => !member.user.bot).size;
  if (humans === 0) session.onChannelEmpty();
  else session.onChannelActive();
});

client.on("error", (error) => logError("client error:", error.message));

client.on("shardDisconnect", () => log("shard disconnected, Discord will resume the session"));

client.on("messageCreate", async (message) => {
  try {
    if (message.author.bot || !message.guild) return;

    if (stickies[message.channel.id]) scheduleSticky(message.channel);
    if (!message.content.startsWith(PREFIX)) return;

    const args = message.content.slice(PREFIX.length).trim().split(/\s+/);
    const command = (args.shift() || "").toLowerCase();
    if (!command) return;

    const session = getSession(message.guild.id);

    if (command === "hi") {
      return respond(message, "ano na naman kailangan mo?");
    }

    if (command === "ping") {
      return respond(message, `${Math.max(0, Math.round(client.ws.ping))}ms`);
    }

    if (command === "help") {
      return respond(
        message,
        [
          `**🎵 Music commands** (prefix \`${PREFIX}\`)`,
          "",
          "`play <song | YouTube link | playlist>` — play or queue",
          "`queue` — show what's queued",
          "`pause` / `resume`",
          "`skip` — next track",
          "`stop` — stop and clear the queue",
          "`join` / `leave`",
          "`sticky <note>` / `unsticky` — pin a note to this channel",
          "`ping`",
        ].join("\n")
      );
    }

    if (command === "join") {
      const channel = voiceChannelOf(message);
      if (!channel) return respond(message, "Join a voice channel first.");
      if (!channel.joinable) return respond(message, "I don't have permission to join that channel.");
      await session.connect(channel, message.guild);
      return respond(message, "Joined your voice channel.");
    }

    if (command === "pause") {
      if (!session.current) return respond(message, "Nothing is playing.");
      return respond(
        message,
        session.player.pause()
          ? `⏸️ Paused: **${titleOf(session.current)}**`
          : "I couldn't pause right now."
      );
    }

    if (command === "resume" || command === "unpause") {
      if (session.player.state.status !== AudioPlayerStatus.Paused) {
        return respond(message, "Nothing is paused.");
      }
      return respond(
        message,
        session.player.unpause() ? `▶️ Resumed: **${titleOf(session.current)}**` : "I couldn't resume right now."
      );
    }

    if (command === "skip") {
      if (!session.current) return respond(message, "Nothing is playing.");
      const skipped = titleOf(session.current);
      session.stopCurrent();
      return respond(
        message,
        session.queue.length ? `⏭️ Skipped **${skipped}**` : `⏭️ Skipped **${skipped}**. The queue is empty.`
      );
    }

    if (command === "stop") {
      session.queue = [];
      session.stopCurrent();
      return respond(message, "⏹️ Stopped and cleared the queue.");
    }

    if (command === "leave") {
      session.leave();
      sessions.delete(message.guild.id);
      return respond(message, "👋 Left the voice channel.");
    }

    if (command === "queue") {
      if (!session.current && !session.queue.length) return respond(message, "📭 The queue is empty.");

      const lines = [];
      if (session.current) lines.push(`🎵 **Now playing:** ${titleOf(session.current)}`);
      if (session.queue.length) {
        lines.push("", `📋 **Up next (${session.queue.length}):**`);
        session.queue
          .slice(0, 15)
          .forEach((track, index) => lines.push(`${index + 1}. ${titleOf(track)}`));
        if (session.queue.length > 15) lines.push("", `…and ${session.queue.length - 15} more.`);
      }
      return respond(message, lines.join("\n"));
    }

    if (command === "sticky" || command === "unsticky") {
      if (!message.member.permissions.has(PermissionsBitField.Flags.ManageMessages)) {
        return respond(message, "You need the Manage Messages permission to do that.");
      }

      if (command === "unsticky") {
        const sticky = stickies[message.channel.id];
        if (!sticky) return respond(message, "There's no sticky note in this channel.");
        if (sticky.lastMessageId) {
          const old = await message.channel.messages.fetch(sticky.lastMessageId).catch(() => null);
          if (old) await old.delete().catch(() => {});
        }
        clearTimeout(stickyTimers.get(message.channel.id));
        delete stickies[message.channel.id];
        saveStickies();
        return respond(message, "📌 Sticky note removed.");
      }

      const content = message.content.slice(PREFIX.length + command.length).trim();
      if (!content) return respond(message, `**Usage:** \`${PREFIX}sticky <your note>\``);
      if (content.length > 1900) return respond(message, "That note is too long. Keep it under 1900 characters.");

      const previous = stickies[message.channel.id];
      stickies[message.channel.id] = { content, lastMessageId: previous ? previous.lastMessageId : null };
      clearTimeout(stickyTimers.get(message.channel.id));
      await repostSticky(message.channel);
      return;
    }

    if (command === "play") {
      if (!YTDLP) return respond(message, NO_DOWNLOADER);

      const query = args.join(" ").trim();
      if (!query) {
        return respond(
          message,
          [
            "**Usage:**",
            `\`${PREFIX}play <song>\``,
            `\`${PREFIX}play <YouTube video link>\``,
            `\`${PREFIX}play <YouTube playlist link>\``,
          ].join("\n")
        );
      }

      const room = requireSameRoom(message, session);
      if (room.error) return respond(message, room.error);

      // Reply, join and look up overlap: on a 0.25 vCPU sandbox each of those
      // waits is a second or two, and doing them in series is most of the delay
      // between "!play" and the first audio.
      const statusPromise = respond(message, "🔎 Looking that up…").catch(() => null);
      const setStatus = async (text) => {
        const status = await statusPromise;
        if (!status) return respond(message, text);
        return status.edit(String(text).slice(0, 1900)).catch(() => {});
      };

      try {
        let joinError = null;
        const joined = session.connect(room.channel, message.guild).catch((error) => {
          joinError = error;
        });

        let tracks = [];

        if (isPlaylistUrl(query)) {
          await setStatus("📋 Reading the playlist…");
          tracks = await getPlaylist(query);
          if (!tracks.length) return await setStatus("❌ I couldn't find any songs in that playlist.");
        } else if (isYouTubeUrl(query)) {
          // yt-dlp names the track as it streams it, so a bare link no longer
          // needs a separate info request before the audio can start.
          const link = canPrintMeta
            ? { id: "", title: "", url: query, duration: null, unnamed: true }
            : await getVideoInfo(query);
          if (!link) return await setStatus("❌ I couldn't read that YouTube link.");
          tracks = [link];
        } else if (isUrl(query)) {
          return await setStatus(
            `❌ Only YouTube links work here.\n\nUse \`${PREFIX}help\` to see what this bot does.`
          );
        } else {
          const track = await searchYouTube(query);
          if (!track) return await setStatus("❌ I couldn't find that song.");
          tracks = [track];
        }

        // The voice socket has been opening during the lookup; have it settled
        // before anything is queued onto it.
        await joined;
        if (joinError) throw joinError;

        const wasPlaying = Boolean(session.current);
        let added = 0;
        for (const track of tracks) {
          if (!session.enqueue(track)) break;
          added++;
        }

        if (!added) return await setStatus(`❌ The queue is full (${MAX_QUEUE} songs).`);

        // A link with no title yet can only be named by the stream, so that one
        // case waits for playback to start; otherwise answer as soon as the
        // track is queued and let the audio catch up.
        let started = null;
        let attempted = false;
        if (!session.current && !session.starting) {
          attempted = true;
          if (tracks[0].unnamed) started = await session.playNext();
          else session.playNext().catch(() => {});
        }

        if (tracks[0].unnamed && !started) {
          if (attempted) {
            return await setStatus(`❌ ${explainYouTubeError(session.lastError || "I couldn't start that track.")}`);
          }
          return await setStatus("➕ Queued — I'll name it when it starts.");
        }

        const name = titleOf(started || tracks[0]);
        if (added === 1) {
          await setStatus(wasPlaying ? `➕ Queued: **${name}**` : `🎵 Now playing: **${name}**`);
        } else {
          await setStatus(
            `✅ Added **${added}** songs — starting with **${name}**` +
              (added < tracks.length ? ` (${tracks.length - added} skipped, queue is full)` : "")
          );
        }
      } catch (error) {
        logError(`play failed in guild ${message.guild.id}:`, error.message);
        await setStatus(`❌ ${explainYouTubeError(error)}`);
      }
      return;
    }
  } catch (error) {
    logError("message handler error:", error.stack || error.message);
  }
});

/* =========================================================
   STARTUP
========================================================= */

function reportEnvironment() {
  log(`build ${APP_VERSION} | node ${process.versions.node} | platform ${process.platform}/${process.arch} | data dir ${DATA_DIR}`);
  try {
    log(require("@discordjs/voice").generateDependencyReport());
  } catch (error) {
    logError("dependency report failed:", error.message);
  }
}

async function main() {
  reportEnvironment();

  if (!BOT_TOKEN) {
    logError("no token: set DISCORD_TOKEN (FadeHost sets this) or TOKEN, then redeploy.");
    process.exit(1);
  }

  cookiesReady = writeCookieFile();
  sweepMetaFiles();

  if (!YTDLP) {
    logError("yt-dlp was not found. Run `npm run setup-yt-dlp`, or set YTDLP_PATH.");
  } else {
    const version = await run(YTDLP, ["--version"], 30000)
      .then((result) => (result.code === 0 ? result.stdout.trim() : ""))
      .catch(() => "");
    // Only downgrade on a version that reads as old; an empty probe keeps the
    // fast path, since every build this repo installs understands the flag.
    canPrintMeta = !version || supportsMetaPrint(version);
    if (!canPrintMeta) log("yt-dlp is too old to report the track while streaming it, using a separate lookup");
    ytFlags = await detectYtDlpFlags();
    log(`yt-dlp ${version || "unknown version"} ready (flags: ${ytFlags.length ? ytFlags.join(" ") : "none"})`);
    if (PLAYER_CLIENT) log(`yt-dlp player client: ${PLAYER_CLIENT}`);
  }

  if (!FFMPEG) log("ffmpeg not present — Opus-passthrough playback only");
  else if (!CAN_TRANSCODE) log("ffmpeg found but no Opus encoder — transcoding disabled");

  loadStickies();
  await client.login(BOT_TOKEN);
  probePlayerClients().catch((error) => logError("probe failed:", error.message));
}

let shuttingDown = false;

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`${signal}: shutting down`);
  for (const session of sessions.values()) {
    try {
      session.destroy();
    } catch {
      /* ignore */
    }
  }
  saveStickies();
  const force = setTimeout(() => process.exit(0), 4000);
  force.unref();
  client.destroy().then(() => process.exit(0), () => process.exit(0));
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("unhandledRejection", (reason) => logError("unhandled rejection:", reason));
process.on("uncaughtException", (error) => {
  logError("uncaught exception:", error.stack || error.message);
  process.exit(1);
});

if (require.main === module) {
  main().catch((error) => {
    logError("failed to start:", error.stack || error.message);
    process.exit(1);
  });
}

module.exports = {
  openTrackStream,
  searchYouTube,
  getVideoInfo,
  getPlaylist,
  isYouTubeUrl,
  isPlaylistUrl,
  SOURCE_ATTEMPTS,
  DATA_DIR,
};
