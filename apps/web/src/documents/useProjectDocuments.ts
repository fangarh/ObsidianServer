import { useApiResource } from "../api";
import { architectureEndpoint } from "../architecture/api";
import { codeLinksEndpoint } from "../codeLinks/api";
import { sectionsEndpoint } from "../projects/sectionsApi";
import { documentEndpoint, documentHistoryEndpoint, documentListEndpoint, documentNavigationEndpoint } from "./api";

export function useProjectDocuments(
  projectId: string | null,
  selection: { key: string | null; revisionId: string | null } | null,
  revalidation: number,
) {
  const list = useApiResource(projectId ? documentListEndpoint(projectId) : null, revalidation);
  const sections = useApiResource(projectId ? sectionsEndpoint(projectId) : null, revalidation);
  const items = list.state === "ready" ? list.data : [];
  const activeSections = sections.state === "ready" ? sections.data.sections.filter(({ archived }) => !archived) : [];
  const visibleKeys = new Set(activeSections.flatMap(({ documentKeys }) => documentKeys));
  const overview = items.find(({ key, kind }) => kind === "overview" && visibleKeys.has(key));
  const requestedKey = selection?.key;
  const selected = selection ? (requestedKey ? items.find(({ key }) => key === requestedKey) : overview) : undefined;
  const revisionId = selection?.revisionId ?? null;
  const documentKey = selected?.key ?? (list.state === "ready" && revisionId ? requestedKey : null);
  const revision = useApiResource(projectId && documentKey ? documentEndpoint(projectId, documentKey, revisionId) : null,
    revalidation);
  const history = useApiResource(projectId && documentKey ? documentHistoryEndpoint(projectId, documentKey) : null,
    revalidation);
  const content = revision.state === "ready" && revision.data.key === documentKey &&
    (!revisionId || revision.data.id.toLowerCase() === revisionId) ? revision.data : null;
  const historyStatus = content && history.state === "ready"
    ? history.data.find(({ id }) => id === content.id)?.status
    : undefined;
  const publication = historyStatus ?? (content && (!revisionId || selected?.currentRevisionId === content.id) ? "published" : undefined);
  const navigation = useApiResource(projectId && content ? documentNavigationEndpoint(projectId, content.key, content.id) : null,
    revalidation);
  const mayHaveDiagram = content && /^[\t >]*[`~]{3,}[\t ]*(?:mermaid|architecture-map)(?:\s|$)/im.test(content.markdown);
  const architectureRequest = projectId && content && publication === "published" && mayHaveDiagram
    ? architectureEndpoint(projectId, content.key, content.id) : null;
  const architectureResult = useApiResource(architectureRequest, revalidation);
  const architecture = !architectureRequest ? null : architectureResult.state === "ready" && (
    architectureResult.data.projectId !== projectId || architectureResult.data.key !== content?.key ||
    architectureResult.data.revisionId !== content?.id
  ) ? { state: "error", status: 0 } as const : architectureResult;
  const codeLinksRequest = projectId && content && publication === "published" && content.codeSymbols.length > 0
    ? codeLinksEndpoint(projectId, content.key, content.id) : null;
  const codeLinksResult = useApiResource(codeLinksRequest, revalidation);
  const codeLinks = !codeLinksRequest ? null : codeLinksResult.state === "ready" && (
    codeLinksResult.data.projectId !== projectId || codeLinksResult.data.key !== content?.key ||
    codeLinksResult.data.revisionId !== content?.id
  ) ? { state: "error", status: 0 } as const : codeLinksResult;
  const requested = selection === null || Boolean(selection.key || selection.revisionId);
  const unauthorized = [list, sections, revision, history, navigation, architecture, codeLinks]
    .some((resource) => resource?.state === "error" && resource.status === 401);

  return { list, sections, activeSections, overview, selected, documentKey, content, publication, revisionId, revision, history,
    navigation, architecture, codeLinks, requested, unauthorized };
}

export type ProjectDocuments = ReturnType<typeof useProjectDocuments>;
