import {
  Bot,
  Box,
  ChartColumn,
  Cloud,
  Code,
  Folder,
  GitBranch,
  Globe,
  Laptop,
  Layers,
  MessageSquare,
  Server,
  Shield,
  Smartphone,
  Sparkles,
  SquareTerminal,
  Star,
  Zap,
} from "./icons";
import { BookOpen, Bug, Cpu, Flame, Network, Palette } from "./iconsExtra";

export const symbols = {
  Code,
  Terminal: SquareTerminal,
  Branch: GitBranch,
  Box,
  Layers,
  CPU: Cpu,
  Globe,
  Cloud,
  Server,
  Smartphone,
  Laptop,
  Shield,
  Bot,
  Sparkles,
  Zap,
  Flame,
  Star,
  Bug,
  Palette,
  Book: BookOpen,
  Chart: ChartColumn,
  Chat: MessageSquare,
  Folder,
  Network,
};

export default function ProjectSymbol({
  symbol,
  size,
  fallback,
}: {
  symbol: keyof typeof symbols;
  size: number;
  fallback: string;
}) {
  const Glyph = Object.hasOwn(symbols, symbol) ? symbols[symbol] : null;
  return Glyph ? <Glyph size={size} /> : fallback;
}
