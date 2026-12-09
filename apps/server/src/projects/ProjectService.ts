import type { ProjectId } from "@project-memory/contracts/ids";
import type { PoolClient } from "pg";
import { ProjectAccessPolicy, ProjectError, projectNotFound } from "../access/ProjectAccessPolicy.ts";
import type { ProjectActor } from "../access/ProjectAccessPolicy.ts";
import type { MemberRole } from "./Project.ts";
import { lockProjectForRead } from "./ProjectRepository.ts";
import type { ProjectRepository } from "./ProjectRepository.ts";
import type { RepositoryMetadataSource, RepositorySelector } from "./RepositoryMetadata.ts";

function unconfirmedBinding(): ProjectError {
  return new ProjectError(422, "Unconfirmed repository binding");
}

export class ProjectService {
  readonly #repository: ProjectRepository;
  readonly #metadata: RepositoryMetadataSource;

  constructor(repository: ProjectRepository, metadata: RepositoryMetadataSource) {
    this.#repository = repository;
    this.#metadata = metadata;
  }

  list(actor: ProjectActor, search: string) {
    return this.#repository.listVisible(ProjectAccessPolicy.scopeFor(actor), search);
  }

  listWithSession(resolve: (client: PoolClient) => Promise<ProjectActor>, search: string) {
    return this.#repository.transaction(async (client) => {
      const actor = await resolve(client);
      return this.#repository.listVisible(ProjectAccessPolicy.scopeFor(actor), search, client);
    });
  }

  listGranted(client: PoolClient, projectId: ProjectId, search: string) {
    return this.#repository.listGranted(client, projectId, search);
  }

  hasMaintainedProject(resolve: (client: PoolClient) => Promise<ProjectActor>) {
    return this.#repository.transaction(async (client) => {
      const actor = await resolve(client);
      return this.#repository.hasMaintainedProject(client, ProjectAccessPolicy.scopeFor(actor));
    });
  }

  async get(actor: ProjectActor, id: ProjectId) {
    const project = await this.#repository.findVisibleById(ProjectAccessPolicy.scopeFor(actor), id);
    if (!project) throw projectNotFound();
    return project;
  }

  memberPermissions(actor: ProjectActor, id: ProjectId) {
    return this.#repository.transaction(async (client) => {
      if (!(await lockProjectForRead(client, id))) throw projectNotFound();
      const role = ProjectAccessPolicy.assertProjectMember(await this.#repository.role(client, id, actor.userId));
      return { canManageMembers: ProjectAccessPolicy.canMaintainProject(role) };
    });
  }

  memberSettings(actor: ProjectActor, id: ProjectId) {
    return this.#repository.transaction(async (client) => {
      if (!(await lockProjectForRead(client, id))) throw projectNotFound();
      ProjectAccessPolicy.assertManagesMembers(await this.#repository.role(client, id, actor.userId));
      const members = await this.#repository.members(client, id);
      return { members, history: await this.#repository.history(client, id) };
    });
  }

  listMaintainerAssignments(actor: ProjectActor) {
    ProjectAccessPolicy.assertPlatformAdmin(actor);
    return this.#repository.listMaintainerAssignments();
  }

  maintainerHistory(actor: ProjectActor, id: ProjectId) {
    ProjectAccessPolicy.assertPlatformAdmin(actor);
    return this.#repository.transaction(async (client) => {
      if (!(await lockProjectForRead(client, id))) throw projectNotFound();
      return this.#repository.history(client, id, true);
    });
  }

  async register(actor: ProjectActor, selector: RepositorySelector, maintainerUserId: string) {
    ProjectAccessPolicy.assertPlatformAdmin(actor);
    const binding = await this.#metadata.resolve(selector);
    if (!binding || binding.provider !== selector.provider) throw unconfirmedBinding();

    return this.#repository.transaction(async (client) => {
      await this.#repository.lockBinding(client, binding);
      // The locator can be renamed or reassigned while waiting for the immutable binding.
      const metadata = await this.#metadata.resolve(selector);
      if (!metadata || metadata.provider !== binding.provider || metadata.repositoryId !== binding.repositoryId) {
        throw unconfirmedBinding();
      }

      const result = await this.#repository.saveBinding(client, metadata);
      if (result.created) {
        if (!(await this.#repository.hasUser(client, maintainerUserId))) {
          throw new ProjectError(422, "Unknown maintainer");
        }
        await this.#repository.changeRole(client, result.project.id, maintainerUserId, actor.userId, null, "maintainer");
      }
      return result;
    });
  }

  setMemberRole(actor: ProjectActor, id: ProjectId, userId: string, role: MemberRole | null) {
    return this.#repository.transaction(async (client) => {
      if (!(await this.#repository.lockProject(client, id))) throw projectNotFound();
      ProjectAccessPolicy.assertManagesMembers(await this.#repository.role(client, id, actor.userId));

      const previousRole = await this.#repository.role(client, id, userId) ?? null;
      if (previousRole === "maintainer") {
        throw new ProjectError(409, "Use maintainer replacement");
      }
      if (role !== null && previousRole === null && !(await this.#repository.hasUser(client, userId))) {
        throw new ProjectError(422, "Unknown member");
      }
      await this.#repository.changeRole(client, id, userId, actor.userId, previousRole, role);
    });
  }

  replaceMaintainer(actor: ProjectActor, id: ProjectId, expectedUserId: string, newUserId: string) {
    return this.#repository.transaction(async (client) => {
      if (!(await this.#repository.lockProject(client, id))) throw projectNotFound();
      if (!actor.platformAdmin) {
        if (!(await this.#repository.role(client, id, actor.userId))) throw projectNotFound();
        ProjectAccessPolicy.assertPlatformAdmin(actor);
      }
      if (await this.#repository.role(client, id, expectedUserId) !== "maintainer") {
        throw new ProjectError(409, "Maintainer changed");
      }
      if (expectedUserId === newUserId) return;
      if (!(await this.#repository.hasUser(client, newUserId))) {
        throw new ProjectError(422, "Unknown maintainer");
      }

      const previousRole = await this.#repository.role(client, id, newUserId) ?? null;
      await this.#repository.changeRole(client, id, expectedUserId, actor.userId, "maintainer", null);
      await this.#repository.changeRole(client, id, newUserId, actor.userId, previousRole, "maintainer");
    });
  }
}
