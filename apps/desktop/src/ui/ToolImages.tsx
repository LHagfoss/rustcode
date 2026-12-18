import { useMemo } from "react";
import type { ToolImage } from "../lib/toolImages";
import { type GalleryPicture, MessageGallery, useStoredImages } from "./MessageGallery";

/**
 * The pictures a tool call returned, under its row: a screenshot shows as the step happens, not
 * only as a file name. Live pictures come inline; a replayed one is read back from the computer
 * the thread ran on.
 */
export function ToolImages({ images, threadId }: { images: readonly ToolImage[]; threadId: string }) {
  const paths = useMemo(() => images.flatMap((image) => (image.path ? [image.path] : [])), [images]);
  const stored = useStoredImages(threadId, paths);
  const pictures = useMemo(() => {
    let next = 0;
    return images.map((image, i): GalleryPicture => {
      if (image.src) return { src: image.src, name: `Picture ${i + 1}` };
      const picture = stored[next];
      next += 1;
      return picture ?? { src: null, name: `Picture ${i + 1}` };
    });
  }, [images, stored]);
  return (
    <div className="mt-0.5 mb-1 ml-[11px] border-border border-l pl-4">
      <MessageGallery pictures={pictures} start />
    </div>
  );
}
