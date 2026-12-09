import { createHash } from "node:crypto";
import { ProjectRole } from "@project-memory/contracts/access";
import { ProjectId, RepositoryBinding } from "@project-memory/contracts/ids";
import type { Pool, PoolClient } from "pg";
import type { ProjectScope } from "../access/ProjectAccessPolicy.ts";
import { inTransaction } from "../db/Pool.ts";
import type { MaintainerAssignment, Project, ProjectMember, ProjectMembershipEvent, ProjectSummary } from "./Project.ts";
import type { RepositoryMetadata } from "./RepositoryMetadata.ts";

type SummaryRow = {
  id: string;
  name: string;
  description: string;
  status: ProjectSummary["status"];
};

type ProjectRow = SummaryRow & {
  repository_provider: string;
  repository_id: string;
  repository_name: string;
  repository_url: string;
  default_branch: string;
  binding_version: number;
};

function summary(row: SummaryRow): ProjectSummary {
  return {
    id: ProjectId.parse(row.id), name: row.name, description: row.description, status: row.status,
  };
}

function project(row: ProjectRow): Project {
  return {
    ...summary(row),
    repository: RepositoryBinding.parse({
      projectId: row.id,
      provider: row.repository_provider,
      repositoryId: row.repository_id,
      name: row.repository_name,
      url: row.repository_url,
      defaultBranch: row.default_branch,
      version: row.binding_version,
    }),
  };
}

const visibleProjects = `
  FROM projects p
  JOIN project_memberships m ON m.project_id = p.id AND m.user_id = $1
`;

export async function lockProjectForRead(client: PoolClient, id: ProjectId): Promise<boolean> {
  // Membership writers take an exclusive project lock before touching dependent rows.
  const result = await client.query("SELECT id FROM projects WHERE id = $1 FOR KEY SHARE", [id]);
  return result.rowCount === 1;
}

export async function lockProjectMemberRole(client: PoolClient, id: ProjectId, userId: string): Promise<ProjectRole | undefined> {
  const { rows: [member] } = await client.query<{ role: string }>(`
    SELECT role FROM project_memberships WHERE project_id = $1 AND user_id = $2 FOR SHARE
  `, [id, userId]);
  return member && ProjectRole.parse(member.role);
}

export class ProjectRepository {
  readonly #pool: Pool;

  constructor(pool: Pool) {
    this.#pool = pool;
  }

  transaction<Result>(operation: (client: PoolClient) => Promise<Result>): Promise<Result> {
    return inTransaction(this.#pool, operation);
  }

  async listVisible(scope: ProjectScope, search: string, connection: Pool | PoolClient = this.#pool): Promise<ProjectSummary[]> {
    const { rows } = await connection.query<SummaryRow>(`
      SELECT p.id, p.name, p.description, p.status
      ${visibleProjects}
      WHERE strpos(lower(p.name), lower($2)) > 0
      ORDER BY lower(p.name), p.id
    `, [scope.userId, search]);
    return rows.map(summary);
  }

  async listGranted(client: PoolClient, id: ProjectId, search: string): Promise<ProjectSummary[]> {
    const { rows } = await client.query<SummaryRow>(`
      SELECT id, name, description, status FROM projects
      WHERE id = $1 AND strpos(lower(name), lower($2)) > 0
    `, [id, search]);
    return rows.map(summary);
  }

  async hasMaintainedProject(client: PoolClient, { userId }: ProjectScope): Promise<boolean> {
    const { rows: [{ found }] } = await client.query<{ found: boolean }>(`
      SELECT EXISTS (
        SELECT 1 FROM project_memberships WHERE user_id = $1 AND role = 'maintainer'
      ) AS found
    `, [userId]);
    return found;
  }

  async findVisibleById(scope: ProjectScope, id: ProjectId, connection: Pool | PoolClient = this.#pool): Promise<Project | undefined> {
    const { rows: [row] } = await connection.query<ProjectRow>(`
      SELECT p.*
      ${visibleProjects}
      WHERE p.id = $2
    `, [scope.userId, id]);
    return row && project(row);
  }

  async lockBinding(
    client: PoolClient,
    { provider, repositoryId }: Pick<RepositoryMetadata, "provider" | "repositoryId">,
  ): Promise<void> {
    const key = createHash("sha256")
      .update(JSON.stringify(["project-registration", provider, repositoryId]))
      .digest().readBigInt64BE().toString();
    await client.query("SELECT pg_advisory_xact_lock($1::bigint)", [key]);
  }

  async saveBinding(client: PoolClient, metadata: RepositoryMetadata): Promise<{ project: Project; created: boolean }> {
    const values = [
      metadata.provider, metadata.repositoryId, metadata.projectName, metadata.description,
      metadata.status, metadata.name, metadata.url, metadata.defaultBranch,
    ];
    const { rows: [inserted] } = await client.query<ProjectRow>(`
      INSERT INTO projects (
        repository_provider, repository_id, name, description, status, repository_name, repository_url, default_branch
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      ON CONFLICT (repository_provider, repository_id) DO NOTHING
      RETURNING *
    `, values);
    if (inserted) return { project: project(inserted), created: true };

    const { rows: [updated] } = await client.query<ProjectRow>(`
      UPDATE projects
      SET name = $3, description = $4, status = $5, repository_name = $6, repository_url = $7,
          binding_version = binding_version + (default_branch <> $8)::integer,
          default_branch = $8
      WHERE repository_provider = $1 AND repository_id = $2
      RETURNING *
    `, values);
    return { project: project(updated), created: false };
  }

  // Every membership mutation locks the project before reading roles.
  async lockProject(client: PoolClient, id: ProjectId): Promise<boolean> {
    const result = await client.query("SELECT id FROM projects WHERE id = $1 FOR UPDATE", [id]);
    return result.rowCount === 1;
  }

  async hasUser(client: PoolClient, userId: string): Promise<boolean> {
    const result = await client.query("SELECT id FROM app_users WHERE id = $1 FOR KEY SHARE", [userId]);
    return result.rowCount === 1;
  }

  async role(client: PoolClient, id: ProjectId, userId: string): Promise<ProjectRole | undefined> {
    const { rows: [row] } = await client.query<{ role: string }>(
      "SELECT role FROM project_memberships WHERE project_id = $1 AND user_id = $2",
      [id, userId],
    );
    return row && ProjectRole.parse(row.role);
  }

  async listMaintainerAssignments(): Promise<MaintainerAssignment[]> {
    const { rows } = await this.#pool.query<MaintainerAssignment>(`
      SELECT p.id AS "projectId", p.name AS "projectName", m.user_id AS "maintainerUserId"
      FROM projects p
      LEFT JOIN project_memberships m ON m.project_id = p.id AND m.role = 'maintainer'
      ORDER BY lower(p.name), p.id
    `);
    return rows;
  }

  async members(client: PoolClient, id: ProjectId): Promise<ProjectMember[]> {
    const { rows } = await client.query<ProjectMember>(`
      SELECT user_id AS "userId", role FROM project_memberships
      WHERE project_id = $1
      ORDER BY role = 'maintainer' DESC, user_id
    `, [id]);
    return rows;
  }

  async history(client: PoolClient, id: ProjectId, maintainersOnly = false): Promise<ProjectMembershipEvent[]> {
    // The platform view exposes only transitions into or out of the maintainer role.
    const { rows } = await client.query<ProjectMembershipEvent>(`
      SELECT id::text, user_id AS "userId", actor_user_id AS "actorUserId", recorded_at AS "recordedAt",
             CASE WHEN NOT $2 OR previous_role = 'maintainer' THEN previous_role END AS "previousRole",
             CASE WHEN NOT $2 OR role = 'maintainer' THEN role END AS role
      FROM project_membership_events
      WHERE project_id = $1 AND (NOT $2 OR previous_role = 'maintainer' OR role = 'maintainer')
      ORDER BY project_membership_events.id DESC
    `, [id, maintainersOnly]);
    return rows;
  }

  async changeRole(
    client: PoolClient, id: ProjectId, userId: string, actorUserId: string,
    previousRole: ProjectRole | null, role: ProjectRole | null,
  ): Promise<void> {
    if (previousRole === role) return;
    if (role === null) {
      await client.query("DELETE FROM project_memberships WHERE project_id = $1 AND user_id = $2", [id, userId]);
    } else {
      await client.query(`
        INSERT INTO project_memberships (project_id, user_id, role)
        VALUES ($1, $2, $3)
        ON CONFLICT (project_id, user_id) DO UPDATE SET role = EXCLUDED.role
      `, [id, userId, role]);
    }
    await client.query(`
      INSERT INTO project_membership_events (project_id, user_id, actor_user_id, previous_role, role)
      VALUES ($1, $2, $3, $4, $5)
    `, [id, userId, actorUserId, previousRole, role]);
  }
}
