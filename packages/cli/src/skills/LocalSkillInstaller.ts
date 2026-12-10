import { realpath, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { skillCatalog } from "@project-memory/contracts/skill-catalog";
import { manifestDigest, skillDigest } from "@project-memory/contracts/skill-integrity";
import { SkillReceipt } from "@project-memory/contracts/skills";
import { ensureDirectory, hasCode, inspectPath, installText, readText } from "../memory/files.ts";

export async function ordinaryDirectory(path: string) {
  const resolved = await realpath(path);
  if (/\p{Cc}/u.test(resolved) || !(await inspectPath(resolved))?.isDirectory()) throw new Error("Expected an ordinary directory");
  return resolved;
}

export async function checkVault(path: string) {
  const vault = await ordinaryDirectory(path);
  if (!(await inspectPath(join(vault, ".obsidian")))?.isDirectory()) throw new Error("Open the selected directory as an Obsidian vault first");
  return vault;
}

async function currentText(file: string) {
  const entry = await inspectPath(file);
  if (!entry) return undefined;
  if (!entry.isFile()) throw new Error(`Not an ordinary file: ${file}`);
  return readText(file);
}

export class LocalSkillInstaller {
  async plan(input: unknown, workspacePath: string, vaultPath: string) {
    const { manifest, installation } = SkillReceipt.parse(input);
    const hash = manifestDigest(manifest);
    if (manifest.runtime !== "local" || installation.state !== "active" || !installation.approvedBy ||
        !installation.approvedAt || installation.skillId !== manifest.skillId || installation.version !== manifest.version ||
        installation.manifestHash !== hash || installation.permissions.length !== manifest.permissions.length ||
        !manifest.permissions.every((permission) => installation.permissions.includes(permission)) ||
        !skillCatalog.some((known) => known.runtime === "local" && manifestDigest(known) === hash)) {
      throw new Error("An active receipt for an exact version from this catalog is required");
    }

    const checkout = fileURLToPath(new URL("../../../../", import.meta.url));
    const [workspace, vault, artifact] = await Promise.all([
      ordinaryDirectory(workspacePath), checkVault(vaultPath), currentText(join(checkout, manifest.source)),
    ]);
    if (!artifact || skillDigest(artifact) !== manifest.sha256) throw new Error("Local skill package hash mismatch");
    const directories = [join(workspace, ".agents"), join(workspace, ".agents", "skills"),
      join(workspace, ".agents", "skills", manifest.skillId)];
    for (const directory of directories) {
      const state = await inspectPath(directory);
      if (state && !state.isDirectory()) throw new Error(`Not an ordinary directory: ${directory}`);
    }
    const path = join(directories[2], "SKILL.md");
    const binding = {
      projectId: installation.projectId, installationId: installation.id,
      version: manifest.version, manifestHash: hash, vault, platformCheckout: checkout,
    };
    const content = artifact.replaceAll("\r\n", "\n").trimEnd() +
      "\n\n## Installation\n\n```json\n" + JSON.stringify(binding, null, 2) + "\n```\n";
    const previous = await currentText(path);
    return {
      directories, path, content,
      review: { ...binding, path, target: manifest.target, permissions: manifest.permissions, sha256: manifest.sha256,
        confirmation: skillDigest(path, "\n", content),
        status: previous === undefined ? "missing" : previous === content ? "installed" : "conflict" },
    };
  }

  async verify(input: unknown, workspace: string, vault: string) {
    return (await this.plan(input, workspace, vault)).review;
  }

  async install(input: unknown, workspace: string, vault: string, confirmation: string) {
    const { path, content, directories, review } = await this.plan(input, workspace, vault);
    if (review.confirmation !== confirmation) throw new Error("Confirm the exact installation from plan");
    if (review.status === "conflict") throw new Error("The target already holds a different skill or binding");
    for (const directory of directories) await ensureDirectory(directory, 0o700);
    if (review.status !== "installed") await installText(path, content, 0o600, false);
    if (await currentText(path) !== content) throw new Error("The installation changed during the operation");
    return { ...review, status: "installed" };
  }

  async remove(input: unknown, workspace: string, vault: string, confirmation: string) {
    const { path, review } = await this.plan(input, workspace, vault);
    if (review.confirmation !== confirmation) throw new Error("Confirm the exact removal target from plan");
    if (review.status === "conflict") throw new Error("The target already holds a different skill or binding");
    if (review.status === "installed") {
      try { await unlink(path); }
      catch (error) { if (!hasCode(error, "ENOENT")) throw error; }
    }
    return { ...review, status: "missing" };
  }
}
