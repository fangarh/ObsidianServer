import type { ProjectRole } from "@project-memory/contracts/access";

export type ProjectActor = { userId: string; platformAdmin: boolean };
export type ProjectScope = Pick<ProjectActor, "userId">;

export class ProjectError extends Error {
  readonly statusCode: 400 | 401 | 403 | 404 | 409 | 422 | 503;

  constructor(statusCode: ProjectError["statusCode"], message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

export function projectNotFound(): ProjectError {
  return new ProjectError(404, "Project not found");
}

export const ProjectAccessPolicy = {
  scopeFor({ userId }: ProjectActor): ProjectScope {
    return { userId };
  },

  assertPlatformAdmin(actor: ProjectActor): void {
    if (!actor.platformAdmin) throw new ProjectError(403, "Forbidden");
  },

  assertManagesMembers(role: ProjectRole | undefined): void {
    ProjectAccessPolicy.assertMaintainsProject(role);
  },

  assertProjectMember(role: ProjectRole | undefined): ProjectRole {
    if (role === undefined) throw projectNotFound();
    return role;
  },

  canMaintainProject(role: ProjectRole): boolean {
    return role === "maintainer";
  },

  assertMaintainsProject(role: ProjectRole | undefined): void {
    if (!ProjectAccessPolicy.canMaintainProject(ProjectAccessPolicy.assertProjectMember(role))) {
      throw new ProjectError(403, "Forbidden");
    }
  },

  assertCanRunSectionGeneration(role: ProjectRole): void {
    ProjectAccessPolicy.assertMaintainsProject(role);
  },

  canCreateComment(role: ProjectRole): boolean {
    return role === "commenter" || ProjectAccessPolicy.canMaintainProject(role);
  },

  assertCanCreateComment(role: ProjectRole): void {
    if (!ProjectAccessPolicy.canCreateComment(role)) throw new ProjectError(403, "Forbidden");
  },
};
