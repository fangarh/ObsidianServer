import assert from "node:assert/strict";
import { githubApi, resolveGitHubRepository } from "./github.ts";

const result = await resolveGitHubRepository(githubApi, "octocat/Hello-World");
assert.equal(result.status, 200);
assert.ok(result.metadata, "GitHub response did not contain valid repository metadata");
assert.equal(result.metadata.name, "octocat/Hello-World");
console.log("R0_IDENTITY_GITHUB_OK", JSON.stringify(result));
