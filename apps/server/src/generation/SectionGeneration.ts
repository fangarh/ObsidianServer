import { createHash, randomUUID } from "node:crypto";
import type { DocumentKey, RevisionId } from "@project-memory/contracts/knowledge";
import type { ModelPrompt } from "@project-memory/contracts/prompts";
import { SectionAnalysisOutput } from "@project-memory/contracts/sections";
import type {
  GenerationProvenance, GenerationTarget, SectionGenerationRequest, SectionPromptBinding, SectionPrompts,
} from "@project-memory/contracts/sections";
import type { Pool } from "pg";
import { HermesError } from "../../../worker/src/analysis/HermesClient.ts";
import { McpWriteError } from "../access/McpWriteError.ts";
import { ProjectAccessPolicy, ProjectError } from "../access/ProjectAccessPolicy.ts";
import { documentNotFound } from "../documents/DocumentService.ts";
import type { DocumentProjectAccess, DocumentService } from "../documents/DocumentService.ts";
import { MarkdownParser } from "../documents/MarkdownParser.ts";
import { ProjectSections } from "../projects/ProjectSections.ts";
import { selectModelPrompt } from "../prompts/ModelPrompts.ts";
import type { PromptAccess, PromptService } from "../prompts/PromptService.ts";

const systemSections = [
  { key: "documentation", title: "Документация" },
  { key: "description", title: "Описание" },
  { key: "architecture", title: "Архитектура" },
];

type Binding = SectionPrompts & { id: string; target: GenerationTarget | null };
export type BindingChange = { expectedBindingId: string | null; binding: SectionPrompts | SectionPromptBinding | null };
export type SectionAnalysisInput = {
  provenance: GenerationProvenance;
  targetMarkdown: string;
  system: string;
  user: string | null;
  modelPrompt?: ModelPrompt;
  sources: Array<GenerationProvenance["sources"][number] & { markdown: string }>;
};
export type SectionAnalyzer = {
  profileVersion: string;
  readonly hermes?: true;
  analyze(input: SectionAnalysisInput, callId: string, recordCompletion: (id: string) => void): Promise<unknown>;
};

export const sectionAnalysisFixture = {
  profileVersion: "section-fixture/v1",
  async analyze(_input: SectionAnalysisInput) {
    return { markdown: "Проверочный результат генерации раздела." };
  },
} satisfies SectionAnalyzer;

type Run = {
  runId: string;
  documentKey: DocumentKey;
  status: "running" | "proposed" | "conflict" | "failed";
  proposalRevisionId: RevisionId | null;
  error: string | null;
  hermesCallId: string | null;
  hermesCompletionId: string | null;
  provenance: GenerationProvenance;
};
type WithProject = <Result>(operation: (access: DocumentProjectAccess) => Promise<Result>) => Promise<Result>;

const expired = "status = 'running' AND deadline_at <= statement_timestamp()";
const runColumns = `id AS "runId", document_key AS "documentKey",
  CASE WHEN ${expired} THEN 'failed' ELSE status END AS status,
  proposal_revision_id AS "proposalRevisionId", CASE WHEN ${expired} THEN 'analysis_timeout' ELSE error END AS error,
  hermes_call_id AS "hermesCallId", hermes_completion_id AS "hermesCompletionId", provenance`;
const bindingColumns = `section_key AS "sectionKey", binding_id AS id,
  json_build_object('promptId', system_prompt_id, 'versionId', system_version_id) AS system,
  CASE WHEN user_prompt_id IS NOT NULL THEN
    json_build_object('promptId', user_prompt_id, 'versionId', user_version_id) END AS "user",
  CASE WHEN document_key IS NOT NULL THEN
    json_build_object('documentKey', document_key, 'headingId', heading_id) END AS target`;
const parser = new MarkdownParser();

function projectPromptAccess(access: DocumentProjectAccess): PromptAccess {
  const canManage = ProjectAccessPolicy.canMaintainProject(access.role);
  return { ...access, permissions: { canManage, canApply: canManage, canPrepare: canManage } };
}

function changed() {
  return new ProjectError(409, "Generation binding or target changed");
}

function samePrompts(left: SectionPrompts, right: SectionPrompts) {
  return left.system.promptId === right.system.promptId.toLowerCase() && left.system.versionId === right.system.versionId.toLowerCase() &&
    left.user?.promptId === right.user?.promptId.toLowerCase() && left.user?.versionId === right.user?.versionId.toLowerCase();
}

function sameTarget(left: GenerationTarget | null, right: GenerationTarget) {
  return left?.documentKey === right.documentKey && left.headingId === right.headingId;
}

export class SectionGeneration {
  readonly #pool: Pool;
  readonly #documents: DocumentService;
  readonly #prompts: PromptService;
  readonly #analyzer?: SectionAnalyzer;
  readonly #background = new Set<Promise<unknown>>();

  constructor(pool: Pool, documents: DocumentService, prompts: PromptService, analyzer?: SectionAnalyzer) {
    this.#pool = pool;
    this.#documents = documents;
    this.#prompts = prompts;
    this.#analyzer = analyzer;
  }

  async drain() {
    await Promise.allSettled(this.#background);
  }

  async settings(access: PromptAccess) {
    const versions = await this.#prompts.sectionVersions(access);
    const { client, projectId } = access;
    const sections = projectId === null ? systemSections.map((section) => ({ ...section, documentKeys: [] as string[] }))
      : (await ProjectSections.list({ ...access, projectId, role: "maintainer" })).sections.filter(({ archived }) => !archived);
    const { rows } = await client.query<Binding & { sectionKey: string; projectId: string | null }>(`
      SELECT ${bindingColumns}, project_id AS "projectId" FROM section_prompt_bindings
      WHERE project_id IS NULL OR project_id = $1
    `, [projectId]);
    const available = (prompt: SectionPrompts["system"]) => versions.some(({ promptId, versionId }) =>
      promptId === prompt.promptId && versionId === prompt.versionId);
    return {
      profileVersion: this.#analyzer?.profileVersion ?? null,
      versions,
      sections: sections.map((section) => {
        const asBinding = ({ id, system, user, target }: Binding) => ({ id, system, user, target });
        const binding = rows.find((row) => row.sectionKey === section.key && row.projectId === projectId);
        const template = projectId !== null && rows.find((row) => row.sectionKey === section.key && row.projectId === null);
        return {
          ...section, binding: binding ? asBinding(binding) : null,
          template: template && available(template.system) && (!template.user || available(template.user))
            ? { system: template.system, user: template.user } : null,
        };
      }),
    };
  }

  async targets(access: DocumentProjectAccess, sectionKey: DocumentKey, key: DocumentKey) {
    ProjectAccessPolicy.assertMaintainsProject(access.role);
    await this.#assertSection(access, sectionKey, key);
    const revision = await this.#documents.getPublished(access, key);
    return { revisionId: revision.id, headings: parser.topLevelHeadings(revision.markdown) };
  }

  async bind(access: PromptAccess, sectionKey: DocumentKey, input: BindingChange) {
    const { client, projectId, userId, permissions } = access;
    if (!permissions.canManage) throw new ProjectError(403, "Forbidden");
    const { binding, expectedBindingId } = input;
    const target = binding && "target" in binding ? binding.target : null;
    if (projectId !== null) {
      const projectAccess: DocumentProjectAccess = { client, projectId, userId, role: "maintainer" };
      await ProjectSections.lockChanges(projectAccess);
      await this.#assertSection(projectAccess, sectionKey, target?.documentKey);
      if (binding && (!target || parser.sectionBody(
        (await this.#documents.getPublished(projectAccess, target.documentKey)).markdown, target.headingId,
      ) === undefined)) throw new ProjectError(422, "Invalid generation target");
    }

    if (binding) await this.#readPrompts(access, binding);
    if (expectedBindingId === null && binding) {
      const result = await client.query(`
        INSERT INTO section_prompt_bindings (project_id, section_key, system_prompt_id, system_version_id,
          user_prompt_id, user_version_id, document_key, heading_id, bound_by)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (project_id, section_key) DO NOTHING
      `, [projectId, sectionKey, binding.system.promptId, binding.system.versionId, binding.user?.promptId ?? null,
        binding.user?.versionId ?? null, target?.documentKey ?? null, target?.headingId ?? null, userId]);
      if (!result.rowCount) throw changed();
    } else if (binding) {
      const result = await client.query(`
        UPDATE section_prompt_bindings SET system_prompt_id = $4, system_version_id = $5, user_prompt_id = $6,
          user_version_id = $7, document_key = $8, heading_id = $9, bound_by = $10,
          bound_at = statement_timestamp(), binding_id = gen_random_uuid()
        WHERE project_id IS NOT DISTINCT FROM $1::uuid AND section_key = $2 AND binding_id = $3
      `, [projectId, sectionKey, expectedBindingId, binding.system.promptId, binding.system.versionId,
        binding.user?.promptId ?? null, binding.user?.versionId ?? null, target?.documentKey ?? null, target?.headingId ?? null, userId]);
      if (!result.rowCount) throw changed();
    } else {
      const result = await client.query(`
        DELETE FROM section_prompt_bindings WHERE project_id IS NOT DISTINCT FROM $1::uuid AND section_key = $2 AND binding_id = $3
      `, [projectId, sectionKey, expectedBindingId]);
      if (!result.rowCount) throw changed();
    }
  }

  async #assertSection({ client, projectId }: DocumentProjectAccess, sectionKey: DocumentKey, documentKey?: DocumentKey) {
    const result = await client.query(`
      SELECT 1 FROM project_sections s
      WHERE s.project_id = $1 AND s.key = $2 AND s.archived_at IS NULL
        AND ($3::text IS NULL OR EXISTS (
          SELECT 1 FROM document_section_bindings b
          WHERE b.project_id = s.project_id AND b.section_key = s.key AND b.document_key = $3
        ))
    `, [projectId, sectionKey, documentKey ?? null]);
    if (!result.rowCount) throw new ProjectError(404, "Section or document not found");
  }

  async #binding({ client, projectId }: DocumentProjectAccess, sectionKey: DocumentKey) {
    const { rows: [binding] } = await client.query<Binding>(`
      SELECT ${bindingColumns} FROM section_prompt_bindings WHERE project_id = $1 AND section_key = $2
    `, [projectId, sectionKey]);
    return binding;
  }

  async #readPrompts(access: PromptAccess, { system, user }: SectionPrompts) {
    const resolvedSystem = await this.#prompts.sectionVersion(access, system.promptId, system.versionId, "system");
    const resolvedUser = user && await this.#prompts.sectionVersion(access, user.promptId, user.versionId, "user");
    return { system: resolvedSystem.text, user: resolvedUser?.text ?? null };
  }

  async #begin(access: DocumentProjectAccess, request: SectionGenerationRequest) {
    const { client, projectId, userId, role } = access;
    ProjectAccessPolicy.assertCanRunSectionGeneration(role);
    await ProjectSections.lockChanges(access);
    const { rows: [existing] } = await client.query<Run & { matches: boolean; requestedBy: string }>(`
      SELECT ${runColumns}, request = $3::jsonb AS matches, requested_by AS "requestedBy"
      FROM section_generation_runs WHERE project_id = $1 AND id = $2
    `, [projectId, request.runId, JSON.stringify(request)]);
    if (existing) {
      const { matches, requestedBy, ...run } = existing;
      if (requestedBy !== userId || !matches) throw new ProjectError(409, "Generation run ID already used");
      return { run };
    }

    if (!this.#analyzer) throw new ProjectError(503, "Section analysis unavailable");
    if (this.#analyzer.profileVersion !== request.profileVersion) throw new ProjectError(422, "Analysis profile unavailable");
    await this.#assertSection(access, request.sectionKey, request.documentKey);
    const binding = await this.#binding(access, request.sectionKey);
    if (!binding || binding.id !== request.bindingId.toLowerCase() || !sameTarget(binding.target, request) ||
        !samePrompts(binding, request)) throw changed();

    const base = await this.#documents.getPublished(access, request.documentKey);
    if (base.id !== request.expectedRevisionId.toLowerCase()) throw new ProjectError(409, "Document revision changed");
    const targetMarkdown = parser.sectionBody(base.markdown, request.headingId);
    if (targetMarkdown === undefined) throw changed();
    const prompts = await this.#readPrompts(projectPromptAccess(access), binding);
    const sources: SectionAnalysisInput["sources"] = [];
    for (const { key, revisionId } of request.sources) {
      // The target contributes only its configured body, even if sent as a source.
      if (key === request.documentKey) throw new ProjectError(422, "Target document cannot be a generation source");
      const source = await this.#documents.getPublished(access, key, revisionId);
      sources.push({ key, revisionId: source.id, markdown: source.markdown,
        markdownSha256: createHash("sha256").update(source.markdown).digest("hex") });
    }

    const modelPrompt = this.#analyzer.hermes ? await selectModelPrompt(client, "section-generation") : undefined;
    const provenance: GenerationProvenance = {
      runId: request.runId, sectionKey: request.sectionKey, headingId: request.headingId,
      baseRevisionId: base.id, system: binding.system, user: binding.user, profileVersion: request.profileVersion,
      sources: sources.map(({ key, revisionId, markdownSha256 }) => ({ key, revisionId, markdownSha256 })),
      ...(modelPrompt && { modelPromptVersionId: modelPrompt.versionId }),
    };
    const callId = this.#analyzer.hermes ? randomUUID() : null;
    const { rows: [run] } = await client.query<Run>(`
      INSERT INTO section_generation_runs (project_id, id, section_key, document_key, base_revision_id,
        requested_by, request, provenance, hermes_call_id, deadline_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, statement_timestamp() + $10::integer * interval '1 second')
      RETURNING ${runColumns}
    `, [projectId, request.runId, request.sectionKey, request.documentKey, base.id, userId,
      JSON.stringify(request), JSON.stringify(provenance), callId, callId ? 510 : 120]);
    const analysis: SectionAnalysisInput = { provenance, targetMarkdown, ...prompts, sources, ...(modelPrompt && { modelPrompt }) };
    return { run, analysis, base, analyzer: this.#analyzer };
  }

  async run(withProject: WithProject, input: SectionGenerationRequest, onError: (error: unknown) => void) {
    const started = await withProject((access) => this.#begin(access, input));
    if (!started.analysis) return { run: started.run, existing: true };
    const { run, analysis, base, analyzer } = started;
    const job = this.#complete(withProject, input, run, analysis, base, analyzer);
    if (!analyzer.hermes) return { run: await job, existing: false };
    const background = job.catch(onError);
    this.#background.add(background);
    void background.then(() => this.#background.delete(background));
    return { run, existing: false };
  }

  async #complete(withProject: WithProject, input: SectionGenerationRequest, run: Run,
    analysis: SectionAnalysisInput, base: Awaited<ReturnType<DocumentService["getPublished"]>>, analyzer: SectionAnalyzer) {
    let completionId: string | undefined;
    try {
      const output = SectionAnalysisOutput.safeParse(await analyzer.analyze(analysis, run.hermesCallId ?? run.runId,
        (id) => completionId = id));
      const patch = output.success && parser.replaceSectionBody(base.markdown, input.headingId, output.data.markdown);
      if (!patch) return this.#finishError(input, "failed", "invalid_analysis_output", completionId);
      const result = await withProject(async (access) => {
        ProjectAccessPolicy.assertCanRunSectionGeneration(access.role);
        await ProjectSections.lockChanges(access);
        await this.#assertSection(access, input.sectionKey, input.documentKey);
        const binding = await this.#binding(access, input.sectionKey);
        if (!binding || !sameTarget(binding.target, input)) throw changed();
        await this.#readPrompts(projectPromptAccess(access), run.provenance);
        const result = await this.#documents.write(access, input.documentKey, {
          expectedRevisionId: base.id, kind: base.kind, origin: base.origin, authorUserId: access.userId,
          state: { role: "proposal", verification: "unverified" },
          markdown: patch.markdown, sources: base.sources, codeSymbols: base.codeSymbols,
          generationProvenance: [
            ...(base.generationProvenance ?? []).filter(({ headingId }) => !patch.replacedHeadings.has(headingId)),
            run.provenance,
          ],
        }, "proposed");
        if (result.status === "conflict") throw new ProjectError(409, "Document revision changed");
        const { rows: [finished] } = await access.client.query<Run>(`
          UPDATE section_generation_runs SET status = 'proposed', proposal_revision_id = $3, hermes_completion_id = $4
          WHERE project_id = $1 AND id = $2 AND status = 'running' AND NOT (${expired})
          RETURNING ${runColumns}
        `, [access.projectId, input.runId, result.revision.id, completionId ?? null]);
        if (!finished) throw new ProjectError(503, "Analysis deadline elapsed");
        return finished;
      });
      return result;
    } catch (error) {
      const conflict = error instanceof ProjectError && error.statusCode === 409;
      const reason = conflict ? "target_changed" : error instanceof ProjectError && error.statusCode === 503 ? "analysis_timeout" :
        error instanceof ProjectError ? "access_or_scope_changed" : error instanceof HermesError ? error.reason : "analysis_failed";
      const failed = await this.#finishError(input, conflict ? "conflict" : "failed", reason,
        error instanceof HermesError ? error.completionId ?? completionId : completionId);
      if (error instanceof ProjectError && (error.statusCode === 401 || error.statusCode === 403 || error.statusCode === 404)) throw error;
      return failed;
    }
  }

  async #finishError({ projectId, runId }: SectionGenerationRequest, status: "failed" | "conflict", error: string, completionId?: string) {
    const { rows: [run] } = await this.#pool.query<Run>(`
      UPDATE section_generation_runs SET status = CASE WHEN ${expired} THEN 'failed' ELSE $3 END,
        error = CASE WHEN ${expired} THEN 'analysis_timeout' ELSE $4 END, hermes_completion_id = $5
      WHERE project_id = $1 AND id = $2
      RETURNING ${runColumns}
    `, [projectId, runId, status, error, completionId ?? null]);
    return run;
  }

  async status({ client, projectId, role }: DocumentProjectAccess, runId: string) {
    ProjectAccessPolicy.assertCanRunSectionGeneration(role);
    const { rows: [run] } = await client.query<Run>(`
      SELECT ${runColumns} FROM section_generation_runs WHERE project_id = $1 AND id = $2
    `, [projectId, runId]);
    if (!run) throw new ProjectError(404, "Generation run not found");
    return run;
  }

  async publish(access: DocumentProjectAccess, runId: string, expectedRevisionId: RevisionId) {
    ProjectAccessPolicy.assertMaintainsProject(access.role);
    const run = await this.status(access, runId);
    if (!run.proposalRevisionId) throw documentNotFound();
    await ProjectSections.lockChanges(access);
    await this.#assertSection(access, run.provenance.sectionKey, run.documentKey);
    const binding = await this.#binding(access, run.provenance.sectionKey);
    if (!binding || !sameTarget(binding.target, { documentKey: run.documentKey, headingId: run.provenance.headingId })) throw changed();
    try {
      return await this.#documents.publishGenerated(access, {
        projectId: access.projectId, key: run.documentKey, expectedRevisionId, proposalRevisionId: run.proposalRevisionId,
      });
    } catch (error) {
      if (error instanceof McpWriteError && error.code === "REVISION_CONFLICT") {
        return { status: "conflict" as const, currentRevisionId: error.currentRevisionId ?? null };
      }
      throw error;
    }
  }
}
