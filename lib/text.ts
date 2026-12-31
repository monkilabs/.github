// Text that others wrote (a commit's trailers, a file's name, an API's answer, a
// line of a report) on its way to a log or a job summary. spec-check's
// formatProblem escapes what goes into a workflow command.

/**
 * One line without control or invisible characters, cut at `max`. GitHub also
 * reads its old commands, `##[error]`, anywhere in a line, so those come apart.
 */
export function tidy(text: unknown, max = 200): string {
  const line = String(text).replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, ' ').replaceAll('##[', '## [').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** The same, with Markdown and HTML switched off, for a table cell or a list item. */
export const markdown = (text: unknown, max?: number): string => tidy(text, max).replace(/[\\`*_{}[\]()<>#|~&!]/g, '\\$&');
