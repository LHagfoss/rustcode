import { describe, expect, test } from "bun:test";
import { connectFailure } from "./machineAccessFailure";

describe("reverse pairing failures", () => {
  test("explains when a noninteractive shell cannot find rc", () => {
    for (const output of [
      "exit code Some(127)\nstderr:\n/bin/sh: 1: rc: not found\n",
      "zsh: command not found: rc\n",
      "rc: command not found\n",
      "The term 'rc' is not recognized as the name of a cmdlet",
    ]) {
      const message = connectFailure("VPS", output);
      expect(message).toContain("noninteractive PATH");
      expect(message).toContain("restart");
    }
  });

  test("explains the explicit owner-only fallback for an unavailable credential store", () => {
    const message = connectFailure("VPS", "Error: the operating system credential store is not available");
    expect(message).toContain("RUSTCODE_MACHINE_TOKEN_STORE=file");
    expect(message).toContain("owner-only");
    expect(message).toContain("server");
  });

  test("keeps route details and suggests checking connectivity", () => {
    const message = connectFailure("VPS", "Error: could not reach laptop: address timed out");
    expect(message).toContain("address timed out");
    expect(message).toContain("network");
  });

  test("keeps older-version and unknown errors distinct", () => {
    expect(connectFailure("VPS", "error: unrecognized subcommand 'connect'")).toContain("too old");
    expect(connectFailure("VPS", "Error: pairing refused")).toContain("pairing refused");
    expect(connectFailure("VPS", "")).toContain("could not connect back");
  });
});
