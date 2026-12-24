/**
 * Paragraphs of the Markdown files the preset renders from the answers (README.md,
 * NEXT-STEPS.md): the answers' names and accounts change the length of a sentence, so the text is
 * wrapped here, at the width the hand-written files use.
 */

/** The width of a line of prose in the files the preset writes. */
export const PROSE_WIDTH = 96;

/**
 * `text` as one paragraph of lines of at most `width` characters (a longer word stays whole),
 * the first line starting with `first` and the others with `rest`. Line breaks and runs of
 * spaces in `text` count as one space.
 */
export function paragraph(text: string, first = "", rest = first, width = PROSE_WIDTH): string {
  const lines: string[] = [];
  let line = first;
  let empty = true;
  for (const word of text.trim().split(/\s+/)) {
    if (!empty && line.length + 1 + word.length > width) {
      lines.push(line);
      line = `${rest}${word}`;
    } else {
      line = empty ? `${line}${word}` : `${line} ${word}`;
    }
    empty = false;
  }
  lines.push(line);
  return lines.join("\n");
}

/** A list item: `- ` (or `1. `…) and its continuation lines indented to match. */
export function item(text: string, marker = "-"): string {
  return paragraph(text, `${marker} `, " ".repeat(marker.length + 1));
}
