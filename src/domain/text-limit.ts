import { moreItems } from "./copy";

// Generic line-list truncation shared by `/repos` and `/hackathons` (spec
// hackathon-analysis: "Listing Is Read-Only and Truncated" — "the same
// pattern as /repos"). Telegram rejects a message over 4096 chars; below
// the limit whole lines are kept, and once a line would push the reply
// over the limit, listing stops and a fixed "…y N más" summary line
// replaces the rest (see adapters/telegram/commands.ts's prior `reposReply`,
// which this generalizes).
export function joinLinesWithinLimit(
  lines: string[],
  limit: number,
  emptyMessage = "",
): string {
  if (lines.length === 0) return emptyMessage;

  const full = lines.join("\n");
  if (full.length <= limit) return full;

  for (let kept = lines.length - 1; kept >= 0; kept--) {
    const omitted = lines.length - kept;
    const head = lines.slice(0, kept).join("\n");
    const summary = moreItems(omitted);
    const candidate = kept > 0 ? `${head}\n${summary}` : summary;
    if (candidate.length <= limit) return candidate;
  }
  // Pathological case: even the summary line alone does not fit —
  // defensively truncate rather than ever exceed the limit.
  return moreItems(lines.length).slice(0, limit);
}

export interface TextSection {
  heading: string;
  items: string[];
  // Always kept, after the items.
  footer?: string;
}

// Several lists in one message: the space is shared item by item, in order, so
// a long section never hides the ones after it. Each one counts what it left out.
export function joinSectionsWithinLimit(
  header: string,
  sections: TextSection[],
  notes: string[],
  limit: number,
): string {
  const kept = sections.map(() => 0);
  const render = () =>
    [
      header,
      ...sections.map(({ heading, items, footer }, i) => {
        const left = items.length - kept[i]!;
        return [
          heading,
          ...items.slice(0, kept[i]),
          ...(left > 0 ? [moreItems(left)] : []),
          ...(footer ? [footer] : []),
        ].join("\n");
      }),
      ...(notes.length > 0 ? [notes.join("\n")] : []),
    ].join("\n\n");

  let open = sections.map((_, i) => i).filter((i) => sections[i]!.items.length > 0);
  while (open.length > 0) {
    open = open.filter((i) => {
      kept[i]! += 1;
      if (render().length > limit) {
        kept[i]! -= 1;
        return false;
      }
      return kept[i]! < sections[i]!.items.length;
    });
  }
  // Only splits again when the headings and notes alone are over the limit.
  return joinLinesWithinLimit(render().split("\n"), limit);
}
