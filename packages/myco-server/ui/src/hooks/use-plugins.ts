import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { PluginManifest } from '@goondocks/myco-shared/activity/contract';
import { declaredPlugins, type PluginList } from '@goondocks/myco-shared/activity/plugins';
import { fetchJson } from '../lib/api';
import { live } from '../lib/live';

export const PLUGINS_PATH = '/api/plugins';
export const PLUGINS_KEY = ['plugins'];

/** `GET /api/plugins`: the server's plugins, and those it had. */
export const usePluginList = () => useQuery({ queryKey: PLUGINS_KEY, queryFn: ({ signal }) => fetchJson<PluginList>(PLUGINS_PATH, signal), ...live<PluginList>('still') });

/** What session pages take a tool's words from: Myco's own plugin and the server's. */
export function useDeclaredPlugins(): readonly PluginManifest[] {
  const { data } = usePluginList();
  return useMemo(() => declaredPlugins(data), [data]);
}
