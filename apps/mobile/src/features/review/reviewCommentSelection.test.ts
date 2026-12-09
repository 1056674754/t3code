import {
  COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS,
  COMPOSER_CONTEXT_REVIEW_TEXT_MAX_CHARS,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { upgradeLegacyContextMessage } from "@t3tools/shared/composerContextLegacy";
import { isUserAuthoredReviewComment } from "@t3tools/shared/reviewCommentFormat";

import {
  formatReviewCommentContext,
  getReviewCommentSelection,
  reviewCommentSelectionScope,
  selectReviewCommentSelection,
  setReviewCommentTarget,
  parseReviewCommentMessageSegments,
  reviewCommentComposerDraft,
  parseReviewInlineComments,
  type ReviewCommentTarget,
} from "./reviewCommentSelection";

function makeTarget(): ReviewCommentTarget {
  return {
    sectionId: "section-1",
    sectionTitle: "Working tree",
    filePath: "apps/demo/src/main.ts",
    startIndex: 0,
    endIndex: 1,
    lines: [
      {
        kind: "line",
        id: "line-1",
        change: "delete",
        oldLineNumber: 7,
        newLineNumber: null,
        oldPosition: 7,
        newPosition: 7,
        content: "const retryLimit = 2;",
        additionTokenIndex: null,
        deletionTokenIndex: 0,
        comparison: null,
      },
      {
        kind: "line",
        id: "line-2",
        change: "add",
        oldLineNumber: null,
        newLineNumber: 7,
        oldPosition: 8,
        newPosition: 7,
        content: "const retryLimit = 4;",
        additionTokenIndex: 0,
        deletionTokenIndex: null,
        comparison: null,
      },
    ],
  };
}

describe("review comment serialization", () => {
  it("reads an added review comment after the composer upgrades it to a context chip", () => {
    const upgraded = reviewCommentComposerDraft(makeTarget(), "Please keep this configurable.");
    const comments = parseReviewInlineComments(upgraded.text, {
      version: 1,
      records: upgraded.records,
    });

    expect(comments).toEqual([
      {
        id: upgraded.records[0]!.contextId,
        sectionId: "section-1",
        sectionTitle: "Working tree",
        filePath: "apps/demo/src/main.ts",
        startIndex: 0,
        endIndex: 1,
        rangeLabel: "7",
        text: "Please keep this configurable.",
        diff: "@@ -7,1 +7,1 @@\n-const retryLimit = 2;\n+const retryLimit = 4;",
        fenceLanguage: "diff",
      },
    ]);
  });

  it("keeps legacy comments and counts a typed comment only while its chip is present", () => {
    const upgraded = upgradeLegacyContextMessage(
      formatReviewCommentContext(makeTarget(), "Typed comment"),
    );
    const context = { version: 1, records: upgraded.records } as const;
    const legacy = formatReviewCommentContext(makeTarget(), "Legacy comment");
    const comments = parseReviewInlineComments(
      `${legacy}\n${upgraded.text}\n${upgraded.text}`,
      context,
    );

    expect(comments.map((comment) => comment.text)).toEqual(["Legacy comment", "Typed comment"]);
    expect(parseReviewInlineComments(legacy, context).map((comment) => comment.text)).toEqual([
      "Legacy comment",
    ]);
    expect(parseReviewInlineComments("", context)).toEqual([]);
    expect(
      parseReviewInlineComments(upgraded.text.replace("/review-comment/", "/mention/"), context),
    ).toEqual([]);
  });

  it("splits chat text into review comment segments", () => {
    const serialized = `Before\n${formatReviewCommentContext(makeTarget(), "Please keep this configurable.")}\nAfter`;
    const segments = parseReviewCommentMessageSegments(serialized);

    expect(segments).toHaveLength(3);
    expect(segments[0]).toEqual(expect.objectContaining({ kind: "text", text: "Before\n" }));
    expect(segments[1]).toEqual(
      expect.objectContaining({
        kind: "review-comment",
        comment: expect.objectContaining({
          filePath: "apps/demo/src/main.ts",
          text: "Please keep this configurable.",
          diff: expect.stringContaining("+const retryLimit = 4;"),
        }),
      }),
    );
    expect(segments[2]).toEqual(expect.objectContaining({ kind: "text", text: "\nAfter" }));
  });

  it("parses source-language review comments created by the web file viewer", () => {
    const [segment] = parseReviewCommentMessageSegments(
      [
        '<review_comment sectionId="file:docs/plan.md" sectionTitle="File comment" filePath="docs/plan.md" startIndex="0" endIndex="1" rangeLabel="L1 to L2">',
        "Clarify this.",
        "```md",
        "# Plan",
        "- Step one",
        "```",
        "</review_comment>",
      ].join("\n"),
    );

    expect(segment).toEqual(
      expect.objectContaining({
        kind: "review-comment",
        comment: expect.objectContaining({
          filePath: "docs/plan.md",
          fenceLanguage: "md",
          diff: "# Plan\n- Step one",
        }),
      }),
    );
  });

  it("recognizes user-authored comments after local-record and legacy PR parsing", () => {
    const localDraft = reviewCommentComposerDraft(makeTarget(), "Keep $x^2$ literal");
    const prSelectionTarget: ReviewCommentTarget = {
      ...makeTarget(),
      sectionId: "pull-request:42",
      sectionTitle: "PR #42 review",
    };
    const [legacyPrSegment] = parseReviewCommentMessageSegments(
      formatReviewCommentContext(prSelectionTarget, "Keep $x^2$ literal"),
    );
    const [localComment] = parseReviewInlineComments(localDraft.text, {
      version: 1,
      records: localDraft.records,
    });
    expect(localComment).toBeDefined();
    expect(isUserAuthoredReviewComment(localComment!)).toBe(true);
    expect(legacyPrSegment?.kind).toBe("review-comment");
    if (legacyPrSegment?.kind === "review-comment") {
      expect(isUserAuthoredReviewComment(legacyPrSegment.comment)).toBe(true);
    }
  });

  it("formats multi-line file quotes with L-ranges, inferred fence language, and empty notes", () => {
    const fileTarget: ReviewCommentTarget = {
      sectionId: "file:src/config.ts",
      sectionTitle: "File comment",
      filePath: "src/config.ts",
      startIndex: 1,
      endIndex: 2,
      lines: [
        {
          kind: "line",
          id: "source-line:0",
          change: "context",
          oldLineNumber: 1,
          newLineNumber: 1,
          oldPosition: 1,
          newPosition: 1,
          content: "const a = 1;",
          additionTokenIndex: null,
          deletionTokenIndex: null,
          comparison: null,
        },
        {
          kind: "line",
          id: "source-line:1",
          change: "context",
          oldLineNumber: 2,
          newLineNumber: 2,
          oldPosition: 2,
          newPosition: 2,
          content: "const b = 2;",
          additionTokenIndex: null,
          deletionTokenIndex: null,
          comparison: null,
        },
        {
          kind: "line",
          id: "source-line:2",
          change: "context",
          oldLineNumber: 3,
          newLineNumber: 3,
          oldPosition: 3,
          newPosition: 3,
          content: "const c = 3;",
          additionTokenIndex: null,
          deletionTokenIndex: null,
          comparison: null,
        },
      ],
    };

    const quoteDraft = reviewCommentComposerDraft(fileTarget, "");
    expect(quoteDraft.records[0]).toMatchObject({
      kind: "review-comment",
      sectionId: "file:src/config.ts",
      sectionTitle: "File excerpt",
      rangeLabel: "L2 to L3",
      text: "",
      fenceLanguage: "ts",
      diff: "const b = 2;\nconst c = 3;",
    });

    const commentedDraft = reviewCommentComposerDraft(fileTarget, "Explain this block");
    expect(commentedDraft.records[0]).toMatchObject({
      kind: "review-comment",
      sectionId: "file:src/config.ts",
      sectionTitle: "File comment",
      rangeLabel: "L2 to L3",
      text: "Explain this block",
      fenceLanguage: "ts",
      diff: "const b = 2;\nconst c = 3;",
    });
  });

  it("clamps >32 KB excerpts, >16 KB notes, and >255-char sectionIds to schema bounds instead of emitting raw XML", () => {
    const deepPath = `${"nested/".repeat(45)}large.ts`;
    const hugeTarget: ReviewCommentTarget = {
      sectionId: `file:${deepPath}`,
      sectionTitle: "File comment",
      filePath: deepPath,
      startIndex: 0,
      endIndex: 0,
      lines: [
        {
          kind: "line",
          id: "source-line:0",
          change: "context",
          oldLineNumber: 1,
          newLineNumber: 1,
          oldPosition: 1,
          newPosition: 1,
          content: "x".repeat(COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS + 4_000),
          additionTokenIndex: null,
          deletionTokenIndex: null,
          comparison: null,
        },
      ],
    };

    const quoteDraft = reviewCommentComposerDraft(hugeTarget, "");
    expect(quoteDraft.text).not.toContain("<review_comment");
    expect(quoteDraft.records).toHaveLength(1);
    const quoteRecord = quoteDraft.records[0]!;
    expect(quoteRecord.kind).toBe("review-comment");
    if (quoteRecord.kind === "review-comment" && !("payload" in quoteRecord)) {
      expect(quoteRecord.sectionId.startsWith("file:")).toBe(true);
      expect(quoteRecord.sectionId.length).toBeLessThanOrEqual(255);
      expect(quoteRecord.filePath).toBe(deepPath);
      expect(quoteRecord.sectionTitle).toBe("File excerpt");
      expect(quoteRecord.diff.length).toBeLessThanOrEqual(COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS);
      expect(quoteRecord.diff.endsWith("… truncated …")).toBe(true);
    }

    const longCommentDraft = reviewCommentComposerDraft(
      hugeTarget,
      "n".repeat(COMPOSER_CONTEXT_REVIEW_TEXT_MAX_CHARS + 1_000),
    );
    expect(longCommentDraft.text).not.toContain("<review_comment");
    expect(longCommentDraft.records).toHaveLength(1);
    const commentRecord = longCommentDraft.records[0]!;
    if (commentRecord.kind === "review-comment" && !("payload" in commentRecord)) {
      expect(commentRecord.text.length).toBeLessThanOrEqual(COMPOSER_CONTEXT_REVIEW_TEXT_MAX_CHARS);
      expect(commentRecord.sectionTitle).toBe("File comment");
    }
  });
});

describe("review comment selection store", () => {
  const changes = { id: "git:branch-range", content: "hash-1" };
  const scope = reviewCommentSelectionScope(1, "env:thread", changes)!;
  const otherScope = reviewCommentSelectionScope(1, "env:thread", {
    id: "turn:2",
    content: "diff",
  })!;
  const target = makeTarget();

  it("reads as empty from another thread or section", () => {
    setReviewCommentTarget(scope, target);

    expect(selectReviewCommentSelection(getReviewCommentSelection(), scope).target).toBe(target);
    expect(selectReviewCommentSelection(getReviewCommentSelection(), otherScope).target).toBeNull();
    expect(selectReviewCommentSelection(getReviewCommentSelection(), null).target).toBeNull();
  });
});
