import assert from "node:assert/strict";
import { test } from "node:test";
import { CommitSha, DocumentKey, ProjectId, RevisionId } from "@project-memory/contracts/ids";
import { documentationProfile } from "@project-memory/contracts/repository-analysis";
import type { AnalysisCandidate, AnalysisInput, DocumentationStepInput } from "@project-memory/contracts/repository-analysis";
import { assembleDocumentationCandidate, planDocumentationSteps, verifyDocumentationStep } from "../src/ci/DocumentationSteps.ts";

const profileVersion = "hermes-documentation-workflows.v2";
const { title, key } = documentationProfile(profileVersion)!;
const baseSha = CommitSha.parse("c1b8a0d80ff152726ff9d68d988216d7da015b6f");
const headSha = CommitSha.parse("10f6a7dc312fb28a6d13b36f861ae43edeb1a7c1");
const otherSha = CommitSha.parse("f".repeat(40));
const projectId = ProjectId.parse("ac56777f-cb25-4878-b953-43bc39f1ac9c");
const revisionId = RevisionId.parse("217b6d7f-7d59-40b5-b74e-fa8dd6dff3cb");
const vault = "src/VaultTasks.Domain/Tasks";
const rules = `${vault}/TaskTransitionRules.cs`;
const auth = `${vault}/TaskAuthorizationPolicy.cs`;
const returnBefore = "            (TaskState.ReceivingAcceptance, TaskState.InProgress),";
const returnAfter = "            (TaskState.ReceivingAcceptance, TaskState.ReceivingReview),";
const forward = "            (TaskState.ReceivingAcceptance, TaskState.IssuingAcceptance),";
const membership = "        IsDefined(from) && IsDefined(to) && Allowed.Contains((from, to));";
const receivingRole = "                HasAnyRole(task, actorEmployeeId, TaskParticipantRole.ReceivingReviewer, TaskParticipantRole.ReceivingSupervisor),";
const transitionCheck = "        TaskTransitionRules.CanTransition(task.State, targetState) && CanAct(task, actorEmployeeId);";

type Fragment = NonNullable<AnalysisInput["research"]>["fragments"][number];
const fragment = (path: string, startLine: number, block: string): Fragment => ({
  category: "source", path, startLine, lines: block.split("\n"),
});

function vaultInput(mode: AnalysisInput["mode"]): AnalysisInput {
  const prior = mode === "refresh" ? revisionId : null;
  const returnLine = mode === "refresh" ? returnAfter : returnBefore;
  return {
    profileVersion, mode, projectId, commitSha: mode === "refresh" ? headSha : baseSha, files: [],
    targets: [{ key, kind: "documentation", expectedRevisionId: prior, changedPaths: [rules], removedPaths: [] }],
    research: {
      limited: false,
      fragments: [
        fragment("src/Generated.cs", 1, "// комментарий\n".repeat(30) + "let pad = '" + "я".repeat(750) + "';"),
        fragment(auth, 15, `    public static bool CanAct(TaskAggregate task, long actorEmployeeId)
    {
        ArgumentNullException.ThrowIfNull(task);

        if (task.IsDeleted || actorEmployeeId == 0)
        {
            return false;
        }

        if (task.State is TaskState.Draft or TaskState.IssuingRejected)
        {
            return task.CreatedByEmployeeId == actorEmployeeId;
        }

        return task.State switch
        {
            TaskState.IssuingReview or TaskState.IssuingAcceptance =>
                HasAnyRole(task, actorEmployeeId, TaskParticipantRole.IssuingReviewer, TaskParticipantRole.IssuingSupervisor),`),
        fragment(auth, 33, `            TaskState.ReceivingReview or TaskState.ReceivingAcceptance =>
${receivingRole}
            TaskState.InProgress => task.Participants.Any(
                participant => participant.EmployeeId == actorEmployeeId
                    && participant.Role == TaskParticipantRole.Executor
                    && !participant.IsCompleted),
            TaskState.Completed => false,
            _ => false
        };
    }

    public static bool CanTransition(TaskAggregate task, long actorEmployeeId, TaskState targetState) =>
${transitionCheck}

    public static void EnsureCanTransition(TaskAggregate task, long actorEmployeeId, TaskState targetState)
    {
        TaskTransitionRules.EnsureAllowed(task.State, targetState);

        if (!CanAct(task, actorEmployeeId))
        {
            throw new TaskAuthorizationException(task.Id, task.State, actorEmployeeId);
        }
    }`),
        fragment(rules, 8, `            (TaskState.Draft, TaskState.IssuingReview),
            (TaskState.IssuingReview, TaskState.ReceivingReview),
            (TaskState.ReceivingReview, TaskState.InProgress),
            (TaskState.InProgress, TaskState.ReceivingAcceptance),
${forward}
            (TaskState.IssuingAcceptance, TaskState.Completed),
            (TaskState.IssuingReview, TaskState.IssuingRejected),
            (TaskState.IssuingRejected, TaskState.IssuingReview),
            (TaskState.ReceivingReview, TaskState.IssuingReview),
${returnLine}
            (TaskState.IssuingAcceptance, TaskState.ReceivingAcceptance)
        };

    public static bool CanTransition(TaskState from, TaskState to) =>
${membership}`),
      ],
      comparisons: mode === "refresh" ? [
        { key: DocumentKey.parse("other"), baseSha: otherSha, limited: false,
          changes: [{ path: rules, side: "base", line: 17, text: "unrelated revision" }] },
        { key, baseSha, limited: false, changes: [
          { path: rules, side: "head", line: 17, text: returnAfter },
          { path: rules, side: "base", line: 17, text: returnBefore },
        ] },
      ] : [],
    },
  };
}

function contains(step: DocumentationStepInput, path: string, number: number, text: string) {
  return step.passages.some(({ path: actualPath, startLine, lines }) => actualPath === path && lines[number - startLine] === text);
}

function assertCompact(steps: DocumentationStepInput[], input: AnalysisInput) {
  for (const { goal, passages } of steps) {
    assert.ok(passages.length <= 4);
    assert.ok(passages.reduce((sum, { lines }) => sum + Buffer.byteLength(lines.join("\n")), 0) <= 1_200);
    for (const passage of passages) {
      assert.ok(passage.startLine > 0 && passage.lines.length > 0 && passage.lines.length <= 8);
      if (goal === "change") continue;
      assert.equal(passage.commitSha, undefined);
      for (const [offset, line] of passage.lines.entries()) {
        assert.ok(input.research?.fragments.some(({ path, startLine, lines }) =>
          path === passage.path && lines[passage.startLine + offset - startLine] === line));
      }
    }
  }
}

test("bootstrap ranks the late VaultTasks rule and receiving-side authorization into separate small passages", () => {
  const input = vaultInput("bootstrap");
  const steps = planDocumentationSteps(input);
  assert.deepEqual(planDocumentationSteps(input), steps);
  assert.deepEqual(steps.map(({ goal }) => goal), ["behavior", "dependencies"]);
  const [behavior, dependencies] = steps;
  assert.ok(contains(behavior, rules, 12, forward));
  assert.ok(contains(behavior, rules, 17, returnBefore));
  assert.ok(contains(behavior, rules, 22, membership));
  assert.ok(contains(dependencies, auth, 34, receivingRole));
  assert.ok(contains(dependencies, auth, 45, transitionCheck));
  assert.ok(steps.every(({ limited }) => limited));
  assertCompact(steps, input);
});

test("scenario symbols favor the exact role-switch branch over earlier authorization and longer symbol names", () => {
  const input = vaultInput("bootstrap");
  input.research!.fragments.unshift(
    fragment(auth, 5, `    public static bool CanView(TaskAggregate task, long actorEmployeeId)
    {
        return CanAct(task, actorEmployeeId) && task.CreatedByEmployeeId == actorEmployeeId;
    }`),
    fragment("src/PreviewAuthorizationPolicy.cs", 21, Array.from({ length: 10 }, (_, index) =>
      `        if (task.State is TaskState.ReceivingAcceptancePreview) return Authorize(actor, preview${index});`).join("\n")),
  );
  const hints = [rules, "TaskAuthorizationPolicy.cs"];
  const baseline = planDocumentationSteps(input);
  assert.deepEqual(planDocumentationSteps(input, hints), baseline);
  const steps = planDocumentationSteps(input, [...hints, "TaskState.ReceivingAcceptance", "TaskAuthorizationPolicy::CanTransition"]);
  const [behavior, dependencies] = steps;
  assert.ok(contains(behavior, rules, 17, returnBefore));
  assert.ok(contains(dependencies, auth, 33, "            TaskState.ReceivingReview or TaskState.ReceivingAcceptance =>"),
    JSON.stringify(steps.map(({ goal, passages }) => ({ goal, passages: passages.map(({ path, startLine, lines }) =>
      [path, startLine, lines.length]) }))));
  assert.ok(contains(dependencies, auth, 34, receivingRole));
  assert.ok(contains(dependencies, auth, 45, transitionCheck));
  assert.ok(!dependencies.passages[0].path.includes("Preview"));
  assertCompact(steps, input);
});

test("refresh compares exact before and after ranges from the target's comparison first", () => {
  const input = vaultInput("refresh");
  const steps = planDocumentationSteps(input);
  assert.deepEqual(steps.map(({ goal }) => goal), ["change", "behavior", "dependencies"]);
  const [change, behavior, dependencies] = steps;
  assert.deepEqual(change.passages, [
    { path: rules, startLine: 17, lines: [returnBefore], commitSha: baseSha },
    { path: rules, startLine: 17, lines: [returnAfter] },
  ]);
  assert.equal(change.limited, false);
  assert.ok(contains(behavior, rules, 17, returnAfter));
  assert.ok(contains(dependencies, auth, 34, receivingRole));
  assertCompact(steps, input);
});

test("the planner keeps diff gaps and oversized lines outside passages and flags unavailable coverage", () => {
  const input = vaultInput("refresh");
  const comparison = input.research!.comparisons.find((item) => item.key === key)!;
  comparison.changes = [
    { path: rules, side: "head", line: 17, text: returnAfter },
    { path: rules, side: "head", line: 18, text: "я".repeat(700) },
    { path: rules, side: "head", line: 20, text: "        return true;" },
  ];
  const [change] = planDocumentationSteps(input);
  assert.deepEqual(change.passages, [
    { path: rules, startLine: 17, lines: [returnAfter] },
    { path: rules, startLine: 20, lines: ["        return true;"] },
  ]);
  assert.equal(change.limited, true);

  const longBefore = "я".repeat(450);
  comparison.changes = [{ path: rules, side: "base", line: 17, text: longBefore },
    { path: rules, side: "head", line: 17, text: returnAfter }];
  const [uneven] = planDocumentationSteps(input);
  assert.deepEqual(uneven.passages, [
    { path: rules, startLine: 17, lines: [longBefore], commitSha: baseSha },
    { path: rules, startLine: 17, lines: [returnAfter] },
  ]);
  assert.equal(uneven.limited, false);

  input.research = undefined;
  const steps = planDocumentationSteps(input);
  assert.deepEqual(steps.map(({ goal }) => goal), ["behavior", "dependencies"]);
  assert.ok(steps.every(({ limited, passages }) => limited && passages.length === 0));
});

const quotePassage = ({ path, startLine, lines, commitSha }: DocumentationStepInput["passages"][number]) => ({
  path, start: startLine, end: startLine + lines.length - 1, quote: lines.join("\n"),
  ...(commitSha ? { commitSha } : {}),
});

function reply(target: AnalysisInput["targets"][number], evidence: AnalysisCandidate["evidence"], markdown = "- Found a rule."): AnalysisCandidate {
  return { key: target.key, kind: target.kind, expectedRevisionId: target.expectedRevisionId, purpose: "proposal", markdown, evidence };
}

test("verification accepts whole authorized passages and rejects changed provenance or targets", () => {
  const input = vaultInput("refresh");
  const [change, behavior] = planDocumentationSteps(input);
  const [target] = input.targets;
  const [base, head] = change.passages.map(quotePassage);
  const candidate = reply(target, [base, head]);
  assert.equal(verifyDocumentationStep(target, change, candidate), true);
  assert.equal(verifyDocumentationStep(target, behavior, candidate), false);
  for (const evidence of [
    { ...base, quote: base.quote.trim() },
    { ...base, start: base.start + 1, end: base.end + 1 },
    { ...base, commitSha: otherSha },
    { ...base, commitSha: undefined },
    { ...head, commitSha: baseSha },
    { ...head, path: auth },
  ]) {
    assert.equal(verifyDocumentationStep(target, change, { ...candidate, evidence: [evidence] }), false);
  }
  const full = quotePassage(behavior.passages[0]);
  const prefix = { ...full, end: full.start, quote: full.quote.split("\n")[0] };
  assert.equal(verifyDocumentationStep(target, behavior, reply(target, [full])), true);
  assert.equal(verifyDocumentationStep(target, behavior, reply(target, [prefix])), false);
  assert.equal(verifyDocumentationStep(target, change, { ...candidate, expectedRevisionId: null }), false);
  assert.equal(verifyDocumentationStep(target, change, { ...candidate, key: DocumentKey.parse("other") }), false);
  assert.equal(verifyDocumentationStep(target, change, { ...candidate, kind: "architecture" }), false);
  assert.equal(verifyDocumentationStep(target, change, { ...candidate, purpose: "fact" }), false);
});

test("assembly keeps one title, deduplicates citations, and preserves gap-only stages", () => {
  const input = vaultInput("refresh");
  const [target] = input.targets;
  const [change, behavior, dependencies] = planDocumentationSteps(input);
  const [base, head] = change.passages.map(quotePassage);
  const gap = { input: dependencies, candidate: reply(target, [], "- Conditions need additional evidence.") };
  const assembled = assembleDocumentationCandidate(target, title, [
    { input: change, candidate: reply(target, [base, head, head], "- The return state changed.") },
    { input: behavior, candidate: reply(target, behavior.passages.map(quotePassage)) },
    gap,
  ]);
  assert.deepEqual(assembled?.evidence, [base, head, ...behavior.passages.map(quotePassage)]);
  assert.deepEqual(assembled?.markdown.match(/^# .+$/gmu), [`# ${title}`]);
  assert.match(assembled?.markdown ?? "", /## Изменения[\s\S]+## Поведение и правила[\s\S]+## Связанные условия и последствия/u);
  assert.match(assembled?.markdown ?? "", /Conditions need additional evidence\./u);
  assert.match(assembled?.markdown ?? "", /Охват ограничен/u);
  assert.equal(assembleDocumentationCandidate(target, title, [gap]), undefined);
  assert.equal(assembleDocumentationCandidate(target, title, [
    { input: change, candidate: reply(target, [{ ...head, quote: "fabricated" }]) },
  ]), undefined);
});

test("assembly checks the combined evidence and Markdown limits", () => {
  const input = vaultInput("bootstrap");
  const [target] = input.targets;
  const [behavior, dependencies] = planDocumentationSteps(input);
  const many = Array.from({ length: 12 }, (_, index) => ({ path: rules, startLine: index + 500, lines: ["statement"] }));
  assert.equal(assembleDocumentationCandidate(target, title, [
    { input: { ...behavior, passages: many }, candidate: reply(target, many.map(quotePassage)) },
    { input: dependencies, candidate: reply(target, [quotePassage(dependencies.passages[0])]) },
  ]), undefined);
  assert.equal(assembleDocumentationCandidate(target, title, [
    { input: behavior, candidate: reply(target, [quotePassage(behavior.passages[0])], "a".repeat(60_000)) },
  ]), undefined);
});
