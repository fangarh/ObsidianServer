import { readFile } from "node:fs/promises";
import { skillCatalog } from "@project-memory/contracts/skill-catalog";
import { LocalSkillInstaller } from "./LocalSkillInstaller.ts";
import { ObsidianPluginInstaller } from "./ObsidianPluginInstaller.ts";

const usage = `npm run skills -- catalog
npm run skills -- local <plan|verify|install|remove> <receipt.json> <workspace> <vault> [--confirm <hash>]
npm run skills -- mermaid-flow <plan|verify|install> <vault> <vault-id-or-name> [--confirm <hash>]
Set OBSIDIAN_CLI to the Obsidian CLI executable path if it isn't on PATH.`;

async function main(args: string[]) {
  if (args.length === 1 && args[0] === "--help") {
    console.log(usage);
    return;
  }
  if (args.length === 1 && args[0] === "catalog") return skillCatalog;
  const [scope, action, ...params] = args;
  const confirmation = action === "install" || action === "remove";
  const count = scope === "local" ? 3 : 2;
  if (!["plan", "verify", "install", "remove"].includes(action) || params.length !== count + (confirmation ? 2 : 0) ||
      (confirmation && params[count] !== "--confirm")) throw new Error(usage);
  if (scope === "local") {
    const [receiptFile, workspace, vault] = params;
    const receipt: unknown = JSON.parse(await readFile(receiptFile, "utf8"));
    const installer = new LocalSkillInstaller();
    if (action === "install") return installer.install(receipt, workspace, vault, params[4]);
    if (action === "remove") return installer.remove(receipt, workspace, vault, params[4]);
    const result = await installer.verify(receipt, workspace, vault);
    if (action === "verify" && result.status !== "installed") process.exitCode = 1;
    return result;
  }
  if (scope === "mermaid-flow" && action !== "remove") {
    const [vault, selector] = params;
    const installer = new ObsidianPluginInstaller(process.env.OBSIDIAN_CLI);
    if (action === "install") return installer.install(vault, selector, params[3]);
    const result = await installer.verify(vault, selector);
    if (action === "verify" && !result.enabled) process.exitCode = 1;
    return result;
  }
  throw new Error(usage);
}

try {
  const result = await main(process.argv.slice(2));
  if (result !== undefined) console.log(JSON.stringify(result, null, 2));
} catch (error) {
  process.stderr.write((error instanceof Error ? error.message : "Skill command failed") + "\n");
  process.exitCode = 1;
}
