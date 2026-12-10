import Fastify from "fastify";
import { DatabaseError } from "pg";
import { connectHermes } from "../../../worker/src/analysis/HermesClient.ts";
import { ServerSkillRunner } from "../../../worker/src/skills/ServerSkillRunner.ts";
import { createIdentity } from "../access/Identity.ts";
import { createMcpReadAccess } from "../access/McpReadAccess.ts";
import { ProjectError } from "../access/ProjectAccessPolicy.ts";
import { registerServiceGrantRoutes } from "../access/ServiceGrantRoutes.ts";
import { ServiceGrantService } from "../access/ServiceGrantService.ts";
import { ArchitectureDocumentService } from "../architecture/ArchitectureDocumentService.ts";
import { loadCodeLinkEvidence } from "../code/CodeLinkEvidence.ts";
import { CodeLinkResolver } from "../code/CodeLinkResolver.ts";
import { registerCiRoutes } from "../ci/CiRoutes.ts";
import { CiRunService } from "../ci/CiRunService.ts";
import { GeneratedDocumentPublisher } from "../ci/GeneratedDocumentPublisher.ts";
import { PrReviewService } from "../ci/PrReviewService.ts";
import { readRepositorySources, RepositorySnapshot } from "../ci/RepositorySnapshot.ts";
import { CommentRepository } from "../comments/CommentRepository.ts";
import { registerCommentRoutes } from "../comments/CommentRoutes.ts";
import { CommentService } from "../comments/CommentService.ts";
import { migrate } from "../db/Migrations.ts";
import { createPool } from "../db/Pool.ts";
import { DocumentRepository } from "../documents/DocumentRepository.ts";
import { registerDocumentRoutes } from "../documents/DocumentRoutes.ts";
import { DocumentService } from "../documents/DocumentService.ts";
import { HermesSectionAnalyzer } from "../generation/HermesSectionAnalyzer.ts";
import { SectionGeneration, sectionAnalysisFixture } from "../generation/SectionGeneration.ts";
import type { SectionAnalyzer } from "../generation/SectionGeneration.ts";
import { registerSectionGenerationRoutes } from "../generation/SectionGenerationRoutes.ts";
import { registerMemoryMcp } from "../mcp/MemoryMcpServer.ts";
import { ProjectRepository } from "../projects/ProjectRepository.ts";
import { registerProjectRoutes } from "../projects/ProjectRoutes.ts";
import { ProjectService } from "../projects/ProjectService.ts";
import { repositoryMetadataSource } from "../projects/RepositoryMetadata.ts";
import { RepositoryUrls } from "../projects/RepositoryUrls.ts";
import { seedModelPrompts } from "../prompts/ModelPrompts.ts";
import { registerPromptRoutes } from "../prompts/PromptRoutes.ts";
import { PromptService } from "../prompts/PromptService.ts";
import { SkillInstallationService } from "../skills/SkillInstallationService.ts";
import { SkillRegistry } from "../skills/SkillRegistry.ts";
import { SkillRepository } from "../skills/SkillRepository.ts";
import { registerSkillRoutes } from "../skills/SkillRoutes.ts";
import type { AppConfig } from "./Config.ts";

function diagnosticFields(error: unknown) {
  if (error instanceof DatabaseError) {
    return { type: "PostgreSQL", code: error.code, severity: error.severity, routine: error.routine };
  }
  if (error instanceof Error) {
    return { type: error.name, code: (error as NodeJS.ErrnoException).code, message: error.message };
  }
  return { type: typeof error };
}

export const App = {
  async build(config: AppConfig, logger = false, analyzer?: SectionAnalyzer) {
    const app = Fastify({ logger, routerOptions: { maxParamLength: 200 } });
    app.setErrorHandler((error, request, reply) => {
      if (error instanceof ProjectError) {
        return reply.code(error.statusCode).send({ error: error.message });
      }
      if (error instanceof Error && "statusCode" in error && typeof error.statusCode === "number" &&
          Number.isInteger(error.statusCode) && error.statusCode >= 400 && error.statusCode < 500) {
        return reply.code(error.statusCode).send({ error: "Invalid request" });
      }
      app.log.error({
        reqId: request.id, route: request.routeOptions.url, failure: diagnosticFields(error),
      }, "HTTP request failed");
      return reply.header("Cache-Control", "no-store").code(500).send({ error: "Internal server error" });
    });

    const appOrigin = new URL(config.identity.appOrigin).origin;
    const repositoryUrls = new RepositoryUrls(appOrigin, config.gitea, (message) => app.log.warn(message));
    const metadata = repositoryMetadataSource(repositoryUrls, config);
    const pool = createPool(config.databaseUrl);
    let generation: SectionGeneration | undefined;
    app.addHook("onClose", async () => {
      await generation?.drain();
      await pool.end();
    });

    try {
      const identity = createIdentity(pool, config.identity);
      await migrate(pool);
      await seedModelPrompts(pool);
      await identity.register(app);

      const projectRepository = new ProjectRepository(pool);
      const projects = new ProjectService(projectRepository, metadata);
      const documentRepository = new DocumentRepository(pool);
      const documents = new DocumentService(documentRepository);
      const comments = new CommentService(documents, new CommentRepository());
      await documents.backfillSearch();
      const evidence = await loadCodeLinkEvidence(config.sourceEvidenceFile, app.log);
      registerProjectRoutes(app, projects, identity.resolve, appOrigin);
      const prompts = new PromptService(pool);
      registerPromptRoutes(app, prompts, identity.resolve, appOrigin);
      const configured = config.hermes ? new HermesSectionAnalyzer(await connectHermes(config.hermes))
        : config.sectionGenerationFixture ? sectionAnalysisFixture : undefined;
      generation = new SectionGeneration(pool, documents, prompts, analyzer ?? configured);
      registerSectionGenerationRoutes(app, generation, documents, prompts, identity.resolve, appOrigin);
      registerDocumentRoutes(app, documents, identity.resolve, appOrigin, new ArchitectureDocumentService(documents),
        new CodeLinkResolver(documents, projectRepository, repositoryUrls, evidence));
      registerCommentRoutes(app, documents, comments, identity.resolve, appOrigin);
      const grants = new ServiceGrantService(pool);
      registerServiceGrantRoutes(app, grants, identity.resolve, appOrigin);
      const skills = new SkillRegistry(new SkillRepository(), new ServerSkillRunner());
      await skills.seed(pool);
      registerSkillRoutes(app, new SkillInstallationService(pool, skills, documentRepository), appOrigin, identity.resolve);
      if (config.repositoryAnalysisSourcesFile) {
        const snapshots = new RepositorySnapshot(await readRepositorySources(config.repositoryAnalysisSourcesFile));
        const publisher = new GeneratedDocumentPublisher(documentRepository, documents, snapshots);
        registerCiRoutes(app, pool, new CiRunService(pool, documentRepository, snapshots, publisher, config.repositoryResearchBudgetBytes),
          new PrReviewService(pool, documentRepository, snapshots, appOrigin), appOrigin, identity.resolve);
      }

      const trustedProxyAddress = config.mcpTrustedProxyAddress;
      if (trustedProxyAddress) {
        const access = createMcpReadAccess({ documents, comments, projects, grants, resolveSession: identity.resolve, origin: appOrigin });
        app.register(async (routes) => {
          registerMemoryMcp(routes, access, { appOrigin, trustedProxyAddress });
        });
      }

      app.get("/health/ready", async (request, reply) => {
        reply.header("Cache-Control", "no-store");
        try {
          const { rows: [result] } = await pool.query<{ ready: boolean }>(`
            SELECT to_regclass('app_users') IS NOT NULL AND to_regclass('app_sessions') IS NOT NULL
                   AND to_regclass('projects') IS NOT NULL AND to_regclass('project_memberships') IS NOT NULL
                   AND to_regclass('project_membership_events') IS NOT NULL
                   AND to_regclass('project_sections') IS NOT NULL AND to_regclass('document_section_bindings') IS NOT NULL
                   AND to_regclass('prompts') IS NOT NULL AND to_regclass('prompt_versions') IS NOT NULL
                   AND to_regclass('prompt_preparers') IS NOT NULL AND to_regclass('prompt_project_assignments') IS NOT NULL
                   AND to_regclass('prompt_activation_events') IS NOT NULL
                   AND to_regclass('section_prompt_bindings') IS NOT NULL AND to_regclass('section_generation_runs') IS NOT NULL
                   AND to_regclass('documents') IS NOT NULL AND to_regclass('document_revisions') IS NOT NULL
                   AND to_regclass('document_search') IS NOT NULL AND to_regclass('document_links') IS NOT NULL
                   AND to_regclass('document_comments') IS NOT NULL AND to_regclass('document_comment_events') IS NOT NULL
                   AND to_regclass('ci_runs') IS NOT NULL AND to_regclass('ci_document_checks') IS NOT NULL
                   AND to_regclass('ci_documentation_plans') IS NOT NULL AND to_regclass('ci_documentation_attempts') IS NOT NULL
                   AND to_regclass('ci_pr_runs') IS NOT NULL AND to_regclass('skill_versions') IS NOT NULL
                   AND to_regclass('skill_installations') IS NOT NULL AND to_regclass('skill_ci_grants') IS NOT NULL AS ready
          `);
          if (result.ready) return { status: "ready" };
        } catch (error) {
          request.log.warn({ failure: diagnosticFields(error) }, "PostgreSQL readiness check failed");
        }
        return reply.code(503).send({ status: "unavailable" });
      });

      await app.ready();
      return app;
    } catch (error) {
      await app.close();
      throw error;
    }
  },
};
