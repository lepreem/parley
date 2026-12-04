/**
 * Writes a Brotli and a gzip copy next to each of the built client's scripts
 * and stylesheets, for the API to send as they are (serveStatic's
 * `precompressed`, src/app.ts). Brotli at its slowest setting is ~15% smaller
 * than the gzip the API would otherwise make on every request, and the
 * server's two cores no longer compress the same files again and again.
 *
 * Run by the image build on client/dist/assets. Plain JavaScript, so it runs
 * on Node in the client's build stage, which has none of this package's
 * tools installed.
 *
 *   node precompressClient.mjs <assets folder>
 */
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";

const brotli = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

// What a browser fetches on every new deploy. Fonts and images are already
// compressed, and ffmpeg's 32 MB wasm loads only for audio work.
const COMPRESSIBLE = /\.(js|css|svg)$/;
// Below this a compressed copy saves less than its headers cost.
const MIN_BYTES = 1024;

const dir = process.argv[2];
if (!dir) {
  console.error("usage: node precompressClient.mjs <assets folder>");
  process.exit(1);
}

let before = 0;
let after = 0;
for (const name of await readdir(dir)) {
  if (!COMPRESSIBLE.test(name)) continue;
  const file = path.join(dir, name);
  const content = await readFile(file);
  if (content.length < MIN_BYTES) continue;
  const [br, gz] = await Promise.all([
    brotli(content, {
      params: {
        [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY,
        [constants.BROTLI_PARAM_SIZE_HINT]: content.length,
      },
    }),
    gzipAsync(content, { level: constants.Z_BEST_COMPRESSION }),
  ]);
  await Promise.all([writeFile(`${file}.br`, br), writeFile(`${file}.gz`, gz)]);
  before += content.length;
  after += br.length;
}
console.log(
  `Precompressed ${dir}: ${Math.round(before / 1024)} kB to ${Math.round(after / 1024)} kB with Brotli`,
);
