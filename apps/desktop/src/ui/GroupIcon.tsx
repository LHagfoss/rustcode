import { usePref } from "../state/sidebarPrefs";
import { Box, CircleCheck, Code, Layers, Star } from "./icons";
import { cx } from "./primitives";

const shapes = { Layers, Star, Box, Code, Check: CircleCheck };
const colors = {
  Blue: "text-accent",
  Green: "text-success",
  Gold: "text-warning",
  Red: "text-danger",
  Gray: "text-fg-muted",
};
type Mark = { shape: keyof typeof shapes; color: keyof typeof colors };
const initial: Mark = { shape: "Layers", color: "Blue" };
export const iconKey = (id: string) => "rustcode.sidebar.groupIcon." + id;
export function useGroupIcon(id: string) {
  return usePref<Mark>(iconKey(id), initial)[0];
}
export function GroupIcon({ id }: { id: string }) {
  const { shape, color } = useGroupIcon(id);
  const Icon = shapes[shape] ?? Layers;
  return <Icon size={16} className={colors[color]} />;
}
export function IconPicker({ mark, change }: { mark: Mark; change: (next: Mark) => void }) {
  const style = "inline-flex size-7 shrink-0 items-center justify-center rounded-md hover:bg-fill";
  return (
    <div className="flex flex-wrap justify-between gap-2">
      <div role="group" aria-label="Group icon" className="flex gap-1">
        {(Object.keys(shapes) as Mark["shape"][]).map((shape) => {
          const Icon = shapes[shape];
          return (
            <button
              key={shape}
              className={cx(style, colors[mark.color], mark.shape === shape && "bg-fill-strong")}
              type="button"
              aria-label={shape}
              aria-pressed={mark.shape === shape}
              onClick={() => change({ ...mark, shape })}
            >
              <Icon size={16} />
            </button>
          );
        })}
      </div>
      <div role="group" aria-label="Group color" className="flex gap-1">
        {(Object.keys(colors) as Mark["color"][]).map((color) => (
          <button
            key={color}
            type="button"
            className={cx(style, colors[color], mark.color === color && "bg-fill-strong")}
            aria-label={color}
            aria-pressed={mark.color === color}
            onClick={() => change({ ...mark, color })}
          >
            <span className="size-3 rounded-full bg-current" />
          </button>
        ))}
      </div>
    </div>
  );
}
