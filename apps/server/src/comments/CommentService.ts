import type {
  DocumentCommentCreate, DocumentCommentList, DocumentCommentReopen, DocumentCommentResolve, DocumentKey, DocumentRevision,
} from "@project-memory/contracts/knowledge";
import { ProjectAccessPolicy, ProjectError } from "../access/ProjectAccessPolicy.ts";
import { documentNotFound } from "../documents/DocumentService.ts";
import type { DocumentProjectAccess, DocumentReadAccess, DocumentService } from "../documents/DocumentService.ts";
import { quoteBelongsToSection } from "./CommentQuote.ts";
import type { CommentRepository } from "./CommentRepository.ts";

export function commentNotFound(): ProjectError {
  return new ProjectError(404, "Comment not found");
}

export class CommentService {
  readonly #documents: DocumentService;
  readonly #repository: CommentRepository;

  constructor(documents: DocumentService, repository: CommentRepository) {
    this.#documents = documents;
    this.#repository = repository;
  }

  async list(access: DocumentProjectAccess, key: DocumentKey, revisionId?: DocumentRevision["id"]): Promise<DocumentCommentList> {
    return {
      comments: await this.listPublished(access, key, revisionId),
      permissions: {
        canCreate: ProjectAccessPolicy.canCreateComment(access.role),
        canResolve: ProjectAccessPolicy.canMaintainProject(access.role),
      },
    };
  }

  async listPublished(access: DocumentReadAccess, key: DocumentKey, revisionId?: DocumentRevision["id"]) {
    if (!await this.#repository.hasPublishedRevision(access, key, revisionId)) throw documentNotFound();
    return this.#repository.listByDocument(access, key, revisionId);
  }

  async get(access: DocumentProjectAccess, key: DocumentKey, id: string) {
    const comment = await this.#repository.get(access, key, id);
    if (!comment) throw commentNotFound();
    return comment;
  }

  async add(access: DocumentProjectAccess, key: DocumentKey, input: DocumentCommentCreate) {
    ProjectAccessPolicy.assertCanCreateComment(access.role);
    const revision = await this.#documents.getPublished(access, key, input.revisionId);
    if (input.section && !quoteBelongsToSection(revision, input.section)) {
      throw new ProjectError(422, "Quote must belong to the specified section");
    }
    return this.#repository.add(access, revision, input);
  }

  async transition(access: DocumentProjectAccess, key: DocumentKey, id: string, input: DocumentCommentResolve | DocumentCommentReopen) {
    ProjectAccessPolicy.assertMaintainsProject(access.role);
    if (!await this.#repository.lock(access, key, id)) throw commentNotFound();
    const comment = await this.get(access, key, id);
    const resolving = "resolvedInRevisionId" in input;
    if (comment.version !== input.expectedVersion || comment.status !== (resolving ? "open" : "resolved")) {
      throw new ProjectError(409, "Comment state changed or transition is invalid");
    }

    if (resolving) {
      const { resolvedInRevisionId } = input;
      const kind = await this.#repository.laterPublishedKind(access, key, comment.anchor.revisionId, resolvedInRevisionId);
      if (!kind) throw new ProjectError(422, "Correction must be a later published revision of this document");
      await this.#repository.transition(access, comment, { id: resolvedInRevisionId, kind });
    } else {
      await this.#repository.transition(access, comment);
    }
    return this.get(access, key, id);
  }
}
