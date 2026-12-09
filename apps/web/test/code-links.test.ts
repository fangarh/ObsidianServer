import assert from "node:assert/strict";
import test from "node:test";
import { codeLinksEndpoint, decodeMarkdownSymbol } from "../src/codeLinks/api";

const projectId = "233a8321-890f-4879-ab31-6da871b790d3";
const key = "architecture/history";
const revisionId = "428efc89-5355-4db4-bf32-2486bb5f3609";
const previousId = "b7a3067f-7c2d-4016-b488-3b4d7b4e6dcb";
const endpoint = codeLinksEndpoint(projectId, key, revisionId);
const symbol = "Example.open(Строка, + %29 🚀)";
const openPath = `${endpoint.url.split("?")[0]}/open?${new URLSearchParams({ revisionId, symbol })}`;

const commitSha = "abcd".repeat(10);
const target = { repository: { provider: "gitea", repositoryId: "r32-local:1" }, commitSha, path: "test/Example.kt" };
const available = { symbol, target, openPath, checkedAt: "2026-03-02T16:05:04.281Z" };
const declaration = { ...available, status: "declaration", target: { ...target, lines: { start: 10, end: 14 } } };
const envelope = (...links: unknown[]) => ({ projectId, key, revisionId, links });

test("Markdown recognizes UTF-8 percent encoding and decodes once", () => {
  assert.equal(decodeMarkdownSymbol("code-symbol:Example.open%28%D0%90%29"), "Example.open(А)");
  assert.equal(decodeMarkdownSymbol("code-symbol:x%2528y%2529"), "x%28y%29");
  assert.equal(decodeMarkdownSymbol("code-symbol:%2B%20~a_1-z.txt"), "+ ~a_1-z.txt");
  assert.equal(decodeMarkdownSymbol(`code-symbol:${"%E2%82%AC".repeat(300)}`), "€".repeat(300));
});

test("Markdown leaves invalid and noncanonical destinations as text", () => {
  for (const url of ["Reader", "CODE-SYMBOL:Reader", "code-symbol:", "code-symbol:open(Reader)", "code-symbol:Класс",
    "code-symbol:a+b", "code-symbol:%C0%AF", "code-symbol:%ED%A0%80", "code-symbol:%00", "code-symbol:%7F",
    "code-symbol:%C2%85", "code-symbol:%20", "code-symbol:x%", "code-symbol:x%GG", "code-symbol:" + "x".repeat(301)]) {
    assert.equal(decodeMarkdownSymbol(url), undefined, url);
  }
});

test("the scoped response accepts all four states and an empty collection", () => {
  assert.equal(endpoint.url, `/api/v1/projects/${projectId}/documents/architecture%2Fhistory/code-links?revisionId=${revisionId}`);
  assert.equal(endpoint.decode(envelope()), true);
  assert.equal(endpoint.decode(envelope(declaration,
    { ...available, symbol: "Fallback", openPath: openPath.replace(/symbol=.*/, "symbol=Fallback"), status: "file", reason: "no-match" },
    { symbol: "Previous", status: "stale", previous: { revisionId: previousId, commitSha } },
    { symbol: "Draft", status: "unverified" })), true);
});

test("a verified openPath must match the exact project, document, revision and symbol", () => {
  for (const address of [openPath.replace(projectId, previousId), openPath.replace("architecture%2Fhistory", "overview"),
    openPath.replace(revisionId, previousId), openPath.replace(/symbol=.*/, "symbol=SomeOtherSymbol"),
    `https://example.invalid${openPath}`, `/\\${openPath.slice(1)}`, `${openPath}&symbol=Other`, `${openPath}#note`,
    openPath.replace(/symbol=.*/, "symbol=%ED%A0%80"), openPath.replace("/open?", "/%6Fpen?")]) {
    assert.equal(endpoint.decode(envelope({ ...declaration, openPath: address })), false, address);
  }
});

test("invalid evidence or ambiguous response data does not become a link", () => {
  const invalid = [envelope(declaration, declaration), envelope({ ...declaration, checkedAt: "yesterday" }),
    envelope({ ...declaration, target: { ...declaration.target, path: "../Example.kt" } }),
    envelope({ ...declaration, target: { ...declaration.target, lines: { start: 14, end: 10 } } }),
    envelope({ symbol: "Previous", status: "stale", previous: { revisionId, commitSha } })];
  for (const response of invalid) assert.equal(endpoint.decode(response), false);
});
