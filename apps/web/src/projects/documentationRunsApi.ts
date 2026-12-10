import { isRecord, projectApiPath, requestOptions } from "../api";
import type { Endpoint } from "../api";
import { isRevisionId } from "../documents/api";

const documentationProfiles = new Map([
  ["documentation/workflows", ["hermes-documentation-workflows.v1", "hermes-documentation-workflows.v2"]],
  ["documentation/integrations", ["hermes-documentation-integrations.v1", "hermes-documentation-integrations.v2"]],
]);

export const runStatusLabels = {
  queued: "В очереди",
  running: "Выполняется",
  succeeded: "Завершён",
  failed: "Ошибка",
};

type DocumentationRunProgress = { completed: number; total: number };

type DocumentationRun = {
  id: string;
  profileVersion: string;
  commitSha: string;
  status: keyof typeof runStatusLabels;
  documentKey: string;
  progress?: DocumentationRunProgress;
  canResume?: true;
  proposalRevisionId?: string;
  reason?: string;
};

type DocumentationRunList = { runs: DocumentationRun[] };

function isDocumentationRunProgress(value: unknown): value is DocumentationRunProgress {
  if (!isRecord(value)) return false;
  const { completed, total } = value;
  return typeof completed === "number" && Number.isInteger(completed) && completed >= 0 &&
    typeof total === "number" && Number.isInteger(total) && total > 0 && completed <= total;
}

function isDocumentationRun(value: unknown): value is DocumentationRun {
  if (!isRecord(value)) return false;
  const { id, profileVersion, commitSha, status, documentKey, progress, canResume, proposalRevisionId, reason } = value;
  return isRevisionId(id) && typeof profileVersion === "string" &&
    typeof documentKey === "string" && documentationProfiles.get(documentKey)?.includes(profileVersion) === true &&
    typeof commitSha === "string" && /^[a-f0-9]{40}$/.test(commitSha) &&
    typeof status === "string" && Object.hasOwn(runStatusLabels, status) &&
    (progress === undefined || isDocumentationRunProgress(progress)) &&
    (canResume === undefined || canResume === true) &&
    (proposalRevisionId === undefined || isRevisionId(proposalRevisionId)) &&
    (reason === undefined || typeof reason === "string");
}

function isDocumentationRunList(value: unknown): value is DocumentationRunList {
  return isRecord(value) && Array.isArray(value.runs) && value.runs.every(isDocumentationRun);
}

const documentationRunsPath = (projectId: string) => `${projectApiPath(projectId)}/documentation/runs`;

export function documentationRunsEndpoint(projectId: string): Endpoint<DocumentationRunList> {
  return { url: documentationRunsPath(projectId), decode: isDocumentationRunList };
}

export async function resumeDocumentationRun(projectId: string, runId: string): Promise<void> {
  const response = await fetch(`${documentationRunsPath(projectId)}/${runId}/resume`, { ...requestOptions, method: "POST" });
  if (!response.ok) throw new Error("Resume failed");
}
