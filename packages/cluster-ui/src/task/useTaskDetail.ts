import type { ClusterEventEntry, ClusterTaskDetail } from '@qqbot/api-types';
import { useEffect, useState } from 'react';
import { getClusterTask } from '../api';
import { useCluster } from '../app/ClusterData';
import { taskStore, useTaskConversation } from './taskConversations';

export interface TaskDetailData {
  task: ClusterTaskDetail | null;
  events: ClusterEventEntry[];
  failed: boolean;
}

/**
 * Follows the shared refresh, so the timeline moves on the same SSE events as the lists. The task
 * record is read again each time; its events come from the task store, which asks only for new ones.
 */
export function useTaskDetail(taskId: string): TaskDetailData {
  const { version } = useCluster();
  const conversation = useTaskConversation(taskId);
  const [read, setRead] = useState<{ taskId: string; task: ClusterTaskDetail | null; failed: boolean } | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `version` is the re-read trigger
  useEffect(() => {
    let cancelled = false;
    void taskStore.sync(taskId).catch(() => {});
    getClusterTask(taskId).then(
      (task) => {
        if (!cancelled) {
          setRead({ taskId, task, failed: false });
        }
      },
      () => {
        if (!cancelled) {
          setRead((prev) => ({ taskId, task: prev?.taskId === taskId ? prev.task : null, failed: true }));
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [taskId, version]);

  const mine = read?.taskId === taskId ? read : null;
  return { task: mine?.task ?? null, events: conversation.events, failed: mine?.failed ?? false };
}
