import { useState } from "react";
import type { ContextDetail } from "../../acp/types";
import { ChevronRight } from "../icons";
import { cx } from "../primitives";

type Category = ContextDetail["categories"][number];

export function contextCategories(detail?: ContextDetail) {
  return detail?.categories.filter((category) => category.tokens > 0) ?? [];
}

export function ContextBreakdown({ categories }: { categories: Category[] }) {
  const total = categories.reduce((sum, category) => sum + category.tokens, 0);
  return (
    <div className="flex flex-col gap-1 px-2 text-caption">
      <span className="text-fg-muted">Estimated tokens by category</span>
      {categories.map((category) => (
        <CategoryRow key={category.name} category={category} total={total} />
      ))}
    </div>
  );
}

function CategoryRow({ category, total }: { category: Category; total: number }) {
  const { name, tokens, items } = category;
  const [open, setOpen] = useState(false);
  const row = (
    <>
      <span className="min-w-0 flex-1 truncate">{name}</span>
      <span aria-hidden className="h-1 w-1/4 overflow-hidden rounded-full bg-fill">
        <span
          className="block h-full rounded-full bg-accent"
          style={{ width: `${(100 * tokens) / total}%` }}
        />
      </span>
      <span className="w-16 shrink-0 text-right tabular">{tokens.toLocaleString()}</span>
    </>
  );
  const line = "flex items-center gap-1 rounded-chip px-1 py-1 text-fg";
  if (!items?.length)
    return (
      <div key={name} className={line}>
        <span className="w-3" />
        {row}
      </div>
    );
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className={cx(line, "w-full text-left hover:bg-fill")}
      >
        <ChevronRight size={12} className={cx("shrink-0 text-fg-muted", open && "rotate-90")} />
        {row}
      </button>
      {open && (
        <ul className="flex flex-col gap-1 py-1 pr-1 pl-5 text-fg-muted">
          {items.map((item, index) => (
            <li key={index} className="flex gap-2">
              <span className="min-w-0 flex-1 break-words">{item.name}</span>
              <span className="shrink-0 tabular">{item.tokens?.toLocaleString() ?? "–"}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
