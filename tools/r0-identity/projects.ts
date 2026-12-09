import { randomUUID } from "node:crypto";
import { Principal } from "@project-memory/contracts/access";
import type { Principal as PrincipalType, ProjectRole } from "@project-memory/contracts/access";
import { ProjectId } from "@project-memory/contracts/ids";
import { SpikeRepositoryBinding } from "./repository.ts";
import type { RepositoryMetadata } from "./repository.ts";

export type Identity = { issuer: string; subject: string };
export type IdentityKey = string;
type Project = { binding: SpikeRepositoryBinding; memberships: Map<IdentityKey, ProjectRole> };

export function identityKey({ issuer, subject }: Identity): IdentityKey {
  return JSON.stringify([issuer, subject]);
}

export function createProjects() {
  const users = new Set<IdentityKey>();
  const projects = new Map<ProjectId, Project>();
  const byRepository = new Map<string, Project>();
  let platformAdmin: IdentityKey | undefined;

  return {
    bootstrap(identity: Identity) {
      const key = identityKey(identity);
      if (platformAdmin === key) return "unchanged";
      if (platformAdmin !== undefined) return "already-assigned";
      platformAdmin = key;
      return "assigned";
    },
    recordLogin(identity: Identity) {
      const key = identityKey(identity);
      users.add(key);
      return key;
    },
    isKnownUser: (key: IdentityKey) => users.has(key),
    isAdmin: (key: IdentityKey) => platformAdmin === key,
    principal(key: IdentityKey): Extract<PrincipalType, { kind: "user" }> {
      const memberships = [...projects.values()].flatMap(({ binding, memberships }) => {
        const role = memberships.get(key);
        return role ? [{ projectId: binding.projectId, role }] : [];
      });
      const principal = { kind: "user" as const, id: key, memberships };
      Principal.parse(principal);
      return principal;
    },
    get: (id: ProjectId) => projects.get(id),
    register(metadata: RepositoryMetadata, maintainer: IdentityKey) {
      const repositoryKey = JSON.stringify([metadata.provider, metadata.repositoryId]);
      const existing = byRepository.get(repositoryKey);
      if (existing) {
        existing.binding = SpikeRepositoryBinding.parse({
          ...metadata,
          projectId: existing.binding.projectId,
          version: existing.binding.version + Number(existing.binding.defaultBranch !== metadata.defaultBranch),
        });
        return { created: false, binding: existing.binding };
      }
      if (!users.has(maintainer)) return undefined;

      const projectId = ProjectId.parse(randomUUID());
      const binding = SpikeRepositoryBinding.parse({ ...metadata, projectId, version: 1 });
      const project: Project = { binding, memberships: new Map([[maintainer, "maintainer"]]) };
      projects.set(projectId, project);
      byRepository.set(repositoryKey, project);
      return { created: true, binding };
    },
  };
}
