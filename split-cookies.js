"use strict";

/*
 * Converts a Netscape cookies.txt into values a hosting panel can actually
 * hold. FadeHost's environment table is one KEY=value per line, so the raw
 * file cannot be pasted there; base64 of it can.
 *
 *   node split-cookies.js path\to\cookies.txt
 *
 * Writes cookies_b64_1.txt, cookies_b64_2.txt ... Paste each file's contents
 * into YOUTUBE_COOKIES_B64_1, YOUTUBE_COOKIES_B64_2 and so on, in order. A
 * file that fits in one value can go straight into YOUTUBE_COOKIES_B64.
 * Uploading cookies.txt itself to the app's Files tab is easier; this is the
 * fallback for when that is not available.
 *
 * The output holds a live Google session. It is gitignored - delete these
 * files once the values are saved.
 */

const fs = require("fs");
const path = require("path");

const input = process.argv[2] || "cookies.txt";
const perValue = Math.max(512, Number.parseInt(process.argv[3], 10) || 8000);

if (!fs.existsSync(input)) {
  console.error(`No cookie file at ${path.resolve(input)}.`);
  console.error("Export one from youtube.com in Netscape/cookies.txt format first.");
  process.exit(1);
}

const content = fs.readFileSync(input, "utf8");
// #HttpOnly_ lines are real cookie rows, not comments.
const rows = content
  .split("\n")
  .filter((line) => line && (!line.startsWith("#") || line.startsWith("#HttpOnly_")));
if (!rows.some((line) => line.includes("\t"))) {
  console.error(`${input} has no tab-separated cookie rows - that is not a Netscape cookies.txt.`);
  process.exit(1);
}

const encoded = Buffer.from(content, "utf8").toString("base64");
const chunks = [];
for (let offset = 0; offset < encoded.length; offset += perValue) {
  chunks.push(encoded.slice(offset, offset + perValue));
}

chunks.forEach((chunk, index) => {
  fs.writeFileSync(`cookies_b64_${index + 1}.txt`, chunk, "utf8");
});

console.log(`${rows.length} cookies, ${content.length} bytes -> ${chunks.length} value(s) of up to ${perValue} characters`);
console.log(chunks.length === 1
  ? "Paste cookies_b64_1.txt into YOUTUBE_COOKIES_B64"
  : `Paste cookies_b64_1.txt .. cookies_b64_${chunks.length}.txt into YOUTUBE_COOKIES_B64_1 .. YOUTUBE_COOKIES_B64_${chunks.length}`);
console.log("Then delete the cookies_*.txt files here.");
