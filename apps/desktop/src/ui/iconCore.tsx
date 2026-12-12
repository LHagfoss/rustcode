import { HugeiconsIcon, type HugeiconsProps, type IconSvgElement } from "@hugeicons/react";
import { type ComponentType, createElement, memo, type ReactElement, type ReactNode } from "react";

export type IconProps = Omit<HugeiconsProps, "icon" | "altIcon" | "showAlt" | "ref">;
/** Any icon from this file, for props and tables that take one. */
export type LucideIcon = ComponentType<IconProps>;

const STROKE = 1.85;

const pathCache = new WeakMap<IconSvgElement, Map<string, ReactElement[]>>();

/**
 * An icon's paths as React elements, built once per icon and stroke width, laid out as
 * `HugeiconsIcon` lays them out. The same elements on every render let React skip them: the
 * library built and sorted fresh ones each time, which made icons a large part of opening a
 * long thread.
 */
export function iconPaths(icon: IconSvgElement, strokeWidth: number | string): ReactElement[] {
  let byWidth = pathCache.get(icon);
  if (!byWidth) {
    byWidth = new Map();
    pathCache.set(icon, byWidth);
  }
  const key = String(strokeWidth);
  let paths = byWidth.get(key);
  if (!paths) {
    paths = [...icon]
      .sort(([, a], [, b]) => (b.opacity !== undefined ? 1 : a.opacity !== undefined ? -1 : 0))
      .map(([tag, attrs]) =>
        createElement(tag, { ...attrs, strokeWidth, stroke: "currentColor", key: attrs.key }),
      );
    byWidth.set(key, paths);
  }
  return paths;
}

export const Rounded = memo(function Rounded({
  name,
  icon,
  strokeWidth = STROKE,
  size = 24,
  color = "currentColor",
  absoluteStrokeWidth = false,
  className = "",
  ...props
}: IconProps & { name: string; icon: IconSvgElement }) {
  if (props.primaryColor || props.secondaryColor || props.disableSecondaryOpacity)
    return (
      <HugeiconsIcon
        icon={icon}
        strokeWidth={strokeWidth}
        size={size}
        color={color}
        absoluteStrokeWidth={absoluteStrokeWidth}
        className={className}
        aria-hidden="true"
        data-icon={name}
        {...props}
      />
    );
  const width = absoluteStrokeWidth ? (Number(strokeWidth) * 24) / Number(size) : strokeWidth;
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      color={color}
      className={className}
      strokeWidth={width}
      stroke="currentColor"
      aria-hidden="true"
      data-icon={name}
      {...props}
    >
      {iconPaths(icon, width)}
    </svg>
  );
});

export function Custom({
  name,
  size = 24,
  color = "currentColor",
  strokeWidth = STROKE,
  absoluteStrokeWidth,
  children,
  ...props
}: IconProps & { name: string; children: ReactNode }) {
  const width = absoluteStrokeWidth ? (Number(strokeWidth) * 24) / Number(size) : strokeWidth;
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke={color}
      strokeWidth={width}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      data-icon={name}
      {...props}
    >
      {children}
    </svg>
  );
}

export function Ring({ children, ...props }: IconProps & { name: string }) {
  return (
    <Custom {...props}>
      <circle cx="12" cy="12" r="9.75" />
      {children}
    </Custom>
  );
}

export function UpArrowRing(props: IconProps & { name: string }) {
  return (
    <Ring {...props}>
      <path d="M12 16V8m-4 4 4-4 4 4" />
    </Ring>
  );
}
