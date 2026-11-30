import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Render } from "@renderinc/sdk";
import { type Bucket, egressDomains, readBuckets, required } from "./config.js";

export type Sandboxes = Pick<
  Render["sandboxes"],
  "create" | "waitUntilRunning" | "terminate" | "exec" | "upload"
>;
export interface Options {
  writeDemo?: boolean;
  command?: string;
}

const REMOTE_DIR = "/tmp/render-bucket-example";
// The egress allow-list is HTTPS-only, and Debian's default apt sources use HTTP.
const APT_SOURCES = [
  "deb https://deb.debian.org/debian bookworm main",
  "deb https://deb.debian.org/debian-security bookworm-security main",
].join("\n");

export async function run(
  sandboxes: Sandboxes,
  sandboxId: string,
  command: string,
  signal?: AbortSignal,
): Promise<void> {
  let exitCode: number | undefined;
  const events = await sandboxes.exec(sandboxId, command, undefined, signal);
  for await (const event of events) {
    if (event.type === "output") {
      const stream = event.stream === "stderr" ? process.stderr : process.stdout;
      stream.write(event.data);
    } else {
      exitCode = event.exit_code;
    }
  }
  if (exitCode === undefined) {
    throw new Error("The command stream ended without an exit status.");
  }
  if (exitCode !== 0) {
    throw new Error(`The sandbox command failed with exit code ${exitCode}.`);
  }
}

export async function demo(
  sandboxes: Sandboxes,
  buckets: Bucket[],
  options: Options = {},
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const sandbox = await sandboxes.create({
    timeoutSeconds: 900,
    networkPolicy: {
      type: "allow-list",
      rules: egressDomains(buckets).map((domain) => ({ domain })),
    },
  });
  try {
    console.log(`Created ${sandbox.id}. Maximum lifetime: 15 minutes.`);
    signal?.throwIfAborted();
    await sandboxes.waitUntilRunning(sandbox.id, { timeoutMs: 180_000, signal });
    await run(
      sandboxes,
      sandbox.id,
      "test -c /dev/fuse && grep -qw fuse /proc/filesystems || " +
        "{ echo 'This Sandbox guest needs FUSE support and /dev/fuse.' >&2; exit 1; }",
      signal,
    );
    await run(
      sandboxes,
      sandbox.id,
      "set -eu; rm -f /etc/apt/sources.list.d/*; " +
        `printf '%s\\n' '${APT_SOURCES}' > /etc/apt/sources.list; ` +
        "apt-get update -qq; " +
        "DEBIAN_FRONTEND=noninteractive apt-get install -y -qq " +
        "--no-install-recommends s3fs fuse; " +
        `install -d -m 700 ${REMOTE_DIR}`,
      signal,
    );
    const script = await readFile(
      new URL("./sandbox/mount-buckets.mjs", import.meta.url),
    );
    await sandboxes.upload(
      sandbox.id,
      `${REMOTE_DIR}/mount-buckets.mjs`,
      script,
      undefined,
      {
        signal,
      },
    );
    await sandboxes.upload(
      sandbox.id,
      `${REMOTE_DIR}/buckets.json`,
      JSON.stringify({
        buckets,
        writeDemo: options.writeDemo ?? false,
        command: options.command,
      }),
      undefined,
      { signal },
    );
    await run(sandboxes, sandbox.id, `node ${REMOTE_DIR}/mount-buckets.mjs`, signal);
  } finally {
    await sandboxes.terminate(sandbox.id);
    console.log(`Terminated ${sandbox.id}.`);
  }
}

async function main(): Promise<void> {
  const controller = new AbortController();
  const interrupt = () => {
    process.exitCode = 130;
    controller.abort();
  };
  const terminate = () => {
    process.exitCode = 143;
    controller.abort();
  };
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", terminate);
  try {
    const { values, positionals } = parseArgs({
      options: {
        "write-demo": { type: "boolean", default: false },
        command: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: true,
    });
    if (values.help) {
      console.log(
        "Usage: npm run demo -- [s3|r2|both] [--write-demo] [--command COMMAND]",
      );
      return;
    }
    if (positionals.length > 1) {
      throw new Error("Choose one provider: s3, r2, or both.");
    }
    required(process.env, "RENDER_API_KEY");
    const ownerId = required(process.env, "RENDER_WORKSPACE_ID");
    const buckets = readBuckets(positionals[0] ?? "both", process.env);
    const render = new Render({ ownerId });
    await demo(
      render.sandboxes,
      buckets,
      { writeDemo: values["write-demo"], command: values.command },
      controller.signal,
    );
  } catch (error) {
    if (!controller.signal.aborted) {
      console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
  } finally {
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", terminate);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  await main();
}
