/// <reference lib="webworker" />

import "@t3tools/client-runtime/highlighting-extensions";
import "../../lib/readableSyntaxTheme";

import {
  getResolvedOrResolveTheme,
  getSharedHighlighter,
  hasResolvedThemes,
  registerCustomTheme,
  renderTokenLines,
  resolveTheme,
  type DiffsHighlighter,
  type HighlighterTypes,
  type SupportedLanguages,
  type ThemedToken,
  type TokensResult,
} from "@pierre/diffs";

import { resolveHighlightRootStyle } from "../../lib/incrementalHighlighting";
import { wordsHast } from "../../markdown/wordsHast";
import { splitMarkdownBlocks } from "./markdownStreamBlocks";
import {
  diffProjectedBlocks,
  type MarkdownProjectedBlock,
  type MarkdownWorkerRequest,
  type MarkdownWorkerResponse,
  type WorkerSyntaxTheme,
} from "./markdownWorkerProtocol";

const WORKER_PREFERRED_HIGHLIGHTER: HighlighterTypes = "highlights";
const WORKER_DEFAULT_THEMES = ["t3-light", "pierre-dark"] as const;

interface StoredProjection {
  readonly optionsKey: string;
  readonly blocks: MarkdownProjectedBlock[];
}

interface StoredHighlightStream {
  readonly language: string;
  readonly themeName: string;
  previous: string;
  rootStyle: string | undefined;
  tokenizer: ReturnType<DiffsHighlighter["createStreamTokenizer"]> | undefined;
}

const projections = new Map<string, StoredProjection>();
const highlightStreams = new Map<string, StoredHighlightStream>();
const highlightGenerations = new Map<string, number>();
const highlighterPromises = new Map<string, Promise<DiffsHighlighter>>();
const registeredThemes = new Set<string>(WORKER_DEFAULT_THEMES);

function post(response: MarkdownWorkerResponse) {
  self.postMessage(response, { transfer: [] });
}

function disposeHighlightStream(key: string) {
  highlightGenerations.set(key, (highlightGenerations.get(key) ?? 0) + 1);
  const stream = highlightStreams.get(key);
  if (stream) {
    stream.tokenizer?.dispose();
    highlightStreams.delete(key);
  }
}

async function ensureWorkerTheme(themeName: string, customTheme?: WorkerSyntaxTheme) {
  if (!customTheme) return;
  if (!registeredThemes.has(customTheme.name)) {
    registeredThemes.add(customTheme.name);
    registerCustomTheme(
      customTheme.name,
      async () => {
        const base = await getResolvedOrResolveTheme(customTheme.baseTheme, "highlights");
        if (!base.zed) throw new Error(`${customTheme.baseTheme} has no Highlights palette`);
        const foreground = customTheme.syntax.foreground?.color;
        return {
          ...base.zed,
          name: customTheme.name,
          style: {
            ...base.zed.style,
            ...(foreground ? { "editor.foreground": foreground } : {}),
            syntax: customTheme.syntax,
          },
        };
      },
      "zed",
    );
  }
  if (!hasResolvedThemes([themeName], "highlights")) {
    await resolveTheme(themeName, "highlights");
  }
}

function getWorkerHighlighter(language: string, themeName: string): Promise<DiffsHighlighter> {
  const cacheKey = `${language}\u0000${themeName}`;
  const cached = highlighterPromises.get(cacheKey);
  if (cached) return cached;

  const themes = WORKER_DEFAULT_THEMES.includes(themeName as (typeof WORKER_DEFAULT_THEMES)[number])
    ? [...WORKER_DEFAULT_THEMES]
    : [...WORKER_DEFAULT_THEMES, themeName];

  const promise = getSharedHighlighter({
    themes,
    langs: [language as SupportedLanguages],
    preferredHighlighter: WORKER_PREFERRED_HIGHLIGHTER,
  }).catch((error) => {
    highlighterPromises.delete(cacheKey);
    if (language === "text") {
      throw error;
    }
    return getWorkerHighlighter("text", themeName);
  });
  highlighterPromises.set(cacheKey, promise);
  return promise;
}

function handleProject(request: Extract<MarkdownWorkerRequest, { type: "project" }>) {
  try {
    const sources = request.splitBlocks
      ? (splitMarkdownBlocks(request.text) ?? [request.text])
      : [request.text];
    const previous = projections.get(request.key);
    const sameOptions = previous?.optionsKey === request.optionsKey;
    const from = sameOptions ? diffProjectedBlocks(previous.blocks, sources) : 0;

    const changed: MarkdownProjectedBlock[] = [];
    for (let index = from; index < sources.length; index += 1) {
      const source = sources[index]!;
      changed.push({
        source,
        tree: wordsHast(source, request.options),
      });
    }

    const nextBlocks =
      from === 0 || !sameOptions ? changed : [...previous.blocks.slice(0, from), ...changed];

    projections.set(request.key, {
      optionsKey: request.optionsKey,
      blocks: nextBlocks,
    });

    post({
      type: "project",
      id: request.id,
      key: request.key,
      optionsKey: request.optionsKey,
      from,
      blocks: changed,
    });
  } catch (error) {
    projections.delete(request.key);
    post({
      type: "error",
      id: request.id,
      key: request.key,
      target: "project",
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

function fullHighlightLines(
  highlighter: DiffsHighlighter,
  code: string,
  language: string,
  themeName: string,
): { rootStyle: string | undefined; lines: ReturnType<typeof renderTokenLines> } {
  let result: TokensResult;
  try {
    result = highlighter.codeToTokens(code, { lang: language, theme: themeName });
  } catch {
    result = highlighter.codeToTokens(code, { lang: "text", theme: themeName });
  }
  return {
    rootStyle: resolveHighlightRootStyle(result),
    lines: renderTokenLines(result.tokens, {}),
  };
}

async function handleHighlight(request: Extract<MarkdownWorkerRequest, { type: "highlight" }>) {
  const generation = highlightGenerations.get(request.key) ?? 0;
  try {
    await ensureWorkerTheme(request.themeName, request.customTheme);
    const highlighter = await getWorkerHighlighter(request.language, request.themeName);
    if ((highlightGenerations.get(request.key) ?? 0) !== generation) {
      return;
    }

    if (!request.incremental) {
      disposeHighlightStream(request.key);
      let html: string;
      try {
        html = highlighter.codeToHtml(request.code, {
          lang: request.language,
          theme: request.themeName,
        });
      } catch {
        html = highlighter.codeToHtml(request.code, {
          lang: "text",
          theme: request.themeName,
        });
      }
      post({
        type: "highlight-html",
        id: request.id,
        key: request.key,
        html,
      });
      return;
    }

    if (request.language === "ansi" || request.code.includes("\r")) {
      const prevStream = highlightStreams.get(request.key);
      if (prevStream) {
        prevStream.tokenizer?.dispose();
        highlightStreams.delete(request.key);
      }
      const full = fullHighlightLines(
        highlighter,
        request.code,
        request.language,
        request.themeName,
      );
      post({
        type: "highlight-incremental",
        id: request.id,
        key: request.key,
        reset: true,
        rootStyle: full.rootStyle,
        stableLines: full.lines,
        unstableLines: [],
      });
      return;
    }

    const existing = highlightStreams.get(request.key);
    const needsReset =
      !existing ||
      existing.language !== request.language ||
      existing.themeName !== request.themeName ||
      !request.code.startsWith(existing.previous);

    if (needsReset && existing) {
      existing.tokenizer?.dispose();
      highlightStreams.delete(request.key);
    }

    let stream = needsReset ? undefined : existing;
    if (!stream) {
      let shell: TokensResult;
      let tokenizer: ReturnType<DiffsHighlighter["createStreamTokenizer"]>;
      try {
        const options = { lang: request.language, theme: request.themeName };
        shell = highlighter.codeToTokens("", options);
        tokenizer = highlighter.createStreamTokenizer(options);
      } catch {
        const fallbackOptions = { lang: "text", theme: request.themeName };
        shell = highlighter.codeToTokens("", fallbackOptions);
        tokenizer = highlighter.createStreamTokenizer(fallbackOptions);
      }
      stream = {
        language: request.language,
        themeName: request.themeName,
        previous: "",
        rootStyle: resolveHighlightRootStyle(shell),
        tokenizer,
      };
      highlightStreams.set(request.key, stream);
    }

    const delta = request.code.slice(stream.previous.length);
    const update = stream.tokenizer!.enqueue(delta);
    if (update instanceof Promise) {
      stream.tokenizer?.dispose();
      highlightStreams.delete(request.key);
      void update.catch(() => {});
      const full = fullHighlightLines(
        highlighter,
        request.code,
        request.language,
        request.themeName,
      );
      post({
        type: "highlight-incremental",
        id: request.id,
        key: request.key,
        reset: true,
        rootStyle: full.rootStyle,
        stableLines: full.lines,
        unstableLines: [],
      });
      return;
    }

    stream.previous = request.code;
    const stableLines: ReturnType<typeof renderTokenLines> = [];
    let currentLine: ThemedToken[] = [];
    for (const token of update.stable) {
      if (token.content === "\n") {
        stableLines.push(...renderTokenLines([currentLine], {}));
        currentLine = [];
      } else {
        currentLine.push(token);
      }
    }
    const unstableLines = renderTokenLines([update.unstable], {});

    post({
      type: "highlight-incremental",
      id: request.id,
      key: request.key,
      reset: needsReset,
      rootStyle: stream.rootStyle,
      stableLines,
      unstableLines,
    });
  } catch (error) {
    post({
      type: "error",
      id: request.id,
      key: request.key,
      target: "highlight",
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

self.onmessage = (event: MessageEvent<MarkdownWorkerRequest>) => {
  const message = event.data;
  if (message.type === "dispose") {
    if (message.target === "project") {
      projections.delete(message.key);
    } else {
      disposeHighlightStream(message.key);
    }
    return;
  }
  if (message.type === "project") {
    handleProject(message);
    return;
  }
  void handleHighlight(message);
};
