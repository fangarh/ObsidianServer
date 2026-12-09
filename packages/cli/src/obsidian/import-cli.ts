import { readFile, writeFile } from "node:fs/promises";
import { DocumentKey, DocumentKind } from "@project-memory/contracts/knowledge";
import {
  MAX_IMPORT_ITEMS, publicationRole, VaultImportApply, VaultImportPreview, VaultImportReview,
} from "@project-memory/contracts/vault-import";
import { z } from "zod";
import { McpMemoryClient } from "../memory/McpMemoryClient.ts";
import { ImportPlanner } from "./ImportPlanner.ts";
import { VaultInventory } from "./VaultInventory.ts";

const selectionSchema = z.strictObject({
  projectId: VaultImportPreview.shape.projectId,
  items: z.array(z.strictObject({
    path: z.string(),
    key: DocumentKey,
    kind: DocumentKind,
    origin: z.enum(["vault-import", "manual"]).default("vault-import"),
    disposition: z.enum(["publish", "propose"]).default("propose"),
  })).min(1).max(MAX_IMPORT_ITEMS),
});

function print(value: unknown) {
  process.stdout.write(JSON.stringify(value, null, 2) + "\n");
}

async function main(args: string[]) {
  const [command, root, inputPath, outputPath] = args;
  const usage = [
    "npm run vault:import -- scan <vault>",
    "npm run vault:import -- preview <vault> <selection.json> <review.json>",
    "npm run vault:import -- apply <vault> <review.json> --confirm",
  ].join("\n");
  if (command === "--help") {
    process.stdout.write(usage + "\n");
    return;
  }
  if (command === "scan" && args.length === 2) {
    print(await new VaultInventory(root).scan());
    return;
  }
  if (args.length !== 4 || !(command === "preview" || command === "apply" && outputPath === "--confirm")) {
    throw new Error(usage);
  }
  const planner = new ImportPlanner(new VaultInventory(root));
  const input: unknown = JSON.parse(await readFile(inputPath, "utf8"));
  const client = new McpMemoryClient();
  if (command === "preview") {
    const { projectId, items } = selectionSchema.parse(input);
    const { files, changes, excluded } = await planner.plan(items);
    const preview = VaultImportPreview.parse({
      projectId,
      items: items.map(({ path: _path, ...position }, index) => ({
        ...position, ...files[index], purpose: publicationRole(position.kind), sectionId: null,
      })),
    });
    const review = await client.previewImport(preview);
    const report = { ...review, changes, excluded };
    await writeFile(outputPath, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
    print(report);
    return;
  }
  const review = VaultImportReview.strip().parse(input);
  const { files } = await planner.plan(review.manifest.items);
  print(await client.applyImport(VaultImportApply.parse({ ...review, files, confirmed: true })));
}

main(process.argv.slice(2)).catch((error: unknown) => {
  process.stderr.write((error instanceof Error ? error.message : "Import failed") + "\n");
  process.exitCode = 1;
});
