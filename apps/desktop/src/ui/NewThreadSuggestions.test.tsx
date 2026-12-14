import { afterEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { setShowNewThreadPrompts } from "../state/settingsActions";
import { useApp } from "../state/store";
import { hideNewThreadPrompts, NewThreadSuggestions } from "./NewThreadSuggestions";

describe("NewThreadSuggestions", () => {
  afterEach(() => {
    setShowNewThreadPrompts(true);
    useApp.setState({ toasts: [] });
  });

  test("renders a Don't show again button beneath the starter prompts", () => {
    const html = renderToStaticMarkup(<NewThreadSuggestions project="/repo" banner={false} />);
    expect(html).toContain('aria-label="Prompt suggestions"');
    expect(html).toContain("Don&#x27;t show again");
  });

  test("renders the dismiss button over a banner image", () => {
    const html = renderToStaticMarkup(<NewThreadSuggestions project={null} banner />);
    expect(html).toContain("rc-heading-over-image");
    expect(html).toContain("Don&#x27;t show again");
  });

  test("hideNewThreadPrompts disables starter prompts and offers an undo toast", () => {
    setShowNewThreadPrompts(true);
    useApp.setState({ toasts: [] });

    hideNewThreadPrompts();

    expect(useApp.getState().showNewThreadPrompts).toBe(false);
    const notice = useApp.getState().toasts.find((item) => item.text.includes("Settings › Chat"));
    expect(notice).toBeDefined();
    expect(notice?.action?.label).toBe("Undo");

    notice?.action?.run();
    expect(useApp.getState().showNewThreadPrompts).toBe(true);
  });
});
