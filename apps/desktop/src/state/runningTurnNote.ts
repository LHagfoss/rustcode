export type RunningTurnAction = "trash" | "delete" | "settle";

/** What a destructive thread action does to turns still running, said in its confirmation. */
export function runningTurnNote(action: RunningTurnAction, running: number): string {
  if (running <= 0) return "";
  if (action === "trash") return "Its running turn is stopped first.";
  if (action === "delete") return "Its running turn is stopped and its work so far is lost.";
  return running === 1
    ? "One of them is still running: settling does not stop its turn."
    : `${running} of them are still running: settling does not stop their turns.`;
}

export function withRunningTurnNote(message: string, action: RunningTurnAction, running: number): string {
  const note = runningTurnNote(action, running);
  return note ? `${message} ${note}` : message;
}
