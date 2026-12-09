import { readFile } from "node:fs/promises";
import { ProjectId, RepositoryBinding } from "@project-memory/contracts/ids";
import {
  CodeSymbolRef,
  DocumentKey,
  DocumentWrite,
} from "@project-memory/contracts/knowledge";
import { Principal } from "@project-memory/contracts/access";

export const bookId = ProjectId.parse("00000000-0000-4000-8000-000000000001");
export const hiddenId = ProjectId.parse("00000000-0000-4000-8000-000000000002");
export const architectureKey = DocumentKey.parse("architecture");
export const bookCommit = "1".repeat(40);
export const binding = RepositoryBinding.parse({
  projectId: bookId,
  provider: "github",
  repositoryId: "demo-bookreader",
  name: "demo/reader",
  url: "https://github.com/demo/reader",
  defaultBranch: "main",
  version: 1,
});
export const codeSymbol = CodeSymbolRef.parse({
  symbol: "demo.r0.ReaderActivity",
  verification: { status: "unverified" },
  source: {
    type: "repository",
    repository: { provider: binding.provider, repositoryId: binding.repositoryId },
    commitSha: bookCommit,
    path: "fixtures/ReaderActivity.kt",
    lines: { start: 4, end: 4 },
  },
});
export const permalink = `${binding.url}/blob/${codeSymbol.source.commitSha}/${codeSymbol.source.path}#L${codeSymbol.source.lines.start}`;
export const oldQuote = "Позиция и состояние сеанса";
export const architectureMarkdown = [
  "# Карта архитектуры BookReader",
  "",
  "## Поток",
  "",
  oldQuote,
  "",
  "```mermaid",
  "flowchart LR",
  "  android[Android] --> reading[Чтение]",
  "  reading --> room[Room]",
  '  room --> queue["Очередь замечаний"]',
  "  queue --> github[GitHub]",
  "```",
  "",
  `[ReaderActivity](${permalink})`,
  "",
].join("\n");

export const browserUser = Principal.parse({
  kind: "user", id: "demo-user", memberships: [{ projectId: bookId, role: "commenter" }],
});
export const readService = Principal.parse({
  kind: "service", id: "demo-reader", capabilities: [{ projectId: bookId, action: "read" }],
});
export const editorService = Principal.parse({
  kind: "service", id: "demo-editor",
  capabilities: [{
    projectId: bookId, action: "document:publish", kind: "architecture", origin: "manual", key: architectureKey,
  }],
});

export async function demoDocuments(kotlinFixtureHref?: string) {
  const vaultRoot = new URL("./fixtures/demo-vault/", import.meta.url);
  const notes = await Promise.all([
    ["index", "00-Start.md"], ["overview", "Projects/BookReader.md"],
  ].map(async ([key, path]) => DocumentWrite.parse({
    projectId: bookId,
    key,
    expectedRevisionId: null,
    kind: "overview",
    origin: "vault-import",
    state: { role: "fact", verification: "unverified" },
    markdown: await readFile(new URL(path, vaultRoot), "utf8"),
    sources: [{ type: "vault", path }],
    codeSymbols: [],
  })));
  return [
    ...notes,
    DocumentWrite.parse({
      projectId: bookId,
      key: architectureKey,
      expectedRevisionId: null,
      kind: "architecture",
      origin: "manual",
      state: { role: "fact", verification: "unverified" },
      markdown: kotlinFixtureHref
        ? architectureMarkdown + `\n[Демообъявление Kotlin](${kotlinFixtureHref})\n`
        : architectureMarkdown,
      sources: [{ type: "demo", path: "mockups/data.js" }, codeSymbol.source],
      codeSymbols: [codeSymbol],
    }),
    DocumentWrite.parse({
      projectId: hiddenId,
      key: architectureKey,
      expectedRevisionId: null,
      kind: "architecture",
      origin: "manual",
      state: { role: "fact", verification: "unverified" },
      markdown: "# Скрытый демопроект\n\nМатериал другого проекта.\n",
      sources: [],
      codeSymbols: [],
    }),
  ];
}
