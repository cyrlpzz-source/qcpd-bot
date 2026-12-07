"use strict";

/*
 * Splits a Netscape cookie file into env-var sized pieces for hosts that
 * truncate long environment values.
 *
 *   node split-cookies.js [path-to-cookies.txt] [chunk-size]
 *
 * Then paste each cookies_N.txt into YOUTUBE_COOKIES_1, YOUTUBE_COOKIES_2 ...
 * The bot rejoins them in numeric order. The numbered files and the source
 * file are gitignored: they contain a live Google session.
 */

const fs = require("fs");
const path = require("path");

const input = process.argv[2] || "cookies.txt";
const chunkSize = Number.parseInt(process.argv[3], 10) || 20000;

if (!fs.existsSync(input)) {
  console.error(`No cookie file at ${path.resolve(input)}.`);
  console.error("Export cookies with a browser extension in Netscape/cookies.txt format.");
  process.exit(1);
}

const content = fs.readFileSync(input, "utf8");
const total = Math.ceil(content.length / chunkSize);

for (let index = 0; index < total; index += 1) {
  const chunk = content.slice(index * chunkSize, index * chunkSize + chunkSize);
  fs.writeFileSync(`cookies_${index + 1}.txt`, chunk, "utf8");
}

console.log(`${content.length} bytes -> ${total} files: cookies_1.txt ... cookies_${total}.txt`);
console.log("Set them as YOUTUBE_COOKIES_1 .. YOUTUBE_COOKIES_" + total + ", then delete the files.");
