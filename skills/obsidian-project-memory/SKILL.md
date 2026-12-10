---
name: obsidian-project-memory
description: Work with a local Obsidian vault and shared project documentation over MCP, reconcile interrupted shared edits, and selectively import notes.
---

# Obsidian Project Memory

Start with the user's chosen vault and project. When this skill is installed by the project catalog, use the vault, project and platform checkout in its installation section. Use that checkout to run the CLI examples and to open the linked project documentation. For connected commands set `PROJECT_MEMORY_PROJECT_ID` to the bound project ID. Read the vault's start note when it exists. Choose the `local` or `connected` mode from the user's setup and select a scope for each operation.

- `local` reads and writes vault-relative Markdown paths for both `working` and `shared`.
- `connected` still uses vault-relative paths for `working`. Put task notes, observations, drafts, and other working memory there.
- `connected` uses MCP document keys for `shared`. Use `npm run memory -- connected <vault> read shared <key>` before editing a shared document. Save its exact `baseRevisionId` with the draft. A successful missing-document result has `baseRevisionId: null`.

Write shared Markdown with `npm run memory -- connected <vault> write shared <key> <source.md> --kind <kind> --base <revision-uuid|absent>`. Use `absent` only for an observed missing key. Keep the revision from which the edit was actually made. The command saves an edit ID locally before trying to submit a proposal. If the connection fails, keep the same scope and edit ID. Use `status` to find the edit, `show <edit-id>` to recover its Markdown, and `reconcile <edit-id>` after reconnecting.

For `conflict`, compare the saved edit and its original base with the current shared revision. Keep both versions available. Submit reviewed merged Markdown as a new edit against the revision it was merged with. Use `publish <edit-id> --confirm` only when the user has authorized publication of the exact proposal returned by the CLI. After an interrupted publication, use `reconcile` with the same edit ID to recover its outcome. Use the configured OIDC session or the appropriate scoped token for each MCP action. [Commands and recovery](../../docs/R4-LOCAL-MEMORY.md)

## Selective import

Run the local inventory to find likely requirements, architecture, decisions and roadmaps. Use the user's selection to prepare the import. Keep working notes and excluded sources in the local vault.

Use the import CLI to prepare a review. Show the project, selected and excluded paths, destination keys, link changes, comparison with the current published revisions, and the proposed action for each note. Inspect unresolved links with the user when they affect the imported document. Apply only after the user confirms the displayed manifest.

Use a project reader's OIDC session or an `import:preview` grant for preview. Apply with a project maintainer's OIDC session or an `import:apply` grant linked to the required publication grants. Keep credentials in the process environment.

Apply with the saved review so the CLI rereads the source files and the server verifies the hashes. If a file or the selection changes, obtain a fresh review and confirmation. Report conflicts, proposal IDs and published revisions. For a conflict proposal, compare the local changes with the current published revision before preparing a new publication.

See the CLI commands, grant forms and result definitions in [R4.2 vault import](../../docs/R4-VAULT-IMPORT.md).
