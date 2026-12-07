"use strict";

/*
 * Downloads a standalone yt-dlp binary into ./bin.
 *
 * Bot-hosting sandboxes have no package manager and no root, so the bot
 * cannot install yt-dlp at runtime. This runs as an npm install hook and
 * picks the *static* build, which needs no Python interpreter.
 *
 * Failures here never break the deploy: index.js reports a clear message
 * on !play instead, and YTDLP_PATH can point at any binary already present.
 */

const fs = require("fs");
const https = require("https");
const path = require("path");
const { spawnSync } = require("child_process");

const BASE_URL =
  process.env.YTDLP_DOWNLOAD_BASE ||
  "https://github.com/yt-dlp/yt-dlp/releases/latest/download";

const BIN_DIR = path.join(__dirname, "..", "bin");
const TARGET = path.join(BIN_DIR, process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp");

function pickAsset() {
  const { platform, arch } = process;

  if (platform === "win32") {
    if (arch === "x64") return "yt-dlp.exe";
    if (arch === "ia32") return "yt-dlp_x86.exe";
    return null;
  }

  if (platform === "darwin") return arch === "x64" || arch === "arm64" ? "yt-dlp_macos" : null;

  if (platform === "linux") {
    let musl = false;
    try {
      const report = process.report.getReport();
      musl = !report.header || !report.header.glibcVersionRuntime;
    } catch {
      musl = false;
    }
    if (arch === "x64") return musl ? "yt-dlp_musllinux" : "yt-dlp_linux";
    if (arch === "arm64") return musl ? "yt-dlp_musllinux_aarch64" : "yt-dlp_linux_aarch64";
    return null;
  }

  return null;
}

function alreadyInstalled() {
  if (process.env.FORCE_YTDLP_DOWNLOAD) return false;
  try {
    if (!fs.existsSync(TARGET)) return false;
    const probe = spawnSync(TARGET, ["--version"], { encoding: "utf8", timeout: 30000 });
    return probe.status === 0;
  } catch {
    return false;
  }
}

function download(url, redirectsLeft, destination) {
  return new Promise((resolve, reject) => {
    const request = https.get(url, { headers: { "User-Agent": "qcpd-music-setup" } }, (response) => {
      const location = response.headers.location;
      if (response.statusCode >= 300 && response.statusCode < 400 && location && redirectsLeft > 0) {
        response.resume();
        resolve(download(location, redirectsLeft - 1, destination));
        return;
      }
      if (response.statusCode !== 200) {
        response.resume();
        reject(new Error(`HTTP ${response.statusCode} for ${url}`));
        return;
      }

      const file = fs.createWriteStream(destination);
      let bytes = 0;
      response.on("data", (chunk) => {
        bytes += chunk.length;
      });
      response.pipe(file);
      file.on("finish", () => file.close(() => resolve(bytes)));
      file.on("error", reject);
    });
    request.on("error", reject);
    request.setTimeout(120000, () => request.destroy(new Error("download timed out")));
  });
}

async function main() {
  if (process.env.SKIP_YTDLP_DOWNLOAD) {
    console.log("[yt-dlp] SKIP_YTDLP_DOWNLOAD set, assuming the binary is provided elsewhere.");
    return;
  }

  const asset = pickAsset();
  if (!asset) {
    console.warn(`[yt-dlp] no standalone build for ${process.platform}/${process.arch}; set YTDLP_PATH.`);
    return;
  }

  if (alreadyInstalled()) {
    console.log(`[yt-dlp] already installed: ${TARGET}`);
    return;
  }

  fs.mkdirSync(BIN_DIR, { recursive: true });
  const temp = `${TARGET}.download`;

  console.log(`[yt-dlp] downloading ${asset} ...`);
  const bytes = await download(`${BASE_URL}/${asset}`, 5, temp);
  if (bytes < 1024 * 1024) throw new Error(`downloaded file is only ${bytes} bytes`);

  fs.renameSync(temp, TARGET);
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(TARGET, 0o755);
    } catch (error) {
      console.warn(`[yt-dlp] could not mark ${TARGET} executable: ${error.message}`);
    }
  }
  console.log(`[yt-dlp] installed ${(bytes / 1024 / 1024).toFixed(1)} MB at ${TARGET}`);

  const probe = spawnSync(TARGET, ["--version"], { encoding: "utf8", timeout: 60000 });
  if (probe.status === 0) console.log(`[yt-dlp] version ${probe.stdout.trim()}`);
  else console.warn("[yt-dlp] installed but not executable here; set YTDLP_PATH if playback fails.");
}

main().catch((error) => {
  try {
    fs.rmSync(`${TARGET}.download`, { force: true });
  } catch {
    /* ignore */
  }
  console.warn(`[yt-dlp] setup skipped: ${error.message}`);
  console.warn("[yt-dlp] the bot will still start; set YTDLP_PATH to a working yt-dlp.");
});
