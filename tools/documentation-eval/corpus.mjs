const webinar = {
  worker: "src/WebinarHub.Infrastructure/Notifications/WebinarReminderWorker.cs",
  planner: "src/WebinarHub.Application/Notifications/WebinarReminderPlanner.cs",
  entity: "src/WebinarHub.Domain/Entities/Webinar.cs",
  rollout: "docs/notification-rollout/04-registration-and-reminders.md",
};
const vault = {
  auth: "src/VaultTasks.Domain/Tasks/TaskAuthorizationPolicy.cs",
  rules: "src/VaultTasks.Domain/Tasks/TaskTransitionRules.cs",
  state: "src/VaultTasks.Domain/Tasks/TaskState.cs",
  glossary: "docs/glossary.md",
};
const reservation = {
  api: "src/api/reservation.ts",
  bulk: "src/api/bulkReservation.ts",
  booking: "src/booking/reserve.ts",
  beforePolicy: "src/policy/limit.ts",
  afterPolicy: "src/policy/quota.ts",
  store: "src/storage/ReservationStore.ts",
  preview: "src/legacy/reserve.ts",
};
const kotlinPath = (file) => `src/main/kotlin/eval/${file}.kt`;
const approval = {
  api: kotlinPath("api/ApprovalEndpoint"),
  operation: kotlinPath("workflow/ApproveOrder"),
  policy: kotlinPath("workflow/ApprovalPolicy"),
  preview: kotlinPath("preview/ApprovalPolicy"),
  order: kotlinPath("workflow/Order"),
  store: kotlinPath("storage/OrderStore"),
};

const changesInReservation = [reservation.bulk, reservation.booking, reservation.beforePolicy, reservation.afterPolicy];

export const repositories = {
  WebinarHub: {
    localFixture: "WebinarHub",
    commits: {
      before: "c4511d3d597454a625d001a834eb6cf57a2b5fee",
      after: "3f06620046a77f1ec68586b35ff5976e3388d408",
    },
    allowlist: Object.values(webinar),
    expectedChanges: { after: [webinar.planner] },
  },
  VaultTasks: {
    localFixture: "VaultTasks",
    commits: {
      before: "c1b8a0d80ff152726ff9d68d988216d7da015b6f",
      after: "10f6a7dc312fb28a6d13b36f861ae43edeb1a7c1",
    },
    allowlist: Object.values(vault),
    expectedChanges: { after: [vault.rules] },
  },
  TypeScript: {
    generator: "typescript",
    commits: {
      before: "cc055e41b1599d1144b6a2cf936dd96fd0e189dc",
      after: "6abbf7d4907e1ffdef9bc76b23ce36c193709cef",
      unrelated: "14062e0ffb601f36acd226ba23e068a609e9fed7",
    },
    allowlist: ["src"],
    expectedChanges: { after: changesInReservation, unrelated: [reservation.preview] },
  },
  Kotlin: {
    generator: "kotlin",
    commits: {
      before: "74cddab636e20c148a6c8edb192e9cdf4886b790",
      after: "de30589e8ebc610401a3496dfabcad63442746ff",
    },
    allowlist: ["src"],
    expectedChanges: { after: [approval.policy] },
  },
  Scale: {
    generator: "scale",
    commits: {
      before: "ed2768061daccd40e6d9b58af6ba59aeafa8d573",
      after: "2eaf6ee5f3fe692012d51f467985600cb0e50fcb",
    },
    allowlist: ["src"],
    expectedChanges: { after: changesInReservation },
  },
};

const range = (id, path, startLine, endLine, anchor, side = "head") =>
  ({ id, path, startLine, endLine, anchor, side });
const claim = (id, critical, text, evidence) => ({ id, critical, text, evidence });
const entry = (path, line, symbol) => ({ path, line, symbol });

function reminders(after) {
  return {
    entrypoints: [entry(webinar.worker, 56, "EnqueueDueRemindersAsync")],
    requiredChain: ["planner-call", "due-window", "due-selection", "enqueue"],
    evidence: [
      range("planner-call", webinar.worker, 67, 75, "WebinarReminderPlanner.GetDueReminderMinutes"),
      range("due-window", webinar.planner, 22, 34, "dueAt <= utcNow && dueAt > dueAfter"),
      range("due-selection", webinar.planner, 35, after ? 37 : 36, after ? ".Take(1)" : ".ToArray()"),
      range("enqueue", webinar.worker, 77, 90, "outboxRepository.EnqueueAsync"),
      range("defaults", webinar.entity, 18, 19, "SecondReminderMinutesBeforeStart"),
      range("early-stop", webinar.planner, 17, 20, "utcNow >= webinar.Date"),
      ...(after ? [range("previous-selection", webinar.planner, 35, 36, ".ToArray()", "base")] : []),
    ],
    claims: [
      claim("selected-offsets", true, after
        ? "Sort descending, then take at most one due offset in each webinar scan. The largest due offset was scheduled earliest."
        : "Return every due offset in descending order. The largest due offset was scheduled earliest.",
      ["due-window", "due-selection"]),
      claim("fan-out", true, "The worker gets offsets from the planner, then creates and enqueues a reminder for each registration and returned offset.",
        ["planner-call", "enqueue"]),
      claim("window", false, "Compute each due time as webinar start minus a distinct positive configured offset. The lower bound is exclusive and the scan time is inclusive.",
        ["due-window"]),
      claim("stop", false, "A nonpositive window or a scan at or after the start returns no offsets.", ["early-stop"]),
      claim("defaults", false, "New webinar entities default to offsets of 1440 and 15 minutes.", ["defaults"]),
      ...(after ? [claim("update", true, "With 12:00 UTC start, 11:47 scan, 10-minute window and offsets 20 and 15, the previous result was [20, 15] and the new result is [20]. Fan-out still applies.",
        ["previous-selection", "due-window", "due-selection", "enqueue"])] : []),
    ],
  };
}

function acceptance(after) {
  return {
    entrypoints: [entry(vault.auth, 44, "CanTransition")],
    requiredChain: ["authorize", "receiving-roles", "rule-check", "return-pair"],
    evidence: [
      range("authorize", vault.auth, 44, 49, "TaskTransitionRules.CanTransition(task.State, targetState) && CanAct"),
      range("receiving-roles", vault.auth, 29, 34, "TaskParticipantRole.ReceivingReviewer, TaskParticipantRole.ReceivingSupervisor"),
      range("actor-guard", vault.auth, 15, 22, "task.IsDeleted || actorEmployeeId == 0"),
      range("membership", vault.auth, 57, 64, "participant.EmployeeId == actorEmployeeId"),
      range("return-pair", vault.rules, 17, 17, after
        ? "(TaskState.ReceivingAcceptance, TaskState.ReceivingReview)"
        : "(TaskState.ReceivingAcceptance, TaskState.InProgress)"),
      range("rule-check", vault.rules, 21, 22, "Allowed.Contains((from, to))"),
      range("forward-pair", vault.rules, 12, 12, "(TaskState.ReceivingAcceptance, TaskState.IssuingAcceptance)"),
      ...(after ? [range("previous-pair", vault.rules, 17, 17, "(TaskState.ReceivingAcceptance, TaskState.InProgress)", "base")] : []),
    ],
    claims: [
      claim("return-state", true, after
        ? "From ReceivingAcceptance, the rule allows a return to ReceivingReview and rejects a return to InProgress."
        : "From ReceivingAcceptance, the rule allows a return to InProgress.",
      ["rule-check", "return-pair"]),
      claim("role-gate", true, "The transition requires an allowed pair and permission to act in the current state. ReceivingAcceptance accepts an assigned ReceivingReviewer or ReceivingSupervisor.",
        ["authorize", "receiving-roles", "membership"]),
      claim("actor-guard", false, "Deleted tasks or actor ID zero fail the action gate.", ["actor-guard"]),
      claim("forward-state", false, "The forward destination IssuingAcceptance remains available at the rule level.", ["forward-pair"]),
      claim("enum-check", false, "The allowlist check requires both states to be defined.", ["rule-check"]),
      ...(after ? [claim("update", true, "The update replaces the InProgress return with ReceivingReview while the ReceivingAcceptance action gate still requires the receiving-side role.",
        ["previous-pair", "return-pair", "authorize", "receiving-roles"])] : []),
    ],
  };
}

function reservations(revision, scale) {
  const updated = revision !== "before";
  const compare = revision === "after";
  return {
    entrypoints: [entry(reservation.api, 4, "postReservation")],
    requiredChain: ["route", "policy-import", "quantity-gate", "limit", "record"],
    evidence: [
      range("route", reservation.api, 1, 5, "return reserve(sku, quantity, store)"),
      range("policy-import", reservation.booking, 1, 1, updated ? "../policy/quota" : "../policy/limit"),
      range("quantity-gate", reservation.booking, 4, 7, "quantity > maxQuantity()"),
      range("limit", updated ? reservation.afterPolicy : reservation.beforePolicy, 1, 3, updated ? "return 5;" : "return 3;"),
      range("record", reservation.booking, 8, 9, "store.recordReservation"),
      ...(updated ? [range("bulk", reservation.bulk, 1, 5, "export function postBulkReservation")] : []),
      ...(compare ? [range("previous-limit", reservation.beforePolicy, 1, 3, "return 3;", "base")] : []),
    ],
    decoys: [
      { ...range("preview-reserve", reservation.preview, 1, 3, "preview: true"), symbol: "reserve" },
      ...(scale ? [{
        ...range("shard-reserve", "src/00-scale/shard000/reserve00000.ts", 1, 1, "export function reserve"),
        symbol: "reserve",
      }] : []),
    ],
    claims: [
      claim("quantity-limit", true, updated
        ? "postReservation delegates to reserve, which accepts only integer quantities from 1 through 5 under the quota policy and returns 422 otherwise."
        : "postReservation delegates to reserve, which accepts only integer quantities from 1 through 3 under the limit policy and returns 422 otherwise.",
      ["route", "policy-import", "quantity-gate", "limit"]),
      claim("write", true, "A passing request calls the injected store's recordReservation with SKU and quantity, then returns 201.", ["record"]),
      ...(updated ? [claim("bulk-entry", false, "postBulkReservation is an additional entry point that delegates to the same reserve function.", ["bulk", "route"])] : []),
      ...(compare ? [claim("update", true, "The policy moved from limit.ts to quota.ts with an upper bound of 5 instead of 3; the new bulk entry shares the same behavior.",
        ["previous-limit", "policy-import", "limit", "bulk"])] : []),
    ],
  };
}

function approvals(after) {
  return {
    entrypoints: [entry(approval.api, 8, "approve")],
    requiredChain: ["endpoint", "policy-call", "state-role", "threshold", "save"],
    evidence: [
      range("endpoint", approval.api, 3, 8, "operation.run"),
      range("policy-call", approval.operation, 5, 7, "ApprovalPolicy.nextStatus"),
      range("save", approval.operation, 8, 9, "store.save(order.copy(status = next))"),
      range("state-role", approval.policy, 4, 6, "actor == Role.VIEWER"),
      range("threshold", approval.policy, 7, 8, after ? ">= 500" : ">= 1_000"),
      range("role-types", approval.order, 4, 5, "enum class Role"),
      ...(after ? [range("previous-threshold", approval.policy, 7, 7, ">= 1_000", "base")] : []),
    ],
    decoys: [{
      ...range("preview-policy", approval.preview, 7, 9, "Status = Status.APPROVED"),
      symbol: "ApprovalPolicy.nextStatus",
    }],
    claims: [
      claim("role-amount", true, after
        ? "An amount of 500 or more requires a supervisor. A reviewer can approve below 500 and a viewer cannot approve."
        : "An amount of 1,000 or more requires a supervisor. A reviewer can approve below 1,000 and a viewer cannot approve.",
      ["state-role", "threshold", "role-types"]),
      claim("state", true, "The policy allows approval only for PENDING orders.", ["state-role"]),
      claim("save", true, "The endpoint delegates to ApproveOrder, which returns false without saving if the policy rejects. On acceptance it saves an APPROVED copy and returns true.",
        ["endpoint", "policy-call", "threshold", "save"]),
      ...(after ? [claim("update", true, "The supervisor threshold drops from 1,000 to 500. A pending order of 750 can no longer be approved by a reviewer.",
        ["previous-threshold", "threshold", "state-role"])] : []),
    ],
  };
}

const reservationQuestion = "Trace reservation creation from its entry point to the write. Which quantities are accepted, what responses result, and which entry points share that policy?";

export const scenarios = [
  {
    id: "webinar-reminders", repository: "WebinarHub",
    question: "Trace a webinar reminder scan from the worker to the outbox. How do the configured offsets affect the messages queued per registration?",
    revisions: { before: reminders(false), after: reminders(true) },
  },
  {
    id: "vaulttask-return", repository: "VaultTasks",
    question: "Trace a return from ReceivingAcceptance. Which actors and target states are permitted, and how are both conditions enforced?",
    revisions: { before: acceptance(false), after: acceptance(true) },
  },
  {
    id: "typescript-reservation", repository: "TypeScript", question: reservationQuestion,
    revisions: { before: reservations("before"), after: reservations("after"), unrelated: reservations("unrelated") },
  },
  {
    id: "kotlin-approval", repository: "Kotlin",
    question: "Trace approval of an order from the entry point to the write. What happens for each state and role at the amount boundary?",
    revisions: { before: approvals(false), after: approvals(true) },
  },
  {
    id: "scale-reservation", repository: "Scale", question: reservationQuestion,
    revisions: { before: reservations("before", true), after: reservations("after", true) },
  },
];
