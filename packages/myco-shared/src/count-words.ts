/** How every screen, tool and status line says how many there are: "1 session", "1,200 sessions", "2 repositories". */
export function count(n: number, singular: string, plural = `${singular}s`): string {
  return `${n.toLocaleString('en-US')} ${n === 1 ? singular : plural}`;
}
