import { randomBytes } from "node:crypto";
import type { ProjectId } from "@project-memory/contracts/ids";
import { skillDigest } from "@project-memory/contracts/skill-integrity";
import { SkillInstallation, SkillManifest } from "@project-memory/contracts/skills";
import type { SkillCiGrantRequest, SkillCiRunRequest } from "@project-memory/contracts/skills";
import type { PoolClient } from "pg";

const fields = `id, project_id AS "projectId", skill_id AS "skillId", version, manifest_hash AS "manifestHash",
  permissions, base_id AS "baseId", state, approved_by AS "approvedBy",
  to_char(approved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "approvedAt"`;

export class SkillRepository {
  async registerVersion(client: PoolClient, manifest: SkillManifest, hash: string): Promise<void> {
    await client.query(`
      INSERT INTO skill_versions (skill_id, version, manifest_hash, manifest)
      VALUES ($1, $2, $3, $4) ON CONFLICT (skill_id, version) DO NOTHING
    `, [manifest.skillId, manifest.version, hash, JSON.stringify(manifest)]);
    const stored = await this.getVersion(client, manifest.skillId, manifest.version);
    if (stored?.hash !== hash) throw new Error(`Skill version is immutable: ${manifest.skillId}@${manifest.version}`);
  }

  async list(client: PoolClient) {
    const { rows } = await client.query("SELECT manifest FROM skill_versions ORDER BY skill_id, string_to_array(version, '.')::integer[] DESC");
    return rows.map(({ manifest }) => SkillManifest.parse(manifest));
  }

  async getVersion(client: PoolClient, skillId: string, version: string) {
    const { rows: [row] } = await client.query<{ hash: string; manifest: unknown }>(`
      SELECT manifest_hash AS hash, manifest FROM skill_versions WHERE skill_id = $1 AND version = $2
    `, [skillId, version]);
    return row && { hash: row.hash, manifest: SkillManifest.parse(row.manifest) };
  }

  async currentInstallations(client: PoolClient, projectId: ProjectId) {
    const { rows } = await client.query(`
      WITH last_revoked AS (
        SELECT DISTINCT ON (skill_id, version) id FROM skill_installations AS revoked
        WHERE revoked.project_id = $1 AND revoked.state = 'revoked'
          AND NOT EXISTS (
            SELECT 1 FROM skill_installations AS live
            WHERE (live.project_id, live.skill_id, live.version) = (revoked.project_id, revoked.skill_id, revoked.version)
              AND live.state IN ('active', 'pending', 'approved')
          )
        ORDER BY skill_id, version, revoked_at DESC, id
      )
      SELECT ${fields} FROM skill_installations
      WHERE project_id = $1 AND (state IN ('active', 'pending', 'approved') OR id IN (SELECT id FROM last_revoked))
      ORDER BY skill_id, requested_at DESC, id
    `, [projectId]);
    return rows.map((row) => SkillInstallation.parse(row));
  }

  async installation(client: PoolClient, projectId: ProjectId, installationId: string) {
    const { rows: [row] } = await client.query(`
      SELECT ${fields} FROM skill_installations WHERE project_id = $1 AND id = $2
    `, [projectId, installationId]);
    return row && SkillInstallation.parse(row);
  }

  async preview(client: PoolClient, projectId: ProjectId, userId: string, manifest: SkillManifest, hash: string, baseId: string | null) {
    const { rows: [row] } = await client.query(`
      INSERT INTO skill_installations (project_id, skill_id, version, manifest_hash, permissions, base_id, requested_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING ${fields}
    `, [projectId, manifest.skillId, manifest.version, hash, JSON.stringify(manifest.permissions), baseId, userId]);
    return SkillInstallation.parse(row);
  }

  async approve(client: PoolClient, id: string, userId: string) {
    const { rows: [row] } = await client.query(`
      UPDATE skill_installations SET state = 'approved', approved_by = $2, approved_at = clock_timestamp()
      WHERE id = $1 RETURNING ${fields}
    `, [id, userId]);
    return SkillInstallation.parse(row);
  }

  async activate(client: PoolClient, id: string, baseId: string | null) {
    if (baseId) await client.query("UPDATE skill_installations SET state = 'superseded' WHERE id = $1", [baseId]);
    const { rows: [row] } = await client.query(`
      UPDATE skill_installations SET state = 'active', activated_at = clock_timestamp()
      WHERE id = $1 RETURNING ${fields}
    `, [id]);
    return SkillInstallation.parse(row);
  }

  async revoke(client: PoolClient, installation: SkillInstallation, userId: string) {
    await client.query(`
      UPDATE skill_installations SET state = 'revoked', revoked_by = $4, revoked_at = clock_timestamp()
      WHERE project_id = $1 AND skill_id = $2 AND (id = $3 OR ($5 AND state IN ('pending', 'approved')))
    `, [installation.projectId, installation.skillId, installation.id, userId, installation.state === "active"]);
  }

  async issueGrant(client: PoolClient, projectId: ProjectId, userId: string, profile: string, request: SkillCiGrantRequest) {
    const token = "pmsci_" + randomBytes(32).toString("base64url");
    const { rows: [grant] } = await client.query<{ id: string; expiresAt: Date }>(`
      INSERT INTO skill_ci_grants (project_id, installation_id, token_hash, profile, document_key, issued_by, expires_at)
      VALUES ($1, $2, decode($3, 'hex'), $4, $5, $6, clock_timestamp() + $7::integer * interval '1 second')
      RETURNING id, expires_at AS "expiresAt"
    `, [projectId, request.installationId, skillDigest(token), profile, request.documentKey ?? null, userId, request.expiresInSeconds]);
    return { ...grant, token };
  }

  async revokeGrant(client: PoolClient, projectId: ProjectId, id: string) {
    const result = await client.query(`
      UPDATE skill_ci_grants SET revoked_at = COALESCE(revoked_at, clock_timestamp()) WHERE project_id = $1 AND id = $2
    `, [projectId, id]);
    return result.rowCount === 1;
  }

  async grant(client: PoolClient, request: SkillCiRunRequest, token: string) {
    const { rows: [grant] } = await client.query<{
      projectId: ProjectId; installationId: string; profile: string; documentKey: SkillCiGrantRequest["documentKey"] | null;
    }>(`
      SELECT project_id AS "projectId", installation_id AS "installationId", profile, document_key AS "documentKey"
      FROM skill_ci_grants WHERE project_id = $1 AND installation_id = $2 AND profile = $3
        AND token_hash = decode($4, 'hex') AND revoked_at IS NULL AND expires_at > clock_timestamp() FOR SHARE
    `, [request.projectId, request.installationId, request.profile, skillDigest(token)]);
    return grant && { ...grant, documentKey: grant.documentKey ?? null };
  }
}
