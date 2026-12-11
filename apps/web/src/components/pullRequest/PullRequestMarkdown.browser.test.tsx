import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { type AssetResource, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import type { MarkdownExtensions } from "~/markdown/wordsHast";
import { useRightPanelStore } from "~/rightPanelStore";
import { PullRequestMarkdown, PullRequestMarkdownContext } from "./PullRequestMarkdown";

const requested = vi.hoisted(() => [] as Array<AssetResource | null>);
vi.mock(import("~/assets/assetUrls"), async (original) => ({
  ...(await original()),
  useAssetUrlState: (_environmentId, resource) => {
    requested.push(resource);
    return { _tag: "Loading" };
  },
}));

function setup() {
  requested.length = 0;
}

async function renderBody(
  host: string,
  options: {
    lineBreaks?: boolean;
    repository?: string;
    text?: string;
    threadRef?: ReturnType<typeof scopeThreadRef>;
    extensions?: MarkdownExtensions;
  } = {},
) {
  const {
    repository = null,
    text = "first line\nsecond line",
    threadRef,
    extensions = {},
    ...props
  } = options;
  const context = {
    extensions,
    lineBreaks: sourceControlClients.get(host).hardLineBreaks ?? false,
    threadRef: null,
    repository,
  };
  return render(
    <PullRequestMarkdownContext value={context}>
      <PullRequestMarkdown
        text={text}
        cwd="/repo"
        environmentId={EnvironmentId.make("local")}
        {...(threadRef ? { threadRef } : {})}
        {...props}
      />
    </PullRequestMarkdownContext>,
  );
}

it.each(["github"])("%s breaks a single newline", async (host) => {
  await using screen = await renderBody(host);
  await expect.element(screen.getByText(/first line/)).toBeInTheDocument();
  expect(screen.container.querySelectorAll("p br")).toHaveLength(1);
});

it.each(["gitlab"])("%s joins a single newline", async (host) => {
  await using screen = await renderBody(host);
  await expect.element(screen.getByText(/first line/)).toBeInTheDocument();
  expect(screen.container.querySelectorAll("p br")).toHaveLength(0);
});

it("loads the body's host media in the pull request's repository, not the checkout's", async () => {
  setup();
  const image = "https://github.com/user-attachments/assets/7195f963-51a9-4331-be74-3e06be760422";
  const video = "https://github.com/user-attachments/assets/2f8c1a90-1b2c-4d5e-8f90-abcdef123456";
  await using _screen = await renderBody("github", {
    repository: "enterprise/private",
    text: `![shot](${image})\n\n${video}`,
  });
  await vi.waitFor(() =>
    expect(requested).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          cwd: "/repo",
          url: expect.stringContaining("7195f963"),
          repository: "enterprise/private",
        }),
        expect.objectContaining({
          cwd: "/repo",
          url: expect.stringContaining("2f8c1a90"),
          repository: "enterprise/private",
        }),
      ]),
    ),
  );
});

it("opens a host PDF in the app's own viewer instead of a browser", async () => {
  setup();
  useRightPanelStore.setState({ byThreadKey: {} });
  const ref = scopeThreadRef(EnvironmentId.make("local"), ThreadId.make("thread-1"));
  const secret = "03776c85615e812d6857803c832c5553";
  const body = `[成绩证明](/uploads/${secret}/${encodeURIComponent("成绩证明.pdf")})`;
  await using screen = await renderBody("gitlab", {
    repository: "team/web",
    text: body,
    threadRef: ref,
    extensions: {
      changeRequest: {
        repositoryUrl: "https://gitlab.com/team/web/-/work_items/1",
        autolinks: null,
      },
    },
  });
  await userEvent.click(screen.getByRole("link", { name: "成绩证明" }));
  const surfaces = useRightPanelStore.getState().byThreadKey[scopedThreadKey(ref)]?.surfaces ?? [];
  expect(surfaces).toEqual([
    expect.objectContaining({
      kind: "source-file",
      cwd: "/repo",
      url: `https://gitlab.com/uploads/${secret}/${encodeURIComponent("成绩证明.pdf")}`,
      fileName: "成绩证明.pdf",
      repository: "team/web",
    }),
  ]);
});
