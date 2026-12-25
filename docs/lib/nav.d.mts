export interface NavItem {
  slug: string;
  title: string;
  summary: string;
  docsOnly?: boolean;
}
export interface NavGroup {
  group: string;
  items: NavItem[];
}
export const NAV: NavGroup[];
export function allSlugs(): string[];
