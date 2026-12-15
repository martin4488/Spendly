/**
 * Lists every asset the app needs at runtime in `public/asset-manifest.json`, so
 * the service worker can download a new deploy whole before switching to it.
 * The shell's HTML only names the boot chunks, not the lazy-loaded views.
 *
 * Runs as `postbuild`.
 */
import { readdirSync, writeFileSync } from 'node:fs';

// Next also emits these, but no browser that runs the app ever requests them:
// the pages router (we're app-router only) and the `nomodule` polyfills.
const UNUSED = /chunks\/(pages\/|polyfills-|framework-|main-[0-9a-f]+\.js)|_(build|ssg)Manifest\.js$/;

const assets = readdirSync('.next/static', { recursive: true })
  .map(p => p.replaceAll('\\', '/'))
  // `.p.woff2` are the preloaded fonts: the subsets this app actually uses.
  .filter(p => /\.(js|css)$|\.p\.woff2$/.test(p) && !UNUSED.test(p))
  .sort()
  .map(p => `/_next/static/${p}`);

writeFileSync('public/asset-manifest.json', JSON.stringify(assets));
console.log(`asset-manifest: ${assets.length} assets`);
