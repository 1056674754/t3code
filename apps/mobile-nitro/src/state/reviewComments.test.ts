import {
  COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS,
  COMPOSER_CONTEXT_REVIEW_TEXT_MAX_CHARS,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import type { ReviewCommentTarget } from "@t3tools/shared/reviewCommentFormat";
import { AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

vi.mock("../platform/native.ts", () => ({
  randomUUID: () => "00000000-0000-4000-8000-000000000000",
}));
vi.mock("./registry.ts", () => ({ appAtomRegistry: AtomRegistry.make() }));

const { appAtomRegistry } = await import("./registry.ts");
const { addReviewComment, pendingReviewCommentsAtom } = await import("./reviewComments.ts");

const target: ReviewCommentTarget = {
  sectionId: "git:working-tree",
  sectionTitle: "Working tree",
  filePath: "src/main.ts",
  startIndex: 0,
  endIndex: 0,
  lines: [
    {
      change: "add",
      oldLineNumber: null,
      newLineNumber: 7,
      oldPosition: 7,
      newPosition: 7,
      content: "const retryLimit = 4;",
    },
  ],
};

it.each([
  ["a closing tag", "Keep </review_comment> literal"],
  ["an unclosed three-backtick fence", "Try\n```ts\nconst a = 1;"],
])("keeps a note with %s and the quoted diff", (_, comment) => {
  const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make(comment) };

  expect(addReviewComment(ref, target, comment)).toBe(true);
  expect(appAtomRegistry.get(pendingReviewCommentsAtom(ref))[0]?.record).toMatchObject({
    text: comment,
    diff: "@@ -6,0 +7,1 @@\n+const retryLimit = 4;",
  });
});

it("adds zero-note and commented multi-line file excerpts with inferred language and raw lines", () => {
  const fileTarget: ReviewCommentTarget = {
    sectionId: "file:src/main.ts",
    sectionTitle: "File comment",
    filePath: "src/main.ts",
    startIndex: 0,
    endIndex: 1,
    lines: [
      {
        change: "context",
        oldLineNumber: 1,
        newLineNumber: 1,
        oldPosition: 1,
        newPosition: 1,
        content: "const first = 1;",
      },
      {
        change: "context",
        oldLineNumber: 2,
        newLineNumber: 2,
        oldPosition: 2,
        newPosition: 2,
        content: "const second = 2;",
      },
    ],
  };
  const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("file-quote") };

  expect(addReviewComment(ref, fileTarget, "")).toBe(true);
  expect(addReviewComment(ref, fileTarget, "Check this")).toBe(true);
  const records = appAtomRegistry.get(pendingReviewCommentsAtom(ref)).map((item) => item.record);
  expect(records[0]).toMatchObject({
    sectionTitle: "File excerpt",
    rangeLabel: "L1 to L2",
    text: "",
    fenceLanguage: "ts",
    diff: "const first = 1;\nconst second = 2;",
  });
  expect(records[1]).toMatchObject({
    sectionTitle: "File comment",
    rangeLabel: "L1 to L2",
    text: "Check this",
    fenceLanguage: "ts",
    diff: "const first = 1;\nconst second = 2;",
  });
});

it("clamps >32 KB file quotes, >16 KB notes, and >255-char sectionIds without rejecting the draft", () => {
  const deepPath = `${"nested/".repeat(45)}large.ts`;
  const hugeTarget: ReviewCommentTarget = {
    sectionId: `file:${deepPath}`,
    sectionTitle: "File comment",
    filePath: deepPath,
    startIndex: 0,
    endIndex: 0,
    lines: [
      {
        change: "context",
        oldLineNumber: 1,
        newLineNumber: 1,
        oldPosition: 1,
        newPosition: 1,
        content: "x".repeat(COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS + 4_000),
      },
    ],
  };
  const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("huge-quote") };

  expect(addReviewComment(ref, hugeTarget, "")).toBe(true);
  expect(
    addReviewComment(ref, hugeTarget, "n".repeat(COMPOSER_CONTEXT_REVIEW_TEXT_MAX_CHARS + 1_000)),
  ).toBe(true);
  const records = appAtomRegistry.get(pendingReviewCommentsAtom(ref)).map((item) => item.record);
  expect(records).toHaveLength(2);
  expect(records[0]!.sectionId.startsWith("file:")).toBe(true);
  expect(records[0]!.sectionId.length).toBeLessThanOrEqual(255);
  expect(records[0]!.filePath).toBe(deepPath);
  expect(records[0]!.sectionTitle).toBe("File excerpt");
  expect(records[0]!.diff.length).toBeLessThanOrEqual(COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS);
  expect(records[0]!.diff.endsWith("… truncated …")).toBe(true);
  expect(records[1]!.sectionTitle).toBe("File comment");
  expect(records[1]!.text.length).toBeLessThanOrEqual(COMPOSER_CONTEXT_REVIEW_TEXT_MAX_CHARS);
});
