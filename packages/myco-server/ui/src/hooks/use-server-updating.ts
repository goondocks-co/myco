import { useSyncExternalStore } from 'react';
import { updateAwaited, watchUpdateWait } from '../lib/update-wait';

/** Whether the server last said it is updating; false once it answers anything else. */
export const useServerUpdating = (): boolean => useSyncExternalStore(watchUpdateWait, updateAwaited);
