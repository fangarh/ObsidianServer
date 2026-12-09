import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";

export function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

export async function inspectPath(path: string) {
  try { return await lstat(path); }
  catch (error) { if (!hasCode(error, "ENOENT")) throw error; }
}

async function syncDirectory(path: string) {
  if (process.platform === "win32") return;
  const directory = await open(path, "r");
  try { await directory.sync(); }
  finally { await directory.close(); }
}

export async function ensureDirectory(path: string, mode: number) {
  try { await mkdir(path, { mode }); }
  catch (error) { if (!hasCode(error, "EEXIST")) throw error; }
  if (!(await inspectPath(path))?.isDirectory()) throw new Error(`Not an ordinary directory: ${path}`);
  await syncDirectory(dirname(path));
}

export async function readText(path: string): Promise<string> {
  const file = await open(path, "r");
  try {
    if (!(await file.stat()).isFile()) throw new Error(`Not an ordinary file: ${path}`);
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await file.readFile());
  } finally { await file.close(); }
}

export async function installText(path: string, text: string, mode: number, replace: boolean): Promise<boolean> {
  const directory = dirname(path);
  const temporary = join(directory, `.memory-${randomUUID()}.tmp`);
  const file = await open(temporary, "wx", mode);
  try {
    try {
      await file.writeFile(text, "utf8");
      await file.sync();
    } finally { await file.close(); }
    if (replace) await rename(temporary, path);
    else {
      try { await link(temporary, path); }
      catch (error) {
        if (!hasCode(error, "EEXIST")) throw error;
        await syncDirectory(directory);
        return false;
      }
    }
    await syncDirectory(directory);
    return true;
  } finally {
    await unlink(temporary).catch((error: unknown) => { if (!hasCode(error, "ENOENT")) throw error; });
  }
}
