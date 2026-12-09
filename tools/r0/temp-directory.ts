import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

export async function tempDirectory(tag: "kotlin" | "postgres") {
  const parent = await realpath(tmpdir());
  const path = await mkdtemp(join(parent, `project-memory-r0-${tag}-`));
  return {
    path,
    async close() {
      const resolved = await realpath(path);
      if (resolved !== join(parent, basename(path))) {
        throw new Error("Temporary directory resolved to an unexpected location");
      }
      await rm(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    },
  };
}
