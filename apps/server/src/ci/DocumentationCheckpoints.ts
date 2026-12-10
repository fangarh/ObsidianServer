import type { AnalysisCandidate, AnalysisCompletion, AnalysisInput, DocumentationStepInput } from "@project-memory/contracts/repository-analysis";
import type { PoolClient } from "pg";

export type DocumentationPlan = {
  target: AnalysisInput["targets"][number];
  steps: DocumentationStepInput[];
  completed: AnalysisCandidate[];
};

export async function documentationPlan(client: PoolClient, runId: string) {
  const { rows: [plan] } = await client.query<DocumentationPlan>(`
    SELECT target, steps, COALESCE((
      SELECT jsonb_agg(candidate ORDER BY position) FROM ci_documentation_attempts
      WHERE run_id = $1 AND candidate IS NOT NULL
    ), '[]'::jsonb) AS completed
    FROM ci_documentation_plans WHERE run_id = $1
  `, [runId]);
  return plan;
}

export async function saveDocumentationPlan(client: PoolClient, runId: string,
  target: DocumentationPlan["target"], steps: DocumentationStepInput[]) {
  await client.query(`INSERT INTO ci_documentation_plans (run_id, target, steps) VALUES ($1, $2, $3)`,
    [runId, JSON.stringify(target), JSON.stringify(steps)]);
}

export async function documentationAttempt(client: PoolClient, runId: string, grantId: string,
  leaseId: string, completion: AnalysisCompletion) {
  const { rows: [attempt] } = await client.query<{ exact: boolean; receipt: unknown }>(`
    SELECT completion = $4::jsonb AS exact, receipt FROM ci_documentation_attempts
    WHERE (run_id, worker_grant_id, lease_id) = ($1, $2, $3)
  `, [runId, grantId, leaseId, JSON.stringify(completion)]);
  return attempt;
}

export async function documentationFailures(client: PoolClient, runId: string, position: number) {
  const { rows: [result] } = await client.query<{ count: number }>(`
    SELECT count(*)::integer AS count FROM ci_documentation_attempts a
    JOIN ci_documentation_plans p USING (run_id)
    WHERE a.run_id = $1 AND a.position = $2 AND a.candidate IS NULL AND a.finished_at >= p.retry_after
  `, [runId, position]);
  return result.count;
}

export async function saveDocumentationAttempt(client: PoolClient, attempt: {
  runId: string; grantId: string; leaseId: string; position: number; completion: AnalysisCompletion;
  candidate?: AnalysisCandidate; receipt: unknown;
}) {
  await client.query(`
    INSERT INTO ci_documentation_attempts (run_id, worker_grant_id, lease_id, position, completion, candidate, receipt)
    VALUES ($1, $2, $3, $4, $5, $6, $7)
  `, [attempt.runId, attempt.grantId, attempt.leaseId, attempt.position, JSON.stringify(attempt.completion),
    attempt.candidate ? JSON.stringify(attempt.candidate) : null, JSON.stringify(attempt.receipt)]);
}
