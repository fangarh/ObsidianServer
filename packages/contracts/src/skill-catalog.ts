import { SkillManifest } from "./skills.ts";

export const skillCatalog = SkillManifest.array().parse([
  {
    skillId: "obsidian-project-memory", version: "1.0.0",
    name: "Локальная память Obsidian",
    description: "Рабочие заметки в выбранном vault и общая документация проекта через MCP при подключении.",
    source: "skills/obsidian-project-memory/SKILL.md",
    sha256: "1447963067ea2ad4eb0870f299928cb9e10453aa90f1522c1a37db423ea47aff",
    runtime: "local", target: "codex", vault: "obsidian", ciProfile: null,
    permissions: ["vault:markdown", "memory:mcp"],
  },
  {
    skillId: "project-memory-ci", version: "1.0.0",
    name: "CI-снимок опубликованной памяти",
    description: "Возвращает ключи и идентификаторы текущих опубликованных редакций проекта.",
    source: "skills/project-memory-ci/README.md",
    sha256: "4452c117dc0fe61f51b2a8cba9cb01b26fc52894bebf86b7476b52b5a2b70315",
    runtime: "server", handler: "published-memory", ciProfile: "project-memory-ci.1.0.0",
    permissions: ["memory:list"],
  },
  {
    skillId: "project-memory-ci", version: "1.1.0",
    name: "CI-снимок опубликованной памяти",
    description: "Дополнительно возвращает Markdown одного опубликованного ключа, указанного при выдаче полномочия CI.",
    source: "skills/project-memory-ci/README.md",
    sha256: "0f97dec86588f65a702a0721cb92aa3c382c9b78a94eb791ac016a3c76e80b56",
    runtime: "server", handler: "published-memory", ciProfile: "project-memory-ci.1.1.0",
    permissions: ["memory:list", "memory:read"],
  },
]);
