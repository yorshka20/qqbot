import type { ClusterEventEntry, ClusterTaskDetail } from '@qqbot/api-types';
import { useEffect, useMemo, useState } from 'react';
import { getClusterTask } from '../api';
import { useCluster } from '../app/ClusterData';
import { recordKey } from '../lib/runs';
import { taskStore, useTaskConversation } from './taskConversations';

export interface TaskDetailData {
  /** The whole record: what was read last, from this page view or an earlier one, until the read lands. */
  task: ClusterTaskDetail | null;
  events: ClusterEventEntry[];
  failed: boolean;
}

/**
 * Events follow the shared refresh, and only the new ones are read. The lists carry only a summary
 * of each task; its whole record is read here, for the task on screen, when its rows change, and
 * kept in the task store with its conversation.
 */
export function useTaskDetail(taskId: string): TaskDetailData {
  const { runs, version } = useCluster();
  const conversation = useTaskConversation(taskId);
  const [failed, setFailed] = useState<string | null>(null);
  const key = useMemo(
    () =>
      recordKey(
        taskId,
        runs.map((run) => run.task),
      ),
    [taskId, runs],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: `version` is the re-read trigger
  useEffect(() => {
    void taskStore.sync(taskId).catch(() => {});
  }, [taskId, version]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` is the re-read trigger
  useEffect(() => {
    let cancelled = false;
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
  }, [taskId, key]);

  return { task: conversation.detail ?? null, events: conversation.events, failed: failed === taskId };
}
