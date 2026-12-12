import type { useQueryClient } from '@tanstack/react-query';

export async function refreshFleet(client: ReturnType<typeof useQueryClient>) {
  await Promise.all(['runners', 'status', 'runs', 'run', 'task-start'].map(key => client.invalidateQueries({ queryKey: [key] })));
}
