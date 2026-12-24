import { useCallback, useSyncExternalStore } from 'react';
import { getClusterTaskEventsAfter, getClusterTaskOutput } from '../api';
import { createTaskStore, openTaskCacheDatabase, type TaskSnapshot } from '../lib/taskStore';

/** The one store of task conversations every view reads. */
export const taskStore = createTaskStore(
  { eventsAfter: getClusterTaskEventsAfter, output: getClusterTaskOutput },
  openTaskCacheDatabase(),
);

export function useTaskConversation(taskId: string): TaskSnapshot {
  const subscribe = useCallback((listener: () => void) => taskStore.subscribe(taskId, listener), [taskId]);
  return useSyncExternalStore(subscribe, () => taskStore.get(taskId));
}
