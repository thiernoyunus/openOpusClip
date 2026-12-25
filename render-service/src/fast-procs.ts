import type { ChildProcess } from "node:child_process";
import type { Readable } from "node:stream";
import { RenderInternals } from "@remotion/renderer";

// Starting, reading and stopping ffmpeg for the fast export (fast-export.ts).

/** Everything that must be stopped when an export ends or fails. */
export class Resources {
  private procs = new Set<ChildProcess>();
  private closers: Array<() => unknown> = [];
  closed = false;

  /** `patience`: how long close() waits for things to end, in ms. */
  constructor(private patience = 15_000) {}

  add(close: () => unknown) {
    if (this.closed) void Promise.resolve(close()).catch(() => {});
    else this.closers.push(close);
  }

  ffmpeg(args: string[]): ChildProcess {
    if (this.closed) throw new Error("export already stopped");
    const proc = RenderInternals.callFf({
      bin: "ffmpeg",
      args: ["-hide_banner", "-v", "error", ...args],
      indent: false,
      logLevel: "error",
      binariesDirectory: null,
      cancelSignal: undefined,
      options: { buffer: false }, // we read the output as it comes
    });
    proc.catch(() => {}); // failures are reported by finished()
    this.procs.add(proc);
    proc.once("exit", () => this.procs.delete(proc));
    proc.once("error", () => this.procs.delete(proc)); // never started
    proc.stdin?.on("error", () => {}); // reported through the exit code
    return proc;
  }

  async close() {
    this.closed = true;
    // Wait until they are really gone: files are free again (Windows), and a
    // thread that ends sooner would leave dead processes behind.
    // ("exit", because "close" never comes while there is unread output.)
    const gone = [...this.procs].map((p) => new Promise((r) => p.once("exit", r)));
    for (const p of this.procs) p.kill("SIGKILL");
    const all = Promise.allSettled([...gone, ...this.closers.map(async (c) => c())]);
    // Something that refuses to end must not keep the export waiting forever.
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([all, new Promise((r) => (timer = setTimeout(r, this.patience)))]);
    clearTimeout(timer);
  }
}

/** Resolves when ffmpeg succeeds, rejects with its own words when it doesn't. */
export const finished = (proc: ChildProcess): Promise<void> => {
  let err = "";
  proc.stderr?.on("data", (d) => (err = (err + d).slice(-2000)));
  const done = new Promise<void>((resolve, reject) => {
    proc.once("error", reject);
    proc.once("close", (code) =>
      code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}: ${err.trim()}`))
    );
  });
  done.catch(() => {}); // may fail before anyone awaits it
  return done;
};

/** Cuts a stream into pieces of `size` bytes. Each piece reuses one buffer. */
export async function* pieces(stream: Readable, size: number): AsyncGenerator<Buffer> {
  const buf = Buffer.allocUnsafe(size);
  let have = 0;
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    let from = 0;
    while (from < chunk.length) {
      const n = Math.min(size - have, chunk.length - from);
      chunk.copy(buf, have, from, from + n);
      have += n;
      from += n;
      if (have === size) {
        yield buf;
        have = 0;
      }
    }
  }
}
