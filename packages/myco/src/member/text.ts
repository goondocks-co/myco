/** The first top-level markdown heading, when the text has one. */
export const firstHeading = (content: string): string | undefined => /^#\s+(.+)$/m.exec(content)?.[1]?.trim();
