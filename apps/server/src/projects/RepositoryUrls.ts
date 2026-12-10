import type { RepositoryBinding } from "@project-memory/contracts/ids";

type RepositoryAddress = Pick<RepositoryBinding, "provider" | "repositoryId" | "url">;
type HttpsPath = { origin: string; hostname: string; parts: string[] };
export type GiteaSettings = { instanceId?: string; baseUrl?: string };

function httpsPath(raw: string): HttpsPath | undefined {
  const parsed = URL.parse(raw);
  if (!parsed || parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.search || parsed.hash ||
      parsed.hostname.endsWith(".")) return;
  // Require the configured web URL itself to be canonical before using the parsed origin or path.
  const path = parsed.pathname.replace(/\/$/u, "");
  if (raw !== parsed.origin + path && raw !== parsed.origin + path + "/") return;
  const parts = path ? path.slice(1).split("/") : [];
  if (!parts.every((part) => /^[A-Za-z0-9._-]+$/u.test(part) && part !== "." && part !== "..")) return;
  return { origin: parsed.origin, hostname: parsed.hostname, parts };
}

export class RepositoryUrls {
  readonly #applicationHost: string;
  readonly #gitea?: HttpsPath & { instanceId: string };

  constructor(appOrigin: string, settings: GiteaSettings | undefined, warn: (message: string) => void) {
    this.#applicationHost = new URL(appOrigin).hostname.replace(/\.$/u, "");
    if (!settings) return;
    const { instanceId, baseUrl } = settings;
    const base = baseUrl && httpsPath(baseUrl);
    if (!instanceId || !/^[a-z0-9-]+$/u.test(instanceId) || !base || base.hostname === this.#applicationHost) {
      warn("Gitea repository links disabled: configure R32_GITEA_INSTANCE_ID and a distinct canonical HTTPS R32_GITEA_BASE_URL");
      return;
    }
    this.#gitea = { ...base, instanceId };
  }

  get giteaInstance() {
    const instance = this.#gitea;
    return instance && { instanceId: instance.instanceId, baseUrl: [instance.origin, ...instance.parts].join("/") };
  }

  #giteaLocator(binding: RepositoryAddress, url: HttpsPath): string | undefined {
    const instance = this.#gitea;
    if (!instance || url.origin !== instance.origin ||
        !instance.parts.every((part, index) => url.parts[index] === part)) return;
    const prefix = `${instance.instanceId}:`;
    if (!binding.repositoryId.startsWith(prefix) || !/^[1-9][0-9]*$/u.test(binding.repositoryId.slice(prefix.length))) return;
    const locator = url.parts.slice(instance.parts.length);
    return locator.length === 2 && !locator[1].endsWith(".git") ? locator.join("/") : undefined;
  }

  acceptsGitea(binding: RepositoryAddress, locator: string): boolean {
    const url = httpsPath(binding.url);
    return !!url && this.#giteaLocator(binding, url) === locator;
  }

  baseFor(binding: RepositoryAddress): string | undefined {
    const url = httpsPath(binding.url);
    if (!url || url.hostname === this.#applicationHost || url.parts.at(-1)?.endsWith(".git")) return;
    switch (binding.provider) {
      case "github":
        if (url.origin !== "https://github.com" || url.parts.length !== 2) return;
        break;
      case "gitlab":
        if (url.origin !== "https://gitlab.com" || url.parts.length < 2) return;
        break;
      case "gitea":
        if (!this.#giteaLocator(binding, url)) return;
        break;
    }
    return `${url.origin}/${url.parts.join("/")}`;
  }
}
