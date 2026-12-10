import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";
import { ObsidianPluginInstaller } from "../../packages/cli/src/skills/ObsidianPluginInstaller.ts";

const [vault, selector, approval] = process.argv.slice(2);
const cli = process.env.OBSIDIAN_CLI || "obsidian";
if (!vault || !selector || !approval) throw new Error("Pass the temporary vault path, selector and confirmation from the CLI plan");
const execute = promisify(execFile);
async function obsidian(...args) {
  const { stdout } = await execute(cli, [`vault=${selector}`, ...args], { windowsHide: true, timeout: 45_000 });
  const result = stdout.trim();
  if (result.startsWith("Error:")) throw new Error(result);
  return result;
}

async function evaluateBoolean(expression) {
  return (await obsidian("eval", `code=${expression}`)).replace(/^=>\s*/u, "") === "true";
}

async function waitFor(expression, description) {
  for (let attempt = 0; attempt < 30; attempt++) {
    if (await evaluateBoolean(expression)) return;
    await setTimeout(200);
  }
  throw new Error(`Timed out: ${description}`);
}

const installer = new ObsidianPluginInstaller(cli);
const installed = await installer.install(vault, selector, approval);
assert.deepEqual(await installer.install(vault, selector, approval), installed);
assert(installed.commands.includes("mermaid-flow:edit-mermaid-visually"));

const note = `R7 Visual Acceptance ${randomUUID().slice(0, 8)}.md`;
const fixture = ["# R7 Visual Acceptance", "", "```mermaid", "flowchart LR", "  A[Input] --> B[Output]", "```", ""].join("\n");
await writeFile(join(installed.vault, note), fixture, { flag: "wx" });
await obsidian("open", `path=${note}`);
await waitFor("document.querySelectorAll('.workspace-leaf.mod-active .mermaid svg .node').length===2", "native Mermaid nodes");
assert.equal(await readFile(join(installed.vault, note), "utf8"), fixture);
await waitFor("Boolean(document.querySelector('.workspace-leaf.mod-active .mermaid-flow-edit-btn'))", "Mermaid Flow edit action");
await obsidian("eval", "code=document.querySelector('.workspace-leaf.mod-active .mermaid-flow-edit-btn').click()");
await waitFor("document.querySelectorAll('.mermaid-flow-editor .mermaid-flow-node').length===2", "editable diagram nodes");
await obsidian("eval", "code=document.querySelectorAll('.mermaid-flow-editor .mermaid-flow-node')[1].dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))");
await waitFor("Boolean(document.querySelector('.mermaid-flow-label-input'))", "inline label input");
await obsidian("eval", `code=(()=>{
  const label=document.querySelector('.mermaid-flow-label-input');
  label.value='R7 verified output';
  label.dispatchEvent(new Event('input',{bubbles:true}));
  label.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));
})()`);
await waitFor("Array.from(document.querySelectorAll('.mermaid-flow-editor .mermaid-flow-node')).some(e=>e.textContent.includes('R7 verified output'))", "edited node");
await obsidian("eval", "code=Array.from(document.querySelectorAll('.mermaid-flow-editor button')).find(e=>e.getAttribute('aria-label')==='Save diagram to note').click()");
await waitFor("Array.from(document.querySelectorAll('.workspace-leaf.mod-active .mermaid svg .node')).some(e=>e.textContent.includes('R7 verified output'))", "native rendering of saved diagram");
let saved = "";
for (let attempt = 0; attempt < 30; attempt++) {
  saved = await readFile(join(installed.vault, note), "utf8");
  if (saved.includes("R7 verified output")) break;
  await setTimeout(200);
}
assert.match(saved, /B\["?R7 verified output"?\]/u);
assert.match(saved, /A --> B/u);
console.log(JSON.stringify({ obsidian: installed.version, plugin: installed.installedVersion,
  repeat: true, edited: true, nativeRendering: true, note, saved }, null, 2));
