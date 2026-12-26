import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const CACHE_DIR = path.resolve(import.meta.dirname, "../node_modules/.cache/remotion-bundle");

const REMOTION_ROOT = path.resolve(
  process.env.REMOTION_BUNDLE_PATH || path.join(import.meta.dirname, "../../remotion")
);

let bundleLocation: string | null = null;

/** Changes whenever a file that goes into the bundle does (path, size, mtime). */
export function sourceKey(remotionRoot: string): string {
  const hash = crypto.createHash("sha256");
  const add = (file: string) => {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (!stat) return;
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(file).sort()) add(path.join(file, name));
      return;
    }
    hash.update(`${file}\0${stat.size}\0${stat.mtimeMs}\n`);
  };
  // npm rewrites node_modules/.package-lock.json on every install.
  for (const name of ["src", "public", "package.json", "node_modules/.package-lock.json"]) {
    add(path.join(remotionRoot, name));
  }
  add(path.resolve(import.meta.dirname, "../node_modules/.package-lock.json"));
  return hash.digest("hex").slice(0, 16);
}

/** Builds the Remotion project into `outDir`. */
export async function bundleRemotion(outDir: string): Promise<void> {
  // Imported on demand: the packaged app ships without the bundler.
  const { bundle } = await import("@remotion/bundler");
  const entryPoint = path.join(REMOTION_ROOT, "src", "index.ts");
  console.log(`[bundle] Bundling Remotion project from: ${entryPoint}`);
  await bundle({
    entryPoint,
    outDir,
    onProgress: (progress: number) => {
      if (progress % 10 === 0) {
        console.log(`[bundle] Progress: ${progress}%`);
      }
    },
  });
}

/**
 * Resolves the bundle location on startup and caches it.
 *
 * If REMOTION_PREBUILT_BUNDLE points at an existing directory, that bundle is
 * used as-is (no bundling, no @remotion/bundler import at all — lets a
 * read-only packaged app ship without the bundler dependency). Otherwise
 * bundles the Remotion project, or reuses the last bundle when none of its
 * sources changed, using REMOTION_BUNDLE_PATH to locate
 * the remotion source (default: "../remotion" relative to this service's
 * root).
 */
export async function initBundle(): Promise<void> {
  const prebuilt = process.env.REMOTION_PREBUILT_BUNDLE;
  if (prebuilt) {
    // Fail fast on a bad path — a packaged app may not ship @remotion/bundler,
    // so silently falling through would surface as a confusing import error.
    if (!fs.existsSync(prebuilt)) {
      throw new Error(
        `REMOTION_PREBUILT_BUNDLE is set but the directory does not exist: ${prebuilt}`
      );
    }
    bundleLocation = path.resolve(prebuilt);
    console.log(`[bundle] Using prebuilt bundle at: ${bundleLocation} (skipping bundling)`);
    return;
  }

  const outDir = path.join(CACHE_DIR, sourceKey(REMOTION_ROOT));
  if (fs.existsSync(outDir)) {
    bundleLocation = outDir;
    console.log(`[bundle] Sources unchanged, reusing bundle at: ${outDir}`);
    return;
  }

  // Only the current bundle is worth its disk space.
  fs.rmSync(CACHE_DIR, { recursive: true, force: true });
  // Build beside the final name: a bundle cut short must never look finished.
  const partial = `${outDir}.partial`;
  await bundleRemotion(partial);
  fs.renameSync(partial, outDir);
  bundleLocation = outDir;

  console.log(`[bundle] Bundle created at: ${bundleLocation}`);
}

/**
 * Returns the cached bundle location.
 * Throws if initBundle() has not been called yet.
 */
export function getBundleLocation(): string {
  if (!bundleLocation) {
    throw new Error(
      "Bundle not initialized. Call initBundle() before getBundleLocation()."
    );
  }
  return bundleLocation;
}
