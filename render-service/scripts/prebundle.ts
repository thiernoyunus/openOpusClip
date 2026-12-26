import path from "node:path";
import { bundleRemotion } from "../src/bundle.js";

/**
 * Pre-builds the Remotion bundle at build time instead of at server startup.
 * Point the render service at the result via REMOTION_PREBUILT_BUNDLE so it
 * can skip bundling entirely (and avoid needing @remotion/bundler at all) —
 * useful for a read-only packaged app bundle.
 *
 * Usage: tsx scripts/prebundle.ts [outDir]
 * outDir falls back to the REMOTION_PREBUILT_BUNDLE env var, then to
 * "dist/remotion-bundle".
 */
const outDir = path.resolve(
  process.argv[2] ||
    process.env.REMOTION_PREBUILT_BUNDLE ||
    path.join(import.meta.dirname, "../dist/remotion-bundle")
);

bundleRemotion(outDir).then(
  () => console.log(`[prebundle] Bundle created at: ${outDir}`),
  (err) => {
    console.error("[prebundle] Failed:", err);
    process.exit(1);
  }
);
