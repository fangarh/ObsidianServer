import { normalizeUri } from "micromark-util-sanitize-uri";
import { createContext, memo, useContext, useMemo } from "react";
import type { ComponentProps, MouseEventHandler } from "react";
import Markdown from "react-markdown";
import type { Components, ExtraProps, UrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import type { Resource } from "../api";
import type { ArchitectureDocument } from "../architecture/api";
import { ArchitectureDiagram } from "../architecture/ArchitectureDiagram";
import { maxDiagramsPerRevision } from "../architecture/diagramSource";
import type { CodeLinks } from "../codeLinks/api";
import { CodeSymbolLink, DocumentCodeLinks } from "../codeLinks/CodeSymbolLink";
import { markCodeSymbolLinks } from "../codeLinks/markdownSymbols";
import type { DocumentNavigation } from "./api";
import { documentHref } from "./navigation";

type MarkdownTree = { children: { type: string; lang?: string | null; data?: { hProperties?: Record<string, unknown> } }[] };

function markMermaidFences() {
  return (tree: MarkdownTree) => {
    let number = 0;
    for (const child of tree.children) {
      if (child.type !== "code" || child.lang?.toLowerCase() !== "mermaid") continue;
      child.data ??= {};
      child.data.hProperties = { ...child.data.hProperties, dataDiagramNumber: ++number };
    }
  };
}

const remarkPlugins = [remarkGfm, markMermaidFences, markCodeSymbolLinks];

type MarkdownProps = {
  projectId: string;
  documentKey: string;
  revisionId: string;
  markdown: string;
  navigation: DocumentNavigation | null;
  architecture: Resource<ArchitectureDocument> | null;
  codeLinks: Resource<CodeLinks> | null;
  onNavigate: MouseEventHandler<HTMLAnchorElement>;
};

const ArchitectureContext = createContext<Pick<MarkdownProps, "projectId" | "revisionId" | "architecture" | "onNavigate"> | null>(null);

function CodeBlock({ node, children }: ComponentProps<"pre"> & ExtraProps) {
  const context = useContext(ArchitectureContext);
  const code = node?.children[0];
  if (code?.type === "element" && code.tagName === "code" && Array.isArray(code.properties.className)) {
    const language = String(code.properties.className[0]).toLowerCase();
    if (language === "language-architecture-map") return null;
    if (language === "language-mermaid" && context) {
      const { architecture, revisionId, projectId, onNavigate } = context;
      const source = code.children.map((part) => part.type === "text" ? part.value : "").join("").replace(/\n$/, "");
      const number = code.properties.dataDiagramNumber;
      const start = node?.position?.start;
      const id = `diagram-${number}`;
      const candidate = architecture?.state === "ready" ? architecture.data.diagrams.find((item) => item.id === id) : undefined;
      const diagram = candidate && candidate.line === start?.line && candidate.column === start.column &&
        candidate.source === source ? candidate : undefined;
      const error = typeof number !== "number" ? "Схема поддерживается в отдельном блоке верхнего уровня." :
        number > maxDiagramsPerRevision ? "Достигнут предел числа схем в редакции." : undefined;
      const notice = diagram?.mapStatus === "invalid" ? "Карта компонентов повреждена." :
        architecture?.state === "error" || (candidate && !diagram) ? "Карта компонентов недоступна." :
        architecture?.state === "loading" ? "Загрузка карты компонентов…" : undefined;

      return <ArchitectureDiagram key={`${revisionId}:${id}`} source={source} diagram={diagram} notice={notice}
        error={error} projectId={projectId} onNavigate={onNavigate} />;
    }
  }
  return <pre tabIndex={0}>{children}</pre>;
}

function safeExternalHref(href: string) {
  if (!/^https:\/\/[^/\\]/i.test(href) || href.includes("\\")) return undefined;
  const url = URL.parse(href);
  return url?.protocol === "https:" && !url.username && !url.password ? url.href : undefined;
}

export const DocumentMarkdown = memo(function DocumentMarkdown({
  projectId, documentKey, revisionId, markdown, navigation, architecture, codeLinks, onNavigate,
}: MarkdownProps) {
  const maps = useMemo(() => ({ architecture, projectId, revisionId, onNavigate }), [architecture, projectId, revisionId, onNavigate]);
  const { components, urlTransform } = useMemo(() => {
    const headings = new Map(navigation?.headings.map((item) => [`${item.line}:${item.column}`, item.id]));
    const links = new Map(navigation?.links.map((item) => [normalizeUri(item.href), item]));

    function heading(Tag: "h2" | "h3" | "h4" | "h5" | "h6") {
      return function MarkdownHeading({ node, children }: ComponentProps<"h2"> & ExtraProps) {
        const start = node?.position?.start;
        const id = start ? headings.get(`${start.line}:${start.column}`) : node?.properties.id;
        return <Tag id={typeof id === "string" ? id : undefined} tabIndex={id ? -1 : undefined}>{children}</Tag>;
      };
    }

    const components: Components = {
      h1: heading("h2"),
      h2: heading("h3"),
      h3: heading("h4"),
      h4: heading("h5"),
      h5: heading("h6"),
      h6: heading("h6"),
      a: ({ node, href, id, children, title, "aria-label": label, "aria-describedby": describedBy }) => {
        const symbol = node?.properties.dataCodeSymbol;
        if (typeof symbol === "string") return <CodeSymbolLink symbol={symbol} title={title}>{children}</CodeSymbolLink>;
        if (!href) return <>{children}</>;
        if (href.startsWith("#")) {
          return <a href={href} id={id} aria-label={label} aria-describedby={describedBy}>{children}</a>;
        }
        if (href.startsWith("/")) return <a href={href} title={title} onClick={onNavigate}>{children}</a>;
        return <a href={href} title={title} rel="noopener noreferrer" target="_blank">
          {children}<span className="visually-hidden"> (откроется в новой вкладке)</span>
        </a>;
      },
      img: ({ alt }) => <>{alt}</>,
      pre: CodeBlock,
      table: ({ children }) => <div className="markdown-table" tabIndex={0} role="region" aria-label="Таблица">
        <table>{children}</table>
      </div>,
    };

    const urlTransform: UrlTransform = (href, key, node) => {
      if (key !== "href" || node.tagName !== "a") return undefined;
      if (href.startsWith("code-symbol:")) return undefined;
      if (href.startsWith("#user-content-fn") && (node.properties.dataFootnoteRef || node.properties.dataFootnoteBackref)) {
        return href;
      }
      if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return safeExternalHref(href);
      if (!href || href.startsWith("/") || href.includes("\\")) return undefined;
      const link = links.get(href);
      return link ? documentHref(projectId, link.key, href.startsWith("#") ? revisionId : null, link.fragment) : undefined;
    };

    return { components, urlTransform };
  }, [navigation, onNavigate, projectId, revisionId]);

  return <ArchitectureContext.Provider value={maps}>
    <DocumentCodeLinks projectId={projectId} documentKey={documentKey} resource={codeLinks} onNavigate={onNavigate}>
      <Markdown skipHtml components={components} remarkPlugins={remarkPlugins} urlTransform={urlTransform}>{markdown}</Markdown>
    </DocumentCodeLinks>
  </ArchitectureContext.Provider>;
});
