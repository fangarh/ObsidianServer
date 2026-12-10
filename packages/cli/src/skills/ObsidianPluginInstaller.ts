import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { skillDigest } from "@project-memory/contracts/skill-integrity";
import { SkillVersion } from "@project-memory/contracts/skills";
import { checkVault } from "./LocalSkillInstaller.ts";

const execute = promisify(execFile);
const pluginId = "mermaid-flow";
const source = "https://community.obsidian.md/plugins/mermaid-flow";

export class ObsidianPluginInstaller {
  readonly cli: string;

  constructor(cli = "obsidian") {
    this.cli = cli;
  }

  async #command(selector: string, command: string, ...args: string[]) {
    const { stdout } = await execute(this.cli, [`vault=${selector}`, command, ...args],
      { timeout: 45_000, windowsHide: true });
    const output = stdout.trim();
    if (/^error\b/i.test(output)) throw new Error(output);
    return output;
  }

  async plan(vaultPath: string, selector: string) {
    if (!selector.trim() || selector !== selector.trim() || /\p{Cc}/u.test(selector)) throw new Error("Specify an Obsidian vault name or ID");
    const vault = await checkVault(vaultPath);
    if (await checkVault(await this.#command(selector, "vault", "info=path")) !== vault) {
      throw new Error("The Obsidian CLI vault does not match the selected directory");
    }

    const [version, restricted, installed, enabled] = await Promise.all([
      this.#command(selector, "version"),
      this.#command(selector, "plugins:restrict"),
      this.#command(selector, "plugins", "filter=community", "versions", "format=json"),
      this.#command(selector, "plugins:enabled", "filter=community", "versions", "format=json"),
    ]);
    const app = /^(\d+\.\d+\.\d+) \(installer (\d+\.\d+\.\d+)\)$/u.exec(version);
    if (!app || app.slice(1).some((part) => {
      const [major, minor, patch] = part.split(".").map(Number);
      return major < 1 || (major === 1 && (minor < 12 || (minor === 12 && patch < 7)));
    })) throw new Error("Obsidian and its installer must support CLI 1.12.7 or later");
    if (restricted !== "on" && restricted !== "off") throw new Error("Unknown Obsidian restricted mode status");
    const readVersion = (json: string) => {
      const plugins: { id: string; version?: string }[] = JSON.parse(json);
      const entry = plugins.find(({ id }) => id === pluginId);
      return entry && SkillVersion.parse(entry.version);
    };
    const installedVersion = readVersion(installed) ?? null;
    const enabledVersion = readVersion(enabled);
    const active = installedVersion !== null && enabledVersion === installedVersion;
    const commands = active ? (await this.#command(selector, "commands", `filter=${pluginId}:`))
      .split(/\r?\n/u).filter((line) => line.startsWith(`${pluginId}:`)) : [];
    const permission = "Enable community plugin code with access to the selected vault in Obsidian";
    return {
      vault, selector, version, pluginId, source, permission, installedVersion, restricted: restricted === "on", commands,
      enabled: active && commands.length > 0,
      confirmation: skillDigest(JSON.stringify({ vault, selector, version, pluginId, source, permission })),
    };
  }

  async verify(vault: string, selector: string) {
    return this.plan(vault, selector);
  }

  async install(vault: string, selector: string, confirmation: string) {
    const plan = await this.plan(vault, selector);
    if (plan.confirmation !== confirmation) throw new Error("Confirm the exact Obsidian plugin plan");
    if (plan.restricted) throw new Error("Community plugins must already be enabled for the selected vault");
    if (plan.enabled) return plan;
    // Resolve the selector again immediately before the mutation.
    if (await checkVault(await this.#command(selector, "vault", "info=path")) !== plan.vault) {
      throw new Error("The Obsidian CLI vault changed");
    }
    if (plan.installedVersion) await this.#command(selector, "plugin:enable", `id=${pluginId}`, "filter=community");
    else await this.#command(selector, "plugin:install", `id=${pluginId}`, "enable");
    const result = await this.verify(vault, selector);
    if (!result.enabled) throw new Error("Obsidian did not load Mermaid Flow commands");
    return result;
  }
}
