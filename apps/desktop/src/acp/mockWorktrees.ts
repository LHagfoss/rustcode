/**
 * Mock worktree and checkpoint RPC handlers (`_rustcode/worktrees/*`,
 * `_rustcode/checkpoints/*`). Split out of `acp/mock.ts`.
 */

import { type Json, type JsonObject, obj, str } from "./jsonrpc";
import { type MockThread, type MockWorktree, slug } from "./mockSeeds";

export interface MockWorktreesHost {
  threads(): MockThread[];
  thread(id: unknown): MockThread;
}

const WORKTREE_METHODS = new Set([
  "_rustcode/worktrees/cleanup",
  "_rustcode/worktrees/scripts/state",
  "_rustcode/worktrees/scripts/trust",
  "_rustcode/worktrees/scripts/action",
  "_rustcode/worktrees/state",
  "_rustcode/worktrees/handoff",
  "_rustcode/worktrees/list",
  "_rustcode/worktrees/create",
  "_rustcode/worktrees/remove",
  "_rustcode/checkpoints/list",
  "_rustcode/checkpoints/diff",
  "_rustcode/checkpoints/restore",
]);

export function isMockWorktreeMethod(method: string): boolean {
  return WORKTREE_METHODS.has(method);
}

export class MockWorktrees {
  private removedWorktrees = new Set<string>();

  make(threads: MockThread[], repo: string, branch?: string, title?: string): MockWorktree {
    let name = branch || `feat/${slug(title ?? "thread")}`;
    const taken = new Set(threads.flatMap((t) => (t.worktree ? [t.worktree.branch] : [])));
    for (let n = 2; taken.has(name); n++) name = `${branch || `feat/${slug(title ?? "thread")}`}-${n}`;
    const repoName = repo.split("/").filter(Boolean).pop() ?? "repo";
    return {
      path: `/Users/you/.config/rustcode/worktrees/${repoName}/${name.replace(/\//g, "-")}`,
      branch: name,
      repo,
      base: "c1ace820",
      base_ref: "origin/main",
      created_at: new Date().toISOString(),
      dirty: false,
      ahead: 0,
      behind: 0,
    };
  }

  handle(method: string, params: JsonObject, host: MockWorktreesHost): Json {
    switch (method) {
      case "_rustcode/worktrees/cleanup":
        return {
          cleanup: {
            removed: true,
            branch: str(obj(params)?.branch) ?? "feat/delegate-pull",
            branch_removed: true,
            base: "main",
            commit_count: 0,
          },
        };
      case "_rustcode/worktrees/scripts/state":
      case "_rustcode/worktrees/scripts/trust":
      case "_rustcode/worktrees/scripts/action":
        return {
          configured: false,
          trusted: false,
          setup: { status: "idle", output: "" },
          run: { status: "idle", output: "" },
        };
      case "_rustcode/worktrees/state": {
        const paths = Array.isArray(params.paths) ? params.paths : [];
        const threads = host.threads();
        return {
          worktrees: paths.map((path) => {
            const t = threads.find((x) => x.worktree?.path === path);
            if (!t?.worktree) return { path, exists: false } as unknown as Json;
            return {
              path,
              exists: true,
              branch: t.worktree.branch,
              against: "origin/main",
              ahead: t.worktree.ahead ?? 1,
              behind: t.worktree.behind ?? 0,
              dirty: t.worktree.dirty ? 1 : 0,
              last_commit: new Date(Date.now() - 12 * 60_000).toISOString(),
              last_commit_subject: "feat(desktop): the delegate's last commit",
            } as unknown as Json;
          }),
        };
      }
      case "_rustcode/worktrees/handoff": {
        const sessionId = str(params.sessionId ?? params.session_id);
        const threads = host.threads();
        const t = threads.find((x) => x.id === sessionId);
        if (!t) throw Object.assign(new Error(`unknown session: ${sessionId}`), { code: -32602 });
        const to = str(params.to) ?? "checkout";
        if (to === "checkout") {
          if (!t.worktree) {
            throw Object.assign(new Error("this thread does not run in a worktree"), {
              code: -32000,
              data: { reason: "no_worktree" },
            });
          }
          if (t.worktree.dirty) {
            throw Object.assign(new Error("the worktree has uncommitted changes"), {
              code: -32000,
              data: { reason: "dirty" },
            });
          }
          const repo = t.worktree.repo;
          const branch = t.worktree.branch;
          const path = t.worktree.path;
          this.removedWorktrees.add(path);
          t.worktree = undefined;
          t.cwd = repo;
          return {
            session_id: sessionId,
            to,
            moved: true,
            worktree_removed: true,
            switched: true,
            branch,
            path: repo,
          } as unknown as Json;
        }
        if (t.worktree) {
          throw Object.assign(new Error("this thread already runs in a worktree"), {
            code: -32000,
            data: { reason: "has_worktree" },
          });
        }
        const worktree = this.make(threads, t.cwd, undefined, t.title);
        t.worktree = worktree;
        t.cwd = worktree.path;
        return {
          session_id: sessionId,
          to,
          moved: true,
          path: worktree.path,
          branch: worktree.branch,
          repo: worktree.repo,
          base: worktree.base,
          checkout_branch: "main",
        } as unknown as Json;
      }
      case "_rustcode/worktrees/list": {
        const repo = str(params.repo);
        if (!repo) throw Object.assign(new Error("repo is required"), { code: -32602 });
        return {
          worktrees: host
            .threads()
            .filter(
              (t) => t.worktree && t.worktree.repo === repo && !this.removedWorktrees.has(t.worktree.path),
            )
            .map((t) => ({ ...t.worktree, session_ids: [t.id] }) as unknown as Json),
        };
      }
      case "_rustcode/worktrees/create": {
        const repo = str(params.repo);
        if (!repo) throw Object.assign(new Error("repo is required"), { code: -32602 });
        return this.make(host.threads(), repo, str(params.branch), str(params.title)) as unknown as Json;
      }
      case "_rustcode/worktrees/remove": {
        const path = str(params.path);
        if (!path) throw Object.assign(new Error("path is required"), { code: -32602 });
        const t = host.threads().find((x) => x.worktree?.path === path);
        if (!t?.worktree) throw Object.assign(new Error("No such worktree"), { code: -32602 });
        if (params.force !== true && t.worktree.dirty) {
          throw Object.assign(new Error("The worktree has uncommitted changes."), {
            code: -32000,
            data: { reason: "dirty" },
          });
        }
        if (params.force !== true && t.worktree.ahead > 0) {
          throw Object.assign(new Error("The branch has commits that are on no remote."), {
            code: -32000,
            data: { reason: "unpushed" },
          });
        }
        this.removedWorktrees.add(path);
        return { removed: true };
      }
      case "_rustcode/checkpoints/list": {
        const thread = host.thread(params.session_id);
        return {
          checkpoints: thread.checkpoints.map((c) => ({
            turn: c.turn,
            ref: `refs/rustcode/checkpoints/${thread.id}/${c.turn}`,
            created_at: c.created_at,
            prompt: c.prompt.slice(0, 80),
            files_changed: c.files.length,
            insertions: c.files.reduce((n, f) => n + f.insertions, 0),
            deletions: c.files.reduce((n, f) => n + f.deletions, 0),
            ...(c.attempt ? { attempt: true } : {}),
          })),
        };
      }
      case "_rustcode/checkpoints/diff": {
        const thread = host.thread(params.session_id);
        const c = thread.checkpoints.find((x) => x.turn === params.turn);
        if (!c) throw Object.assign(new Error("No such checkpoint"), { code: -32602 });
        if (params.preview) {
          const files = thread.checkpoints.filter((x) => x.turn >= c.turn).flatMap((x) => x.files);
          const paths = [...new Set(files.map((f) => f.path))];
          return {
            preview_tree: "mock-tree",
            files: paths.map((path) => {
              const changes = files.filter((f) => f.path === path);
              const first = changes[0]!;
              const removed = first.status === "added";
              const addedLines = changes.reduce((n, f) => n + f.insertions, 0);
              const deletedLines = changes.reduce((n, f) => n + f.deletions, 0);
              return {
                path,
                status:
                  first.status === "added" ? "deleted" : first.status === "deleted" ? "added" : "modified",
                insertions: removed ? 0 : deletedLines,
                deletions: removed ? addedLines - deletedLines : addedLines,
                patch: changes
                  .reverse()
                  .map((f) => f.patch.replace(/^[+-]/gm, (sign) => (sign === "+" ? "-" : "+")))
                  .join("\n"),
              };
            }),
          };
        }
        return { files: c.files as unknown as Json };
      }
      case "_rustcode/checkpoints/restore": {
        const thread = host.thread(params.session_id);
        const turn = Number(params.turn);
        const at = thread.checkpoints.findIndex((x) => x.turn === turn);
        if (at < 0) throw Object.assign(new Error("No such checkpoint"), { code: -32602 });
        // A kept attempt can be gone back to as well: it restores the state it left, and the
        // conversation stays where it is (the engine has no rewind forward either).
        const attempt = thread.checkpoints[at]!.attempt === true;
        // The engine keeps every checkpoint: a rewind never deletes the turns it leaves.
        let kept: { turn: number; ref: string } | undefined;
        if (params.keep === true) {
          const next = (thread.checkpoints.at(-1)?.turn ?? 0) + 1;
          const abandoned = thread.checkpoints.filter((c) => c.turn >= turn && !c.attempt);
          thread.checkpoints.push({
            turn: next,
            prompt: "",
            created_at: new Date().toISOString(),
            files: abandoned.flatMap((c) => c.files),
            attempt: true,
          });
          kept = { turn: next, ref: `refs/rustcode/checkpoints/${thread.id}/${next}` };
        }
        const canRewind = thread.harness === "rustcode" && !attempt;
        if (params.rewind === true && canRewind) {
          // Its own turn's message, in the history the conversation still has.
          const own = thread.checkpoints.filter((c) => !c.attempt).findIndex((c) => c.turn === turn);
          let n = 0;
          const cut = thread.history.findIndex(
            (u) => str(obj(u.update)?.sessionUpdate) === "user_message_chunk" && ++n === own + 1,
          );
          if (cut >= 0) thread.history.splice(cut);
        }
        return {
          restored: true,
          conversation: params.rewind === true && canRewind ? "rewound" : "kept",
          ...(kept ? { kept } : {}),
        };
      }
      default:
        throw Object.assign(new Error("Method not found"), { code: -32601 });
    }
  }
}
