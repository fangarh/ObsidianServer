import { ProjectId } from "@project-memory/contracts/ids";
import { RevisionId } from "@project-memory/contracts/knowledge";
import { McpMemoryClient } from "./McpMemoryClient.ts";
import { ObsidianMemoryStore } from "./ObsidianMemoryStore.ts";
import { ProjectMemoryRouter } from "./ProjectMemoryRouter.ts";
import { readText } from "./files.ts";

const usage = `npm run memory -- <local|connected> <vault> status
npm run memory -- <local|connected> <vault> read <working|shared> <path.md|key>
npm run memory -- <local|connected> <vault> write <working|shared> <path.md> <source.md>
npm run memory -- connected <vault> write shared <key> <source.md> --kind <kind> --base <revision-uuid|absent>
npm run memory -- connected <vault> <show|reconcile> <edit-id>
npm run memory -- connected <vault> publish <edit-id> --confirm`;

function print(result: unknown) {
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
}

async function main(args: string[]) {
  if (args.length === 1 && args[0] === "--help") {
    process.stdout.write(usage + "\n");
    return;
  }
  const [mode, vault, command, scopeOrId, address, source, kindFlag, kind, baseFlag, base] = args;
  if (!(mode === "local" || mode === "connected") || !vault) throw new Error(usage);
  const scope = scopeOrId === "working" || scopeOrId === "shared" ? scopeOrId : undefined;
  const shared = mode === "connected" && scope === "shared";
  const open = async (connect: boolean) => new ProjectMemoryRouter(await ObsidianMemoryStore.open(vault), connect ? {
    client: new McpMemoryClient(), projectId: ProjectId.parse(process.env.PROJECT_MEMORY_PROJECT_ID?.toLowerCase()),
  } : undefined);

  if (command === "status" && args.length === 3) return print(await (await open(mode === "connected")).status());
  if (command === "read" && scope && address && args.length === 5) {
    return print(await (await open(shared)).read(scope, address));
  }
  if (command === "write" && scope && address && source) {
    if (!shared && args.length === 6) return print(await (await open(false)).write(scope, address, await readText(source)));
    if (shared && args.length === 10 && kindFlag === "--kind" && baseFlag === "--base") {
      const expectedRevisionId = base === "absent" ? null : RevisionId.parse(base?.toLowerCase());
      const result = await (await open(true)).write(scope, address, await readText(source), { kind, expectedRevisionId });
      print(result);
      if (result.status === "pending" || result.status === "conflict") process.exitCode = 1;
      return;
    }
  }
  if (mode === "connected" && scopeOrId) {
    if (args.length === 4 && command === "show") return print(await (await open(true)).show(scopeOrId));
    if ((args.length === 4 && command === "reconcile") ||
      (args.length === 5 && command === "publish" && address === "--confirm")) {
      const router = await open(true);
      const result = await (command === "reconcile" ? router.reconcile(scopeOrId) : router.publish(scopeOrId));
      print(result);
      if (result.status === "pending" || result.status === "conflict") process.exitCode = 1;
      return;
    }
  }
  throw new Error(usage);
}

main(process.argv.slice(2)).catch((error: unknown) => {
  process.stderr.write((error instanceof Error ? error.message : "Project memory command failed") + "\n");
  process.exitCode = 1;
});
