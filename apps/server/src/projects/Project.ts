import type { ProjectRole } from "@project-memory/contracts/access";
import type { ProjectId, RepositoryBinding } from "@project-memory/contracts/ids";

export type ProjectSummary = {
  id: ProjectId;
  name: string;
  description: string;
  status: "active";
};

export type Project = ProjectSummary & { repository: RepositoryBinding };
export type MemberRole = Exclude<ProjectRole, "maintainer">;
export type ProjectMember = { userId: string; role: ProjectRole };
export type ProjectMembershipEvent = {
  id: string;
  userId: string;
  actorUserId: string;
  previousRole: ProjectRole | null;
  role: ProjectRole | null;
  recordedAt: Date;
};
export type MaintainerAssignment = { projectId: ProjectId; projectName: string; maintainerUserId: string | null };
