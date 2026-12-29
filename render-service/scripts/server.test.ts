import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });

test("the service stays on this computer and confines job folders", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "render-server-"));
  const port = await freePort();
  const { HOST: _host, ...env } = process.env;
  const server = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
    cwd: path.join(import.meta.dirname, ".."),
    env: {
      ...env,
      PORT: String(port),
      OUTPUT_DIR: path.join(dir, "output"),
      // An empty bundle and no browser: a queued render just fails.
      REMOTION_PREBUILT_BUNDLE: dir,
      REMOTION_BROWSER_EXECUTABLE: process.execPath,
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.on("exit", (code) => reject(new Error(`server exited with ${code}`)));
      server.stdout.on("data", (data) => String(data).includes("Listening") && resolve());
    });

    const submit = (jobId: string) =>
      fetch(`http://127.0.0.1:${port}/render`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jobId,
          clipIndex: 0,
          // hook and effects: older dashboards still send them.
          props: { videoUrl: "", durationInFrames: 1, fps: 30, width: 2, height: 2, hook: null, effects: null },
        }),
      }).then((res) => res.status);
    assert.equal(await submit("job-1"), 202);
    for (const bad of ["", "..", "../evil", "a/../../evil", "..\\evil"]) {
      assert.equal(await submit(bad), 400, `accepted job id ${JSON.stringify(bad)}`);
    }

    const lan = Object.values(os.networkInterfaces())
      .flat()
      .find((i) => i && !i.internal && i.family === "IPv4")?.address;
    if (lan) await assert.rejects(fetch(`http://${lan}:${port}/health`));
  } finally {
    server.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
