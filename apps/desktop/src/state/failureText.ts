import { answerPreview } from "./answerPreview";

const BARE_SIGN_IN = /^authentication required\.?$/i;

/** The first line of what a failed delegate said, without the steps after its ` · `. */
export function failureSummary(answer: string | undefined): string | undefined {
  return answerPreview(answer)?.split(" · ")[0] || undefined;
}

/** Why a delegate failed, in a line: the harness's own words when the error only says to sign in. */
export function failureText(link: { error?: string; answer?: string }): string | undefined {
  const error = answerPreview(link.error);
  return error && BARE_SIGN_IN.test(error) ? (failureSummary(link.answer) ?? error) : error;
}
