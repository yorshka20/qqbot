import type { ClusterEventEntry, ClusterTaskDetail } from '@qqbot/api-types';
import { useEffect, useState } from 'react';
import { getClusterTask } from '../api';
import { useCluster } from '../app/ClusterData';
import { taskStore, useTaskConversation } from './taskConversations';

export interface TaskDetailData {
  /** The whole record: what was read last, from this page view or an earlier one, until the read lands. */
  task: ClusterTaskDetail | null;
  events: ClusterEventEntry[];
  failed: boolean;
}

/**
 * Follows the shared refresh, so the timeline moves on the same SSE events as the lists. The lists
 * carry only a summary of each task; its whole record is read here, for the task on screen, and
 * kept in the task store with its events, of which only the new ones are read.
 */
export function useTaskDetail(taskId: string): TaskDetailData {
  const { version } = useCluster();
  const conversation = useTaskConversation(taskId);
  const [failed, setFailed] = useState<string | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `version` is the re-read trigger
  useEffect(() => {
    let cancelled = false;
    void taskStore.sync(taskId).catch(() => {});
    getClusterTask(taskId).then(
      (task) => {
        if (!cancelled) {
          setFailed(null);
          void taskStore.setDetail(taskId, task).catch(() => {});
        }
      },
      () => {
        if (!cancelled) {
          setFailed(taskId);
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [taskId, version]);

  return { task: conversation.detail ?? null, events: conversation.events, failed: failed === taskId };
}
