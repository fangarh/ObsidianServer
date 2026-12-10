import type { DocumentKey, RevisionId } from "@project-memory/contracts/ids";
import type { SkillCiRunRequest, SkillInstallation, SkillManifest, SkillPermission } from "@project-memory/contracts/skills";
import { publishedDocument } from "./published-document.ts";
import { publishedIndex } from "./published-index.ts";

type PublishedEntry = { key: DocumentKey; currentRevisionId: RevisionId; kind: string };
type PublishedContent = { key: DocumentKey; revisionId: RevisionId; markdown: string };
export type SkillMemory = {
  listPublished(): Promise<PublishedEntry[]>;
  readPublished(): Promise<PublishedContent | null>;
};

const handlers = {
  "1.0.0": {
    permissions: ["memory:list"],
    run: publishedIndex,
    files: ["published-index.ts"],
  },
  "1.1.0": {
    permissions: ["memory:list", "memory:read"],
    run: publishedDocument,
    files: ["published-index.ts", "published-document.ts"],
  },
} satisfies Record<string, { permissions: SkillPermission[]; files: string[]; run(memory: SkillMemory): Promise<object> }>;

function findHandler(manifest: SkillManifest) {
  if (manifest.runtime !== "server" || manifest.skillId !== "project-memory-ci" ||
      manifest.handler !== "published-memory" || manifest.ciProfile !== `project-memory-ci.${manifest.version}` ||
      !Object.hasOwn(handlers, manifest.version)) return undefined;
  const handler = handlers[manifest.version as keyof typeof handlers];
  if (handler.permissions.length !== manifest.permissions.length ||
      !handler.permissions.every((permission) => (manifest.permissions as SkillPermission[]).includes(permission))) return undefined;
  return handler;
}

export class SkillRunDenied extends Error {}

export class ServerSkillRunner {
  artifacts(manifest: SkillManifest): URL[] {
    return findHandler(manifest)?.files.map((file) => new URL(file, import.meta.url)) ?? [];
  }

  async run(
    request: SkillCiRunRequest, manifest: SkillManifest, installation: SkillInstallation,
    grant: { projectId: string; installationId: string; profile: string; documentKey: DocumentKey | null },
    operations: { listPublished: SkillMemory["listPublished"]; readPublished(key: DocumentKey): ReturnType<SkillMemory["readPublished"]> },
  ) {
    const handler = findHandler(manifest);
    if (!handler || installation.state !== "active" || installation.approvedAt === null ||
        request.projectId !== installation.projectId || request.projectId !== grant.projectId ||
        request.installationId !== installation.id || request.installationId !== grant.installationId ||
        request.skillId !== installation.skillId || request.skillId !== manifest.skillId ||
        request.version !== installation.version || request.version !== manifest.version ||
        request.profile !== manifest.ciProfile || request.profile !== grant.profile ||
        manifest.permissions.length !== installation.permissions.length ||
        !manifest.permissions.every((permission) => installation.permissions.includes(permission))) {
      throw new SkillRunDenied();
    }

    function allow(permission: SkillPermission) {
      if (!installation.permissions.includes(permission)) throw new SkillRunDenied();
    }
    return handler.run({
      listPublished() {
        allow("memory:list");
        return operations.listPublished();
      },
      readPublished() {
        allow("memory:read");
        if (!grant.documentKey) throw new SkillRunDenied();
        return operations.readPublished(grant.documentKey);
      },
    });
  }
}
