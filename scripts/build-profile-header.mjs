// Bundles the React profile header (src/profile-header) into a single
// browser asset. Default output is the committed root profile-header.js
// (served directly and precached); cloudflare/build.mjs re-runs this into
// the generated public output so a deploy can never ship a stale bundle.
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outArg = process.argv.indexOf('--out');
const outfile =
  outArg >= 0 && process.argv[outArg + 1]
    ? path.resolve(root, process.argv[outArg + 1])
    : path.join(root, 'profile-header.js');

await build({
  entryPoints: [path.join(root, 'src/profile-header/index.jsx')],
  bundle: true,
  minify: true,
  format: 'iife',
  platform: 'browser',
  target: ['es2020'],
  jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"' },
  outfile,
  logLevel: 'info',
});
