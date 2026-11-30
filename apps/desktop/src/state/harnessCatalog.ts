import type { Harness } from "../acp/types";
import { EMPTY_HARNESS_FORM, type HarnessForm } from "./harnessForm";

/**
 * A coding agent that speaks ACP and that RustCode does not ship with: picking
 * one fills in the "Add harness" form, which still starts it and lists its
 * models before it is added, so a wrong flag fails there and adds nothing.
 */
export interface CatalogAgent {
  id: string;
  name: string;
  maker: string;
  /** The executable, then each argument: what the harness runs. */
  command: string[];
  env?: Record<string, string>;
  install: string;
  signIn?: string;
  docs: string;
  /** Extra words a search matches, such as the vendor's other names. */
  keywords?: string[];
}

export const HARNESS_CATALOG: readonly CatalogAgent[] = [
  {
    id: "github-copilot",
    name: "GitHub Copilot CLI",
    maker: "GitHub",
    command: ["copilot", "--no-auto-update", "--acp", "--stdio"],
    install: "npm install -g @github/copilot",
    signIn: "copilot login",
    docs: "https://docs.github.com/en/copilot/how-tos/set-up/install-copilot-cli",
    keywords: ["microsoft", "openai", "anthropic"],
  },
  {
    id: "grok",
    name: "Grok Build",
    maker: "xAI",
    command: ["grok", "--no-auto-update", "agent", "stdio"],
    install: "curl -fsSL https://x.ai/cli/install.sh | bash",
    signIn: "grok login",
    docs: "https://docs.x.ai/build/overview",
    keywords: ["x.ai"],
  },
  {
    id: "devin",
    name: "Devin CLI",
    maker: "Cognition",
    command: ["devin", "acp"],
    install: "curl -fsSL https://cli.devin.ai/install.sh | bash",
    signIn: "devin auth login",
    docs: "https://docs.devin.ai/cli",
    keywords: ["windsurf"],
  },
  {
    id: "goose",
    name: "Goose",
    maker: "Block",
    command: ["goose", "acp"],
    install: "curl -fsSL https://github.com/block/goose/releases/download/stable/download_cli.sh | bash",
    signIn: "goose configure",
    docs: "https://block.github.io/goose/docs/getting-started/installation",
  },
  {
    id: "qwen-code",
    name: "Qwen Code",
    maker: "Alibaba",
    command: ["qwen", "--acp"],
    install: "npm install -g @qwen-code/qwen-code",
    signIn: "qwen",
    docs: "https://github.com/QwenLM/qwen-code",
    keywords: ["qwen3", "coder"],
  },
  {
    id: "kimi",
    name: "Kimi CLI",
    maker: "Moonshot AI",
    command: ["kimi", "acp"],
    install: "uv tool install --python 3.13 kimi-cli",
    signIn: "kimi",
    docs: "https://github.com/MoonshotAI/kimi-cli",
    keywords: ["moonshot", "k2"],
  },
  {
    id: "auggie",
    name: "Auggie",
    maker: "Augment Code",
    command: ["auggie", "--acp"],
    install: "npm install -g @augmentcode/auggie",
    signIn: "auggie login",
    docs: "https://docs.augmentcode.com/cli/overview",
    keywords: ["augment"],
  },
  {
    id: "cline",
    name: "Cline",
    maker: "Cline",
    command: ["cline", "--acp"],
    install: "npm install -g cline",
    signIn: "cline auth",
    docs: "https://docs.cline.bot/usage/acp",
  },
  {
    id: "kilo",
    name: "Kilo Code",
    maker: "Kilo",
    command: ["kilo", "acp"],
    env: { KILO_DISABLE_AUTOUPDATE: "true" },
    install: "npm install -g @kilocode/cli",
    signIn: "kilo auth login",
    docs: "https://kilo.ai/docs/code-with-ai/platforms/cli",
  },
  {
    id: "command-code",
    name: "Command Code",
    maker: "Command Code",
    command: ["command-code", "acp"],
    install: "npm install -g command-code",
    signIn: "command-code login",
    docs: "https://commandcode.ai",
  },
  {
    id: "deepseek",
    name: "DeepSeek Harness",
    maker: "DeepSeek",
    command: ["dsh", "--profile", "acp"],
    install: "npm install -g @deepseek-ai/dsh",
    docs: "https://www.npmjs.com/package/@deepseek-ai/dsh",
    keywords: ["dsh"],
  },
  {
    id: "hermes",
    name: "Hermes Agent",
    maker: "Nous Research",
    command: ["hermes", "acp"],
    install:
      "curl -fsSL https://raw.githubusercontent.com/NousResearch/hermes-agent/main/scripts/install.sh | bash",
    signIn: "hermes acp --setup",
    docs: "https://github.com/NousResearch/hermes-agent",
  },
  {
    id: "fx",
    name: "fx",
    maker: "fx.sh",
    command: ["fx", "acp"],
    install: "curl -fsSL https://fx.sh/setup.sh | bash",
    docs: "https://fx.sh",
  },
];

/** The catalog entries whose name, maker, command or keywords contain every word of `query`. */
export function searchCatalog(catalog: readonly CatalogAgent[], query: string): CatalogAgent[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [...catalog];
  return catalog.filter((agent) => {
    const text = [agent.name, agent.maker, agent.command.join(" "), ...(agent.keywords ?? [])]
      .join(" ")
      .toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

/** Whether a listed harness already runs `agent`: the same command, or the same name. */
export function catalogAdded(agent: CatalogAgent, harnesses: readonly Harness[]): boolean {
  const command = agent.command.join("\u0000");
  const name = agent.name.toLowerCase();
  return harnesses.some(
    (harness) => harness.command.join("\u0000") === command || harness.name.trim().toLowerCase() === name,
  );
}

/** The "Add harness" form `agent` fills in. */
export function catalogForm(agent: CatalogAgent): HarnessForm {
  const [executable = "", ...args] = agent.command;
  return {
    ...EMPTY_HARNESS_FORM,
    name: agent.name,
    executable,
    args,
    env: Object.entries(agent.env ?? {}).map(([name, value]) => ({ name, value })),
  };
}

/** Whether a listed harness matches a search in Settings › Harnesses. */
export function harnessMatches(harness: Pick<Harness, "id" | "name" | "command">, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const text = [harness.id, harness.name, harness.command.join(" ")].join(" ").toLowerCase();
  return words.every((word) => text.includes(word));
}
