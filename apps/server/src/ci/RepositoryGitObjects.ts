import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { ProjectError } from "../access/ProjectAccessPolicy.ts";

type ObjectType = "commit" | "tree" | "blob";
const oidPattern = /^[a-f0-9]{40}$/u;
export const gitObjectBatchSize = 32;

export function sourceUnavailable() {
  return new ProjectError(503, "Analysis source unavailable");
}

export function localGitEnvironment() {
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/iu.test(key))),
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_NO_REPLACE_OBJECTS: "1",
    GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0",
  };
}

class BatchOutput {
  #buffer: Buffer = Buffer.alloc(0);
  readonly #chunks: AsyncIterator<Buffer>;

  constructor(chunks: AsyncIterator<Buffer>) {
    this.#chunks = chunks;
  }

  async #nextChunk() {
    let result: IteratorResult<Buffer>;
    try {
      result = await this.#chunks.next();
    } catch {
      throw sourceUnavailable();
    }
    if (result.done) throw sourceUnavailable();
    this.#buffer = result.value;
  }

  async header() {
    let line = "";
    while (true) {
      if (!this.#buffer.length) await this.#nextChunk();
      const newline = this.#buffer.indexOf(10);
      const end = newline < 0 ? this.#buffer.length : newline;
      if (line.length + end > 128) throw sourceUnavailable();
      line += this.#buffer.toString("latin1", 0, end);
      this.#buffer = this.#buffer.subarray(newline < 0 ? end : end + 1);
      if (newline >= 0) return line;
    }
  }

  async bytes(length: number) {
    if (length <= this.#buffer.length) {
      const result = this.#buffer.subarray(0, length);
      this.#buffer = this.#buffer.subarray(length);
      return result;
    }
    const result = Buffer.allocUnsafe(length);
    for (let offset = 0; offset < length;) {
      if (!this.#buffer.length) await this.#nextChunk();
      const copied = this.#buffer.copy(result, offset);
      this.#buffer = this.#buffer.subarray(copied);
      offset += copied;
    }
    return result;
  }
}

export type ReadGitObjects = (type: ObjectType, oids: readonly string[], maximumBytes: number) =>
  Promise<(Buffer | undefined)[]>;

/** One local Git process per snapshot, with bounded, verified raw object responses. */
export async function withGitObjects<T>(gitDir: string, operation: (read: ReadGitObjects) => Promise<T>): Promise<T> {
  const child = spawn("git", ["--git-dir", gitDir, "cat-file", "--batch-command", "--buffer"], {
    cwd: dirname(process.execPath), env: localGitEnvironment(), windowsHide: true,
    stdio: ["pipe", "pipe", "ignore"],
  });
  let failed = false;
  let reading = false;
  child.on("error", () => { failed = true; });
  child.stdin.on("error", () => { failed = true; });
  const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
  const timer = setTimeout(() => {
    failed = true;
    child.kill();
  }, 120_000);
  const output = new BatchOutput(child.stdout[Symbol.asyncIterator]());

  async function send(command: "info" | "contents", oids: readonly string[]) {
    if (failed) throw sourceUnavailable();
    const input = oids.map((oid) => `${command} ${oid}\n`).join("") + "flush\n";
    await new Promise<void>((resolve, reject) => {
      child.stdin.write(input, (error) => error ? reject(sourceUnavailable()) : resolve());
    });
  }

  async function read(type: ObjectType, oids: readonly string[], maximumBytes: number) {
    if (reading || oids.length > gitObjectBatchSize || oids.some((oid) => !oidPattern.test(oid))) {
      throw sourceUnavailable();
    }
    if (!oids.length) return [];
    reading = true;
    const sizes: (number | undefined)[] = [];
    await send("info", oids);
    for (const oid of oids) {
      const header = await output.header();
      const match = /^([a-f0-9]{40}) (commit|tree|blob|tag) (\d+)$/u.exec(header);
      if (!match ? header !== `${oid} missing` : match[1] !== oid) throw sourceUnavailable();
      const size = match?.[2] === type ? Number(match[3]) : undefined;
      sizes.push(size !== undefined && size <= maximumBytes ? size : undefined);
    }
    const requested = oids.filter((_, index) => sizes[index] !== undefined);
    if (requested.length) await send("contents", requested);
    const result: (Buffer | undefined)[] = [];
    for (const [index, oid] of oids.entries()) {
      const size = sizes[index];
      if (size === undefined) {
        result.push(undefined);
        continue;
      }
      if (await output.header() !== `${oid} ${type} ${size}`) throw sourceUnavailable();
      const bytes = await output.bytes(size);
      const actual = createHash("sha1").update(`${type} ${size}\0`).update(bytes).digest("hex");
      if ((await output.bytes(1))[0] !== 10 || actual !== oid) throw sourceUnavailable();
      result.push(bytes);
    }
    reading = false;
    return result;
  }

  try {
    const result = await operation(read);
    child.stdin.end();
    if (await closed !== 0 || failed) throw sourceUnavailable();
    return result;
  } finally {
    clearTimeout(timer);
    child.stdin.destroy();
    child.stdout.destroy();
    child.kill();
    await closed;
  }
}
