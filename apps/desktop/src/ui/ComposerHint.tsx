const prompt = "Ask anything…";
const shortcuts = (machines: boolean) => [
  machines ? "@ Files, agents, machines" : "@ Files and agents",
  "# Threads",
  "/ Commands",
];

export const composerHint = (machines: boolean) => [prompt, ...shortcuts(machines)].join("  ");

export function ComposerHint({ text }: { text: string }) {
  const machines = text === composerHint(true);
  if (!machines && text !== composerHint(false)) return text;
  return (
    <span className="flex flex-wrap items-center gap-x-4 gap-y-1">
      <span className="text-fg/75">{prompt}</span>
      {shortcuts(machines).map((label) => (
        <span key={label} className="inline-flex items-center gap-1.5 whitespace-nowrap text-sub">
          <span className="inline-flex size-5 items-center justify-center rounded-xs bg-fill font-medium text-fg/80">
            {label[0]}
          </span>
          {label.slice(2)}
        </span>
      ))}
    </span>
  );
}
