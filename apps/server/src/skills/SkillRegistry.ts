import { readFile } from "node:fs/promises";
import { skillCatalog } from "@project-memory/contracts/skill-catalog";
import { manifestDigest, skillDigest } from "@project-memory/contracts/skill-integrity";
import type { SkillManifest } from "@project-memory/contracts/skills";
import type { Pool, PoolClient } from "pg";
import type { ServerSkillRunner } from "../../../worker/src/skills/ServerSkillRunner.ts";
import { inTransaction } from "../db/Pool.ts";
import type { SkillRepository } from "./SkillRepository.ts";

export class SkillRegistry {
  readonly repository: SkillRepository;
  readonly runner: ServerSkillRunner;

  constructor(repository: SkillRepository, runner: ServerSkillRunner) {
    this.repository = repository;
    this.runner = runner;
  }

  async seed(pool: Pool): Promise<void> {
    for (const manifest of skillCatalog) {
      if (manifest.runtime !== "server") continue;
      const artifacts = this.runner.artifacts(manifest);
      if (!artifacts.length || skillDigest(...await Promise.all(artifacts.map((url) => readFile(url, "utf8")))) !== manifest.sha256) {
        throw new Error(`Invalid registered skill artifact: ${manifest.skillId}@${manifest.version}`);
      }
    }
    await inTransaction(pool, async (client) => {
      for (const manifest of skillCatalog) await this.registerVersion(client, manifest);
    });
  }

  list(client: PoolClient) {
    return this.repository.list(client);
  }

  getVersion(client: PoolClient, skillId: string, version: string) {
    return this.repository.getVersion(client, skillId, version);
  }

  registerVersion(client: PoolClient, manifest: SkillManifest) {
    return this.repository.registerVersion(client, manifest, manifestDigest(manifest));
  }
}
