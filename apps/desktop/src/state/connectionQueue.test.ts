import { describe, expect, test } from "bun:test";
import { orderRequests } from "./connectionQueue";

describe("notification request order", () => {
  const pairing = { key: "pairing/local/1" };
  const signIn = { key: "signIn/local/1" };
  const call = { key: "call/remote/1" };

  test.each([
    [pairing, signIn],
    [signIn, pairing],
  ])("holds the first request while another arrives ($key)", (first, second) => {
    const initial = orderRequests([], [first]);
    const both = orderRequests(
      initial.map(({ key }) => key),
      [second, first],
    );
    expect(both).toEqual([first, second]);
    expect(
      orderRequests(
        both.map(({ key }) => key),
        [call, second],
      ),
    ).toEqual([second, call]);
  });
});
