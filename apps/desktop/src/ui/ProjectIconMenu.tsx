import { ContextMenu, type DropdownMenu } from "radix-ui";
import type { ReactElement } from "react";
import { Star } from "./icons";
import { ContextMenuSurface, menuItem } from "./primitives";
import { type IconProject, openIconEditor } from "./projectIcons";

export function ProjectIconItem({
  project,
  Item,
  onSelect,
}: {
  project: IconProject;
  Item: typeof ContextMenu.Item | typeof DropdownMenu.Item;
  onSelect?: () => void;
}) {
  return (
    <Item
      className={menuItem}
      onSelect={() => {
        onSelect?.();
        openIconEditor(project);
      }}
    >
      <Star size={13} />
      Set project icon…
    </Item>
  );
}

export function ProjectIconMenu({
  project,
  children,
  onSelect,
}: {
  project?: IconProject;
  children: ReactElement;
  onSelect?: () => void;
}) {
  if (!project?.path) return children;
  return (
    <ContextMenu.Root modal={false}>
      <ContextMenu.Trigger asChild>{children}</ContextMenu.Trigger>
      <ContextMenuSurface>
        <ProjectIconItem Item={ContextMenu.Item} project={project} onSelect={onSelect} />
      </ContextMenuSurface>
    </ContextMenu.Root>
  );
}
