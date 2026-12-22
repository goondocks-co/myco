import { useSyncExternalStore } from 'react';
import { updateAwaited, watchUpdateWait, type Updating } from '../lib/update-wait';

/** The update the server last said holds it, or null once it answers anything else. */
export const useServerUpdating = (): Updating | null => useSyncExternalStore(watchUpdateWait, updateAwaited);
