import type { ProjectId } from "@project-memory/contracts/ids";
import type {
  ModelPromptPurpose, PromptActivate, PromptCreate, PromptEntity, PromptId, PromptKind, PromptSave, PromptScope, PromptVersionId,
} from "@project-memory/contracts/prompts";
import type { Pool, PoolClient } from "pg";
import { ProjectAccessPolicy, ProjectError, projectNotFound } from "../access/ProjectAccessPolicy.ts";
import type { ProjectActor } from "../access/ProjectAccessPolicy.ts";
import { inTransaction } from "../db/Pool.ts";
import { lockProjectForRead, lockProjectMemberRole } from "../projects/ProjectRepository.ts";

export type PromptAccess = {
  client: PoolClient;
  userId: string;
  projectId: ProjectId | null;
  permissions: { canManage: boolean; canPrepare: boolean; canApply: boolean };
};
type PromptRow = Omit<PromptEntity, "purpose"> & { purpose: ModelPromptPurpose | null };
type VersionInfo = { id: PromptVersionId; number: number; authorUserId: string | null; createdAt: Date };
type Version = VersionInfo & { text: string };
type Activation = { stateVersion: number; versionId: PromptVersionId; previousVersionId: PromptVersionId | null;
  actorUserId: string | null; recordedAt: Date };
type ProjectAssignment = {
  id: string; projectId: ProjectId; projectName: string; grantedBy: string; grantedAt: Date;
  revokedBy: string | null; revokedAt: Date | null;
};
type AvailableVersion = { promptId: PromptId; kind: PromptKind; title: string; versionId: PromptVersionId; number: number };

const promptColumns = `p.id, p.kind, p.title, p.purpose, p.state_version AS "stateVersion", p.active_version_id AS "activeVersionId"`;
const versionColumns = `v.id, v.number, v.author_user_id AS "authorUserId", v.created_at AS "createdAt"`;
const visiblePrompt = `p.project_id IS NOT DISTINCT FROM $1::uuid
    AND ($2 OR ($3 AND p.kind = 'user' AND p.created_by = $4))`;

function promptNotFound() {
  return new ProjectError(404, "Prompt not found");
}

function assertAllowed(allowed: boolean) {
  if (!allowed) throw new ProjectError(403, "Forbidden");
}

function promptEntity({ purpose, ...prompt }: PromptRow): PromptEntity {
  return purpose === null ? prompt : { ...prompt, purpose };
}

export class PromptService {
  readonly #pool: Pool;

  constructor(pool: Pool) {
    this.#pool = pool;
  }

  withSession<Result>(scope: PromptScope, resolve: (client: PoolClient) => Promise<ProjectActor>,
    operation: (access: PromptAccess) => Promise<Result>) {
    return inTransaction(this.#pool, async (client) => {
      const { userId, platformAdmin } = await resolve(client);
      const projectId = scope.scope === "project" ? scope.projectId : null;
      let canManage = platformAdmin;
      if (projectId !== null) {
        if (!await lockProjectForRead(client, projectId)) throw projectNotFound();
        const role = ProjectAccessPolicy.assertProjectMember(await lockProjectMemberRole(client, projectId, userId));
        canManage = ProjectAccessPolicy.canMaintainProject(role);
      }
      const canPrepare = canManage || (await client.query(`
        SELECT 1 FROM prompt_preparers WHERE project_id IS NOT DISTINCT FROM $1::uuid AND user_id = $2 FOR SHARE
      `, [projectId, userId])).rowCount === 1;

      return operation({ client, userId, projectId, permissions: { canManage, canPrepare, canApply: projectId !== null && canManage } });
    });
  }

  async list({ client, projectId, userId, permissions }: PromptAccess) {
    assertAllowed(permissions.canManage || permissions.canPrepare);
    const { rows } = await client.query<PromptRow>(`
      SELECT ${promptColumns} FROM prompts p WHERE ${visiblePrompt} ORDER BY lower(p.title), p.id
    `, [projectId, permissions.canManage, permissions.canPrepare, userId]);
    return rows.map(promptEntity);
  }

  async create({ client, projectId, userId, permissions }: PromptAccess, input: PromptCreate) {
    assertAllowed(permissions.canManage || (permissions.canPrepare && input.kind === "user"));
    const { rows: [{ id }] } = await client.query<{ id: PromptId }>(`
      INSERT INTO prompts (project_id, kind, title, created_by) VALUES ($1, $2, $3, $4) RETURNING id
    `, [projectId, input.kind, input.title, userId]);
    return { id, versionId: await this.#appendVersion(client, id, userId, input.text) };
  }

  async #prompt({ client, projectId, userId, permissions }: PromptAccess, id: PromptId, write = false) {
    const { rows: [prompt] } = await client.query<PromptRow>(`
      SELECT ${promptColumns} FROM prompts p WHERE ${visiblePrompt} AND p.id = $5
      ${write ? "FOR UPDATE" : "FOR SHARE"}
    `, [projectId, permissions.canManage, permissions.canPrepare, userId, id]);
    if (!prompt) throw promptNotFound();
    return promptEntity(prompt);
  }

  async history(access: PromptAccess, id: PromptId) {
    const prompt = await this.#prompt(access, id);
    const { client, userId, permissions: { canManage } } = access;
    const { rows: versions } = await client.query<VersionInfo>(`
      SELECT ${versionColumns} FROM prompt_versions v
      WHERE v.prompt_id = $1 AND ($2 OR v.author_user_id = $3) ORDER BY v.number DESC
    `, [id, canManage, userId]);
    const activations = canManage ? (await client.query<Activation>(`
      SELECT state_version AS "stateVersion", version_id AS "versionId", previous_version_id AS "previousVersionId",
             actor_user_id AS "actorUserId", recorded_at AS "recordedAt"
      FROM prompt_activation_events WHERE prompt_id = $1 ORDER BY state_version DESC
    `, [id])).rows : [];
    return { ...prompt, versions, activations };
  }

  async version(access: PromptAccess, id: PromptId, versionId: PromptVersionId) {
    await this.#prompt(access, id);
    const { rows: [version] } = await access.client.query<Version>(`
      SELECT ${versionColumns}, v.body AS text FROM prompt_versions v
      WHERE v.prompt_id = $1 AND v.id = $2 AND ($3 OR v.author_user_id = $4)
    `, [id, versionId, access.permissions.canManage, access.userId]);
    if (!version) throw promptNotFound();
    return version;
  }

  async #appendVersion(client: PoolClient, id: PromptId, userId: string, text: string) {
    const { rows: [version] } = await client.query<{ id: PromptVersionId }>(`
      INSERT INTO prompt_versions (prompt_id, number, body, author_user_id)
      SELECT $1, COALESCE(max(number), 0) + 1, $2, $3 FROM prompt_versions WHERE prompt_id = $1
      RETURNING id
    `, [id, text, userId]);
    return version.id;
  }

  async save(access: PromptAccess, id: PromptId, input: PromptSave) {
    const prompt = await this.#prompt(access, id, true);
    if (prompt.stateVersion !== input.expectedVersion) throw new ProjectError(409, "Prompt version changed");
    const { client, userId } = access;
    const versionId = await this.#appendVersion(client, id, userId, input.text);
    await client.query("UPDATE prompts SET state_version = state_version + 1 WHERE id = $1", [id]);
    return { id, versionId };
  }

  async activate(access: PromptAccess, id: PromptId, input: PromptActivate) {
    assertAllowed(access.permissions.canManage);
    const prompt = await this.#prompt(access, id, true);
    if (prompt.stateVersion !== input.expectedVersion) throw new ProjectError(409, "Prompt version changed");
    const { client, userId } = access;
    const versionId = input.versionId.toLowerCase();
    if (prompt.activeVersionId === versionId) return;
    const version = await client.query("SELECT 1 FROM prompt_versions WHERE prompt_id = $1 AND id = $2", [id, versionId]);
    if (!version.rowCount) throw promptNotFound();
    const stateVersion = prompt.stateVersion + 1;
    await client.query("UPDATE prompts SET state_version = $3, active_version_id = $2 WHERE id = $1", [id, versionId, stateVersion]);
    await client.query(`
      INSERT INTO prompt_activation_events (prompt_id, state_version, previous_version_id, version_id, actor_user_id)
      VALUES ($1, $2, $3, $4, $5)
    `, [id, stateVersion, prompt.activeVersionId, versionId, userId]);
  }

  async preparers({ client, projectId, permissions }: PromptAccess) {
    assertAllowed(permissions.canManage);
    return (await client.query<{ userId: string }>(`
      SELECT user_id AS "userId" FROM prompt_preparers WHERE project_id IS NOT DISTINCT FROM $1::uuid ORDER BY user_id
    `, [projectId])).rows;
  }

  async setPreparer({ client, projectId, userId, permissions }: PromptAccess, targetUserId: string, grant: boolean) {
    assertAllowed(permissions.canManage);
    if (!grant) {
      await client.query("DELETE FROM prompt_preparers WHERE project_id IS NOT DISTINCT FROM $1::uuid AND user_id = $2", [projectId, targetUserId]);
      return;
    }
    const matchingAccount = projectId === null ? (await client.query(`
      SELECT 1 FROM app_users target JOIN app_users owner ON target.issuer = owner.issuer
      WHERE target.id = $1 AND owner.id = $2 FOR KEY SHARE OF target
    `, [targetUserId, userId])).rowCount === 1 : Boolean(await lockProjectMemberRole(client, projectId, targetUserId));
    if (!matchingAccount) throw new ProjectError(422, "User is unavailable in this scope");
    await client.query(`
      INSERT INTO prompt_preparers (project_id, user_id, granted_by) VALUES ($1, $2, $3)
      ON CONFLICT (project_id, user_id) DO NOTHING
    `, [projectId, targetUserId, userId]);
  }

  async assignments(access: PromptAccess, id: PromptId, versionId: PromptVersionId) {
    assertAllowed(access.projectId === null && access.permissions.canManage);
    await this.version(access, id, versionId);
    return (await access.client.query<ProjectAssignment>(`
      SELECT a.id, a.project_id AS "projectId", p.name AS "projectName", a.granted_by AS "grantedBy", a.granted_at AS "grantedAt",
             a.revoked_by AS "revokedBy", a.revoked_at AS "revokedAt"
      FROM prompt_project_assignments a JOIN projects p ON p.id = a.project_id
      WHERE a.prompt_id = $1 AND a.version_id = $2 ORDER BY a.granted_at DESC, a.id
    `, [id, versionId])).rows;
  }

  async setAssignment(access: PromptAccess, id: PromptId, versionId: PromptVersionId, targetProjectId: ProjectId, grant: boolean) {
    assertAllowed(access.projectId === null && access.permissions.canManage);
    await this.version(access, id, versionId);
    const { client, userId } = access;
    if (!await lockProjectForRead(client, targetProjectId)) throw projectNotFound();
    if (grant) {
      await client.query(`
        INSERT INTO prompt_project_assignments (project_id, prompt_id, version_id, granted_by) VALUES ($1, $2, $3, $4)
        ON CONFLICT (project_id, prompt_id, version_id) WHERE revoked_at IS NULL DO NOTHING
      `, [targetProjectId, id, versionId, userId]);
    } else {
      await client.query(`
        UPDATE prompt_project_assignments SET revoked_by = $4, revoked_at = statement_timestamp()
        WHERE project_id = $1 AND prompt_id = $2 AND version_id = $3 AND revoked_at IS NULL
      `, [targetProjectId, id, versionId, userId]);
    }
  }

  async availablePlatformVersions({ client, projectId, permissions }: PromptAccess) {
    assertAllowed(permissions.canApply);
    return (await client.query<AvailableVersion>(`
      SELECT p.id AS "promptId", p.kind, p.title, v.id AS "versionId", v.number
      FROM prompt_project_assignments a JOIN prompts p ON p.id = a.prompt_id
      JOIN prompt_versions v ON v.prompt_id = a.prompt_id AND v.id = a.version_id
      WHERE a.project_id = $1 AND a.revoked_at IS NULL ORDER BY lower(p.title), p.id, v.number DESC
    `, [projectId])).rows;
  }

  async sectionVersions({ client, projectId, permissions }: PromptAccess) {
    assertAllowed(permissions.canManage);
    return (await client.query<AvailableVersion & { scope: "platform" | "project"; active: boolean }>(`
      SELECT p.id AS "promptId", p.kind, p.title, v.id AS "versionId", v.number, p.scope,
             COALESCE(p.active_version_id = v.id, false) AS active
      FROM prompts p JOIN prompt_versions v ON v.prompt_id = p.id
      WHERE p.project_id IS NOT DISTINCT FROM $1::uuid OR EXISTS (
        SELECT 1 FROM prompt_project_assignments a WHERE a.project_id = $1 AND a.prompt_id = p.id
          AND a.version_id = v.id AND a.revoked_at IS NULL
      )
      ORDER BY lower(p.title), p.id, v.number DESC
    `, [projectId])).rows;
  }

  async sectionVersion(access: PromptAccess, id: PromptId, versionId: PromptVersionId, kind: PromptKind) {
    assertAllowed(access.permissions.canManage);
    if (access.projectId === null) {
      const { kind: actual } = await this.#prompt(access, id);
      if (actual !== kind) throw promptNotFound();
      return this.version(access, id, versionId);
    }
    const version = await this.versionForProject(access, id, versionId);
    if (version.kind !== kind) throw promptNotFound();
    return version;
  }

  async versionForProject({ client, projectId, permissions }: PromptAccess, id: PromptId, versionId: PromptVersionId) {
    assertAllowed(permissions.canApply);
    const { rows: [version] } = await client.query<Version & { promptId: PromptId; kind: PromptKind; title: string }>(`
      SELECT ${versionColumns}, v.body AS text, p.id AS "promptId", p.kind, p.title
      FROM prompts p JOIN prompt_versions v ON v.prompt_id = p.id
      WHERE p.id = $2 AND v.id = $3 AND (p.project_id = $1 OR EXISTS (
        SELECT 1 FROM prompt_project_assignments a WHERE a.project_id = $1 AND a.prompt_id = p.id
          AND a.version_id = v.id AND a.revoked_at IS NULL FOR SHARE
      ))
    `, [projectId, id, versionId]);
    if (!version) throw promptNotFound();
    return version;
  }
}
