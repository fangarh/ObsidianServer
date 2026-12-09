import type { DocumentHeading } from "../documents/api";
import { maxQuoteLength } from "./api";
import type { CommentSection } from "./api";

export function selectedQuote(article: HTMLElement | null, headings: DocumentHeading[]): CommentSection | null {
  const selection = document.getSelection();
  if (!article || !selection?.rangeCount || selection.isCollapsed) return null;

  const range = selection.getRangeAt(0);
  if (!article.contains(range.startContainer) || !article.contains(range.endContainer)) return null;

  const markers = headings.flatMap((heading) => {
    const element = article.querySelector(`[id="${CSS.escape(heading.id)}"]`);
    return element ? [{ ...heading, element }] : [];
  });
  const section = document.createRange();
  for (let index = markers.length - 1; index >= 0; index--) {
    const heading = markers[index];
    const end = markers.find((marker, position) => position > index && marker.level <= heading.level);
    section.selectNodeContents(article);
    section.setStartBefore(heading.element);
    if (end) section.setEndBefore(end.element);
    if (section.comparePoint(range.startContainer, range.startOffset) !== 0 ||
      section.comparePoint(range.endContainer, range.endOffset) !== 0) continue;

    const fragment = range.cloneContents();
    fragment.querySelectorAll(".visually-hidden, [data-footnotes], [data-code-link-note], input").forEach((element) => element.remove());
    fragment.querySelectorAll("p, h2, h3, h4, h5, h6, pre, td, th, br").forEach((element) => {
      element.before("\n");
      element.after("\n");
    });
    const quote = fragment.textContent?.trim() ?? "";
    return quote && quote.length <= maxQuoteLength ? { id: heading.id, quote } : null;
  }
  return null;
}
