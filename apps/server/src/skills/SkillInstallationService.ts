import type { ProjectId } from "@project-memory/contracts/ids";
import { manifestDigest } from "@project-memory/contracts/skill-integrity";
import type { SkillCiGrantRequest, SkillCiRunRequest, SkillInstallation, SkillManifest } from "@project-memory/contracts/skills";
import type { Pool, PoolClient } from "pg";
import { SkillRunDenied } from "../../../worker/src/skills/ServerSkillRunner.ts";
import { ProjectAccessPolicy, ProjectError, projectNotFound } from "../access/ProjectAccessPolicy.ts";
import type { ProjectActor } from "../access/ProjectAccessPolicy.ts";
import { inTransaction } from "../db/Pool.ts";
import type { DocumentRepository } from "../documents/DocumentRepository.ts";
import { lockProjectMemberRole } from "../projects/ProjectRepository.ts";
import type { SkillRegistry } from "./SkillRegistry.ts";

export type SkillAccess = { client: PoolClient; projectId: ProjectId; userId: string; canManage: boolean };
type Access = SkillAccess;
type Resolve = (client: PoolClient) => Promise<ProjectActor | null>;
const forbidden = () => new ProjectError(403, "Forbidden");
const stale = () => new ProjectError(409, "Skill review is stale or no longer active");

export class SkillInstallationService {
  readonly pool: Pool;
  readonly registry: SkillRegistry;
  readonly documents: DocumentRepository;

  constructor(pool: Pool, registry: SkillRegistry, documents: DocumentRepository) {
    this.pool = pool;
    this.registry = registry;
    this.documents = documents;
  }

  async withSession<Result>(projectId: ProjectId, write: boolean, resolve: Resolve, action: (access: Access) => Promise<Result>) {
    return inTransaction(this.pool, async (client) => {
      const actor = await resolve(client);
      if (!actor) throw new ProjectError(401, "Unauthorized");
      if (!await this.#lockProject(client, projectId, write)) throw projectNotFound();
      const role = ProjectAccessPolicy.assertProjectMember(await lockProjectMemberRole(client, projectId, actor.userId));
      if (write) ProjectAccessPolicy.assertMaintainsProject(role);
      return action({ client, projectId, userId: actor.userId, canManage: ProjectAccessPolicy.canMaintainProject(role) });
    });
  }

  async list({ client, projectId, canManage }: Access) {
    const versions = await this.registry.list(client);
    const installations = await this.registry.repository.currentInstallations(client, projectId);
    return { versions, installations, canManage };
  }

  async preview(access: Access, skillId: string, version: string) {
    const { client, projectId, userId } = access;
    const release = await this.registry.getVersion(client, skillId, version);
    if (!release) throw new ProjectError(404, "Skill version not found");
    const versions = (await this.registry.repository.currentInstallations(client, projectId))
      .filter((installation) => installation.skillId === skillId);
    const active = versions.find((installation) => installation.state === "active");
    const baseId = active?.id ?? null;
    const installation = versions.find((item) => item.version === version &&
      (item.id === baseId || (item.baseId === baseId && (item.state === "pending" || item.state === "approved"))))
      ?? await this.registry.repository.preview(client, projectId, userId, release.manifest, release.hash, baseId);
    const previous = active?.permissions ?? [];
    return {
      installation, manifest: release.manifest,
      added: release.manifest.permissions.filter((permission) => !previous.includes(permission)),
      removed: previous.filter((permission) => !release.manifest.permissions.includes(permission)),
    };
  }

  async approve(access: Access, id: string, manifestHash: string) {
    const installation = await this.#installation(access, id);
    if (installation.manifestHash !== manifestHash) throw stale();
    if (installation.state === "active") return installation;
    await this.#assertCurrentBase(access, installation);
    return installation.state === "approved" ? installation : this.registry.repository.approve(access.client, id, access.userId);
  }

  async activate(access: Access, id: string) {
    const installation = await this.#installation(access, id);
    if (installation.state === "active") return installation;
    if (installation.state !== "approved") throw stale();
    await this.#assertCurrentBase(access, installation);
    return this.registry.repository.activate(access.client, id, installation.baseId);
  }

  async revoke(access: Access, id: string) {
    const installation = await this.#installation(access, id);
    if (installation.state === "superseded") throw stale();
    if (installation.state !== "revoked") await this.registry.repository.revoke(access.client, installation, access.userId);
  }

  async issueGrant(access: Access, request: SkillCiGrantRequest) {
    const installation = await this.#installation(access, request.installationId);
    const manifest = await this.#activeManifest(access.client, installation);
    if (!manifest || manifest.runtime !== "server" ||
        manifest.permissions.includes("memory:read") !== (request.documentKey !== undefined)) throw forbidden();
    return this.registry.repository.issueGrant(access.client, access.projectId, access.userId, manifest.ciProfile, request);
  }

  async revokeGrant(access: Access, id: string) {
    if (!await this.registry.repository.revokeGrant(access.client, access.projectId, id)) {
      throw new ProjectError(404, "Skill CI grant not found");
    }
  }

  async run(request: SkillCiRunRequest, token: string) {
    return inTransaction(this.pool, async (client) => {
      if (!await this.#lockProject(client, request.projectId, false)) throw forbidden();
      const grant = await this.registry.repository.grant(client, request, token);
      if (!grant) throw forbidden();
      const installation = await this.registry.repository.installation(client, request.projectId, request.installationId);
      const manifest = installation && await this.#activeManifest(client, installation);
      if (!manifest || !installation) throw forbidden();
      try {
        const result = await this.registry.runner.run(request, manifest, installation, grant, {
          listPublished: () => this.documents.listCurrent(client, request.projectId, 101),
          readPublished: async (key) => {
            const revision = await this.documents.getRevision(client, request.projectId, key, undefined, false);
            return revision ? { key, revisionId: revision.id, markdown: revision.markdown } : null;
          },
        });
        return { ...request, result };
      } catch (error) {
        if (error instanceof SkillRunDenied) throw forbidden();
        throw error;
      }
    });
  }

  async #lockProject(client: PoolClient, projectId: ProjectId, write: boolean) {
    const result = await client.query(`
      SELECT id FROM projects WHERE id = $1 AND status = 'active' ${write ? "FOR UPDATE" : "FOR SHARE"}
    `, [projectId]);
    return result.rowCount === 1;
  }

  async #installation({ client, projectId }: Access, id: string) {
    const installation = await this.registry.repository.installation(client, projectId, id);
    if (!installation) throw new ProjectError(404, "Skill installation not found");
    return installation;
  }

  async #assertCurrentBase({ client, projectId }: Access, installation: SkillInstallation) {
    if (installation.state !== "pending" && installation.state !== "approved") throw stale();
    const active = (await this.registry.repository.currentInstallations(client, projectId))
      .find((item) => item.skillId === installation.skillId && item.state === "active");
    if ((active?.id ?? null) !== installation.baseId) throw stale();
  }

  async #activeManifest(client: PoolClient, installation: SkillInstallation): Promise<SkillManifest | undefined> {
    if (installation.state !== "active" || !installation.approvedAt) return undefined;
    const release = await this.registry.getVersion(client, installation.skillId, installation.version);
    if (release?.hash === installation.manifestHash && manifestDigest(release.manifest) === release.hash &&
        this.registry.runner.artifacts(release.manifest).length) return release.manifest;
  }
}
