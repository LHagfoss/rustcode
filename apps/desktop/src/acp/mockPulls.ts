/**
 * Mock pull request RPC handlers (`_rustcode/pulls*`). Split out of `acp/mock.ts`.
 */

import { type Json, type JsonObject, num, obj, str } from "./jsonrpc";
import { MOCK_CHECK_RUNS, MOCK_PULLS } from "./mockFixtures";
import { type MockThread, minutes } from "./mockSeeds";

const PULL_METHODS = new Set([
  "_rustcode/pulls",
  "_rustcode/pulls/watches",
  "_rustcode/pulls/state",
  "_rustcode/pulls/merge/cancel",
  "_rustcode/pulls/merge",
  "_rustcode/pulls/branch",
  "_rustcode/pulls/view",
  "_rustcode/pulls/diff",
  "_rustcode/pulls/references",
  "_rustcode/pulls/thread",
  "_rustcode/pulls/review",
]);

export function isMockPullMethod(method: string): boolean {
  return PULL_METHODS.has(method);
}

export class MockPulls {
  /** Review conversations resolved or unresolved through `_rustcode/pulls/thread`. */
  private pullResolved = new Map<string, boolean>();
  private pullEventDelivered = false;

  async handle(method: string, params: JsonObject, threads: MockThread[]): Promise<Json> {
    switch (method) {
      case "_rustcode/pulls":
        return { list: { provider: "github", hasMore: false, pulls: MOCK_PULLS } };
      case "_rustcode/pulls/watches": {
        const thread = threads[0];
        if (!thread || typeof location === "undefined" || !location.search.includes("pullWatchPreview"))
          return { watches: [] };
        const watch = { sessionId: thread.id, number: 3375, link: true };
        if (obj(params)?.take) {
          const events = this.pullEventDelivered
            ? []
            : [{ message: "CI checks failed", kind: "checks_failed" }];
          this.pullEventDelivered = true;
          return { watch, events };
        }
        return { watches: [watch] };
      }
      case "_rustcode/pulls/state": {
        const FORK_PULL = 999;
        // A project whose remote is on another forge: `gh` knows no pull requests there.
        if (str(obj(params)?.cwd)?.includes("/gitlab-")) {
          return {
            error: {
              code: "no_provider",
              message: "none of the git remotes configured for this repository point to a known GitHub host",
            },
          };
        }
        const number = num(obj(params)?.number);
        if (number === FORK_PULL) {
          return {
            branch: null,
            pull: null,
            error: {
              code: "not_allowed",
              message: `pull request #${FORK_PULL} is not from a branch of this repository`,
            },
          };
        }
        const branch =
          number && number !== 2790
            ? "chore/release-v9.9.9"
            : str(obj(params)?.branch) || "feat/delegate-pull";
        return {
          branch,
          pull: {
            number: number ?? 2790,
            title:
              number && number !== 2790
                ? "chore(release): v9.9.9"
                : "feat(mcp): report and finish delegate pull requests",
            state: "open",
            merged: false,
            draft: false,
            url: "https://github.com/LHagfoss/rustcode/pull/2790",
            branch,
            headSha: "58961fc5aa",
            ci: "pending",
            failing: [],
            pending: 1,
            passed: 5,
          },
        };
      }
      case "_rustcode/pulls/merge/cancel":
        return { cancelled: false };
      case "_rustcode/pulls/merge":
        // Long enough for the panel's "Waiting for checks" to show.
        if (obj(params)?.mergeId) await new Promise((r) => setTimeout(r, 2500));
        return {
          merge: {
            number: num(obj(params)?.number) ?? 2790,
            state: "merged",
            merged: true,
            failing: [],
            url: "https://github.com/LHagfoss/rustcode/pull/2790",
            waitedSecs: 42,
            message: "squash-merged and the branch was deleted",
          },
        };
      case "_rustcode/pulls/branch":
        return {
          branch: {
            branch: "feat/mock-pull",
            head_ref: "feat/mock-pull",
            cross_repository: false,
            read_only: false,
          },
        };
      case "_rustcode/pulls/view": {
        // The row the list shows, so the detail agrees with it; a number the list
        // does not have opens as an open pull with its checks still running.
        const row = MOCK_PULLS.find((pull) => pull.number === params.number);
        return {
          pull: {
            title: "feat(desktop): Tauri desktop app on every harness",
            author: "LHagfoss",
            state: "open",
            draft: false,
            checks: { passed: 5, failed: 0, pending: 1, skipped: 0 },
            headRef: "feat/desktop-tauri-harnesses",
            baseRef: "main",
            headSha: "58961fc5aa",
            additions: 9120,
            deletions: 12,
            changedFiles: 64,
            ...row,
            number: params.number as number,
            url: `https://github.com/LHagfoss/rustcode/pull/${params.number}`,
            body: "Adds `apps/desktop`: a Tauri shell around `rustcode --acp`.\n\n- Composer, approvals, harness pickers\n- Link chips and Smart UI",
            checkRuns: MOCK_CHECK_RUNS[params.number as number] ?? [
              { name: "desktop / check", status: "passed" },
              { name: "lint", status: "passed" },
              { name: "label", status: "passed" },
              { name: "Desktop UI", status: "passed" },
              { name: "rust / test", status: "passed" },
              // A matrix job GitHub skipped before it expanded: the template stays in its name.
              { name: ["Desktop shell (", "$", "{{ matrix.name }})"].join(""), status: "pending" },
            ],
            files: [
              { path: "apps/desktop/src/ui/Composer.tsx", additions: 4, deletions: 2 },
              { path: "apps/desktop/src/state/draft.ts", additions: 2, deletions: 1 },
              { path: "apps/desktop/src/generated/models.ts", additions: 450, deletions: 0 },
              { path: "apps/desktop/public/icon.png", additions: 0, deletions: 0 },
            ],
            activity: [
              {
                author: "reviewer",
                kind: "CHANGES_REQUESTED",
                at: new Date(minutes(45)).toISOString(),
                body: "A few things before this lands: the focus ring and the draft helper.",
              },
              {
                author: "reviewer",
                kind: "COMMENTED",
                at: new Date(minutes(40)).toISOString(),
                body: "Looks good so far.",
              },
            ],
            // Every state of a conversation: open with a reply, resolved, outdated, on a range,
            // on the base's side of a removed line.
            reviewComments: [
              {
                id: 101,
                author: "reviewer",
                path: "apps/desktop/src/ui/Composer.tsx",
                line: 42,
                side: "RIGHT",
                outdated: false,
                at: new Date(minutes(35)).toISOString(),
                body: "Restore the focus ring after sending.",
                url: `https://github.com/LHagfoss/rustcode/pull/${params.number}#discussion_r101`,
              },
              {
                id: 103,
                author: "LHagfoss",
                path: "apps/desktop/src/ui/Composer.tsx",
                line: 42,
                side: "RIGHT",
                outdated: false,
                at: new Date(minutes(30)).toISOString(),
                body: "Good catch, the `ring` class is dropped on blur. Fixing.",
                replyTo: 101,
              },
              {
                id: 102,
                author: "reviewer",
                path: "apps/desktop/src/ui/Composer.tsx",
                line: 18,
                side: "RIGHT",
                outdated: true,
                at: new Date(minutes(38)).toISOString(),
                body: "This import is unused.",
              },
              {
                id: 104,
                author: "reviewer",
                path: "apps/desktop/src/ui/Composer.tsx",
                line: 2,
                side: "RIGHT",
                outdated: false,
                at: new Date(minutes(50)).toISOString(),
                body: "Import `compose` from the barrel instead.",
              },
              {
                id: 107,
                author: "LHagfoss",
                path: "apps/desktop/src/ui/Composer.tsx",
                line: 2,
                side: "RIGHT",
                outdated: false,
                at: new Date(minutes(48)).toISOString(),
                body: "Done.",
                replyTo: 104,
              },
              {
                id: 105,
                author: "reviewer",
                path: "apps/desktop/src/state/draft.ts",
                line: 3,
                startLine: 1,
                side: "RIGHT",
                outdated: false,
                at: new Date(minutes(33)).toISOString(),
                body: "Name these after what they hold:\n\n```ts\nexport const draftKey = …\n```",
              },
              {
                id: 106,
                author: "maintainer",
                path: "apps/desktop/src/ui/Composer.tsx",
                line: 3,
                side: "LEFT",
                outdated: false,
                at: new Date(minutes(31)).toISOString(),
                body: "Keep the null composer for the tests.",
              },
            ],
            reviewThreads: [
              {
                id: "PRRT_101",
                resolved: this.pullResolved.get("PRRT_101") ?? false,
                outdated: false,
                rootComment: 101,
              },
              {
                id: "PRRT_102",
                resolved: this.pullResolved.get("PRRT_102") ?? false,
                outdated: true,
                rootComment: 102,
              },
              {
                id: "PRRT_104",
                resolved: this.pullResolved.get("PRRT_104") ?? true,
                outdated: false,
                rootComment: 104,
              },
              {
                id: "PRRT_105",
                resolved: this.pullResolved.get("PRRT_105") ?? false,
                outdated: false,
                rootComment: 105,
              },
              {
                id: "PRRT_106",
                resolved: this.pullResolved.get("PRRT_106") ?? false,
                outdated: false,
                rootComment: 106,
              },
            ],
          },
        };
      }
      case "_rustcode/pulls/diff":
        return {
          diff: [
            "diff --git a/apps/desktop/src/ui/Composer.tsx b/apps/desktop/src/ui/Composer.tsx",
            "index 1111111..2222222 100644",
            "--- a/apps/desktop/src/ui/Composer.tsx",
            "+++ b/apps/desktop/src/ui/Composer.tsx",
            "@@ -1,4 +1,5 @@",
            ' import { useApp } from "../state/store";',
            '+import { compose } from "../state/compose";',
            " ",
            "-export const Composer = () => null;",
            "+export const Composer = () => <div className={compose()} />;",
            "@@ -38,6 +39,8 @@ function send() {",
            "   const text = field.value;",
            "   submit(text);",
            "-  field.blur();",
            '+  field.value = "";',
            "+  field.focus();",
            "+  restoreRing(field);",
            "   return true;",
            " }",
            "diff --git a/apps/desktop/src/state/drafts.ts b/apps/desktop/src/state/draft.ts",
            "similarity index 88%",
            "rename from apps/desktop/src/state/drafts.ts",
            "rename to apps/desktop/src/state/draft.ts",
            "index 3333333..4444444 100644",
            "--- a/apps/desktop/src/state/drafts.ts",
            "+++ b/apps/desktop/src/state/draft.ts",
            "@@ -1,3 +1,4 @@",
            '-export const KEY = "rustcode.drafts";',
            '+export const draftKey = "rustcode.drafts";',
            "+export const draftLimit = 200;",
            ' export const empty = "";',
            " export const seen = new Set<string>();",
            "diff --git a/apps/desktop/src/generated/models.ts b/apps/desktop/src/generated/models.ts",
            "new file mode 100644",
            "index 0000000..5555555",
            "--- /dev/null",
            "+++ b/apps/desktop/src/generated/models.ts",
            "@@ -0,0 +1,450 @@",
            ...Array.from({ length: 450 }, (_, i) => `+export const model${i} = "model-${i}";`),
            "diff --git a/apps/desktop/public/icon.png b/apps/desktop/public/icon.png",
            "index 6666666..7777777 100644",
            "Binary files a/apps/desktop/public/icon.png and b/apps/desktop/public/icon.png differ",
          ].join("\n"),
        };
      case "_rustcode/pulls/references":
        return {
          references: [
            { number: 2795, title: "feat(desktop): add the login form", kind: "pull", state: "open" },
            {
              number: 2788,
              title: "feat(desktop): Tauri desktop app on every harness",
              kind: "pull",
              state: "open",
            },
            {
              number: 2781,
              title: "fix(engine): keep the steer queue across a restart",
              kind: "pull",
              state: "open",
            },
            {
              number: 2770,
              title: "The composer loses its focus ring after sending",
              kind: "issue",
              state: "open",
            },
            { number: 2702, title: "Draft helper drops the last line", kind: "issue", state: "closed" },
          ],
        };
      case "_rustcode/pulls/thread": {
        const action = obj(params.action);
        const kind = str(action?.kind);
        if ((kind === "reply" || kind === "comment") && !str(action?.body)?.trim())
          return { error: { code: "failed", message: "the comment is empty" } };
        if (kind === "resolve" || kind === "unresolve") {
          this.pullResolved.set(str(action?.threadId) ?? "", kind === "resolve");
          return { done: { resolved: kind === "resolve" } };
        }
        return { done: {} };
      }
      case "_rustcode/pulls/review":
        return { review: { url: "https://github.com/LHagfoss/rustcode/pull/2788#pullrequestreview-1" } };
      default:
        throw Object.assign(new Error("Method not found"), { code: -32601 });
    }
  }
}
