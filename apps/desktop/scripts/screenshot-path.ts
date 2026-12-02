import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

/** Where a reply can name a picture and RustCode shows it inline without asking. */
export function inlineRoots(cwd: string): string[] {
  const roots = [tmpdir(), "/tmp", "/private/tmp", "/var/folders", "/private/var/folders"];
  try {
    const listed = execFileSync("git", ["worktree", "list", "--porcelain"], { cwd, encoding: "utf8" });
    for (const line of listed.split("\n")) {
      if (line.startsWith("worktree ")) roots.push(line.slice("worktree ".length));
    }
  } catch {
    roots.push(cwd);
  }
  return roots;
}

function real(path: string): string {
  let probe = path;
  const tail: string[] = [];
  while (!existsSync(probe) && dirname(probe) !== probe) {
    tail.unshift(basename(probe));
    probe = dirname(probe);
  }
  try {
    return join(realpathSync(probe), ...tail);
  } catch {
    return path;
  }
}

export function insideAny(path: string, roots: string[]): boolean {
  const target = real(path);
  return roots.some((root) => {
    const base = real(root);
    return target === base || target.startsWith(base.endsWith(sep) ? base : base + sep);
  });
}

/**
 * The file a `screenshot <file>` writes: a bare name goes to a scratch folder
 * the app shows inline; a path elsewhere is kept, with a warning that a reply
 * naming it shows a "Show image" button instead of the picture.
 */
export function screenshotTarget(
  file: string,
  cwd: string,
  roots: string[] = inlineRoots(cwd),
  scratch: string = join(tmpdir(), "rustcode-screenshots"),
): { path: string; warning?: string } {
  const bare = !isAbsolute(file) && !file.startsWith("~") && !file.includes("/") && !file.includes("\\");
  const path = bare ? join(scratch, file) : resolve(cwd, file);
  if (insideAny(path, roots)) return { path };
  return {
    path,
    warning:
      `RustCode will not show ${path} inline: it is outside this repository's checkouts and the temporary folders. ` +
      `Save screenshots under ${tmpdir()} (a bare file name does).`,
  };
}
