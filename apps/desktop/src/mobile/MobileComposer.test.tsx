import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { fallbackHarnessSnapshot } from "../acp/types";
import { useApp } from "../state/store";
import { MobileComposer } from "./MobileComposer";

test("the phone composer formats a provider-prefixed catalog name", () => {
  const id = "chatgpt/gpt-6-luna";
  const harnesses = fallbackHarnessSnapshot();
  harnesses.harnesses[0]!.models = [{ id, name: id, efforts: [] }];
  const initial = useApp.getInitialState();
  const previous = { harnesses: initial.harnesses, newThread: initial.newThread };
  try {
    Object.assign(initial, { harnesses, newThread: { harness: "rustcode", model: id, effort: null } });
    const html = renderToStaticMarkup(<MobileComposer onOpenModelSheet={() => {}} />);
    expect(html).toContain("GPT 6 Luna");
    expect(html).not.toContain(id);
  } finally {
    Object.assign(initial, previous);
  }
});
