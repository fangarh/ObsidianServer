import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const gitEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name))),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_COUNT: "0",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_NO_LAZY_FETCH: "1",
  GIT_ALLOW_PROTOCOL: "",
  GIT_TERMINAL_PROMPT: "0",
  GIT_OPTIONAL_LOCKS: "0",
};

const utf8 = new TextDecoder("utf-8", { fatal: true });

export function git(gitDir, ...args) {
  return execFileSync("git", [`--git-dir=${gitDir}`, ...args], {
    env: gitEnv, maxBuffer: 32 * 1024 * 1024, timeout: 60_000,
  });
}

export function gitText(gitDir, ...args) {
  return utf8.decode(git(gitDir, ...args));
}

export function sourceLines(gitDir, sha, path) {
  const lines = gitText(gitDir, "cat-file", "blob", `${sha}:${path}`).split(/\r?\n/u);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

const route = (handler) => `import { reserve } from "../booking/reserve";
import type { ReservationStore } from "../storage/ReservationStore";

export function ${handler}(sku: string, quantity: number, store: ReservationStore) {
  return reserve(sku, quantity, store);
}
`;

const booking = (file) => `import { maxQuantity } from "../policy/${file}";
import type { ReservationStore } from "../storage/ReservationStore";

export function reserve(sku: string, quantity: number, store: ReservationStore) {
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > maxQuantity()) {
    return { status: 422 };
  }
  store.recordReservation(sku, quantity);
  return { status: 201 };
}
`;

const limit = (quantity) => `export function maxQuantity() {
  return ${quantity};
}
`;

const legacyReserve = (status) => `export function reserve(sku: string, quantity: number) {
  return { status: ${status}, sku, quantity, preview: true };
}
`;

const typeScript = [
  {
    "src/api/reservation.ts": route("postReservation"),
    "src/booking/reserve.ts": booking("limit"),
    "src/policy/limit.ts": limit(3),
    "src/storage/ReservationStore.ts": `export interface ReservationStore {
  recordReservation(sku: string, quantity: number): void;
}
`,
    "src/legacy/reserve.ts": legacyReserve(200),
  },
  {
    "src/api/bulkReservation.ts": route("postBulkReservation"),
    "src/booking/reserve.ts": booking("quota"),
    "src/policy/limit.ts": null,
    "src/policy/quota.ts": limit(5),
  },
  { "src/legacy/reserve.ts": legacyReserve(202) },
];

const kotlinSource = (path) => `src/main/kotlin/eval/${path}.kt`;

const approval = (threshold) => `package eval.workflow

object ApprovalPolicy {
    fun nextStatus(order: Order, actor: Role): Status? {
        if (order.status != Status.PENDING) return null
        if (actor == Role.VIEWER) return null
        if (order.amount >= ${threshold} && actor != Role.SUPERVISOR) return null
        return Status.APPROVED
    }
}
`;

const kotlin = [
  Object.fromEntries(Object.entries({
    "api/ApprovalEndpoint": `package eval.api

import eval.workflow.ApproveOrder
import eval.workflow.Order
import eval.workflow.Role

class ApprovalEndpoint(private val operation: ApproveOrder) {
    fun approve(order: Order, actor: Role) = operation.run(order, actor)
}
`,
    "workflow/ApproveOrder": `package eval.workflow

import eval.storage.OrderStore

class ApproveOrder(private val store: OrderStore) {
    fun run(order: Order, actor: Role): Boolean {
        val next = ApprovalPolicy.nextStatus(order, actor) ?: return false
        store.save(order.copy(status = next))
        return true
    }
}
`,
    "workflow/ApprovalPolicy": approval("1_000"),
    "workflow/Order": `package eval.workflow

data class Order(val id: String, val amount: Int, val status: Status)
enum class Status { PENDING, APPROVED }
enum class Role { REVIEWER, SUPERVISOR, VIEWER }
`,
    "storage/OrderStore": `package eval.storage

import eval.workflow.Order

interface OrderStore {
    fun save(order: Order)
}
`,
    "preview/ApprovalPolicy": `package eval.preview

import eval.workflow.Order
import eval.workflow.Role
import eval.workflow.Status

object ApprovalPolicy {
    fun nextStatus(order: Order, actor: Role): Status = Status.APPROVED
}
`,
  }).map(([file, source]) => [kotlinSource(file), source])),
  { [kotlinSource("workflow/ApprovalPolicy")]: approval("500") },
];

const messages = ["Evaluation baseline", "Evaluation behavior update", "Unrelated preview update"];
export const scaleFileCount = 100_000;

function* scaleFiles() {
  // The head has six reservation files. Filler sorts before the real entry points.
  for (let index = 0; index < scaleFileCount - 6; index++) {
    const shard = Math.floor(index / 100).toString().padStart(3, "0");
    const number = index.toString().padStart(5, "0");
    const first = (index - index % 100).toString().padStart(5, "0");
    const previous = `./reserve${first}`;
    const source = index % 100 === 0
      ? `export function reserve(sku: string) { return { sku, preview: ${index} }; }\n`
      : `import { reserve } from "${previous}";\nexport const sample${number} = reserve("benchmark-${number}");\n`;
    yield [`src/00-scale/shard${shard}/reserve${number}.ts`, source];
  }
}

function* importRecords(revisions, scale) {
  for (const [index, changes] of revisions.entries()) {
    const mark = index + 1;
    const message = messages[index] + "\n";
    yield `commit refs/heads/main\nmark :${mark}\n` +
      `committer Documentation Evaluation <eval@example.invalid> ${1767225600 + index} +0000\n` +
      `data ${Buffer.byteLength(message)}\n${message}`;
    if (index > 0) yield `from :${index}\n`;
    const entries = scale && index === 0 ? scaleFiles() : [];
    for (const [path, content] of entries) {
      yield `M 100644 inline ${path}\ndata ${Buffer.byteLength(content)}\n${content}\n`;
    }
    for (const [path, content] of Object.entries(changes)) {
      yield content === null ? `D ${path}\n` : `M 100644 inline ${path}\ndata ${Buffer.byteLength(content)}\n${content}\n`;
    }
    yield "\n";
  }
}

export async function generateFixture(gitDir, fixture) {
  const scale = fixture === "scale";
  const revisions = { typescript: typeScript, kotlin, scale: typeScript.slice(0, 2) }[fixture];
  if (!revisions) throw new Error(`Unknown fixture ${fixture}`);

  await mkdir(gitDir);
  execFileSync("git", ["init", "--bare", "--quiet", "--object-format=sha1", "--initial-branch=main", "--template=", gitDir], {
    env: gitEnv, stdio: "pipe",
  });
  const importer = spawn("git", [`--git-dir=${gitDir}`, "fast-import", "--quiet"], {
    env: gitEnv, stdio: ["pipe", "ignore", "pipe"],
  });
  importer.stderr.setEncoding("utf8");
  let errors = "";
  importer.stderr.on("data", (chunk) => { errors += chunk; });
  const exit = once(importer, "close");
  // Pipeline propagates both backpressure and a broken pipe from fast-import.
  try {
    const [, [code]] = await Promise.all([pipeline(Readable.from(importRecords(revisions, scale)), importer.stdin), exit]);
    if (code !== 0) throw new Error(`git fast-import exited ${code}`);
  } catch (error) {
    throw new Error(errors.trim() || error.message, { cause: error });
  }
  return gitText(gitDir, "rev-list", "--reverse", "refs/heads/main").trim().split(/\r?\n/u);
}
