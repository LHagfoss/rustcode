import { expect, test } from "bun:test";
import { displayCommand, stripLeadingCd } from "./command";

test("drops the login shell wrapper", () => {
  expect(displayCommand("/bin/zsh -lc 'cat /Users/lagos/.codex/skills/SKILL.md'")).toBe(
    "cat ~/.codex/skills/SKILL.md",
  );
  expect(displayCommand(`bash -c "echo \\"hi\\""`)).toBe('echo "hi"');
  expect(displayCommand("/bin/zsh -lc 'echo '\\''quoted'\\'''")).toBe("echo 'quoted'");
  expect(displayCommand('/bin/zsh -lc "mailctl search-emails --account paral --subject ...')).toBe(
    "mailctl search-emails --account paral --subject ...",
  );
  expect(displayCommand("/bin/zsh -lc 'for i in 2886 2889; do mailctl read-email --acco…")).toBe(
    "for i in 2886 2889; do mailctl read-email --acco…",
  );
});

test("keeps commands it cannot unwrap whole", () => {
  expect(displayCommand("zsh -lc 'a' && rm b")).toBe("zsh -lc 'a' && rm b");
  expect(displayCommand("git status")).toBe("git status");
});

test("shortens home folders anywhere in the line", () => {
  expect(displayCommand("cd /Users/lagos/code && ls /Users/lagos")).toBe("cd ~/code && ls ~");
  expect(displayCommand("cd /home/lucas/code && ls /home/lucas")).toBe("cd ~/code && ls ~");
  expect(displayCommand("echo /tmp/Users/x")).toBe("echo /tmp/Users/x");
});

test("strips redundant leading cd matching cwd", () => {
  expect(stripLeadingCd("cd ~/code/rustcode; git status", "/home/lucas/code/rustcode")).toBe("git status");
  expect(stripLeadingCd("cd ~/elsewhere; ls", "/home/lucas/code/rustcode")).toBe("cd ~/elsewhere; ls");
  expect(stripLeadingCd("cd ~/code/rustcode && git status", "/home/lucas/code/rustcode")).toBe("git status");
  expect(stripLeadingCd("cd /home/lucas/code/rustcode && git status", "/home/lucas/code/rustcode")).toBe(
    "git status",
  );
  expect(stripLeadingCd("cd ~/code/other && git status", "/home/lucas/code/rustcode")).toBe(
    "cd ~/code/other && git status",
  );
});

test("drops the Windows shell wrapper", () => {
  const powershell = String.raw`"C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"`;
  expect(displayCommand(`${powershell} -Command '$p=Join-Path $env:USERPROFILE ''Downloads'''`)).toBe(
    "$p=Join-Path $env:USERPROFILE 'Downloads'",
  );
  expect(displayCommand(`${powershell} -Command "Get-ChildItem"`)).toBe("Get-ChildItem");
  expect(
    displayCommand(String.raw`"C:\Program Files\PowerShell\7\pwsh.exe" -NoProfile -Command 'Get-Process'`),
  ).toBe("Get-Process");
  expect(displayCommand("pwsh -NoProfile -Command 'Get-Process'")).toBe("Get-Process");
  expect(displayCommand(String.raw`powershell.exe -Command "echo \"hi\""`)).toBe('echo "hi"');
  expect(displayCommand('cmd.exe /c "dir /b"')).toBe("dir /b");
  expect(displayCommand(String.raw`C:\Windows\system32\cmd.exe /C where rc`)).toBe("where rc");
  expect(displayCommand("powershell -Command 'a' ; rm b")).toBe("powershell -Command 'a' ; rm b");
});
