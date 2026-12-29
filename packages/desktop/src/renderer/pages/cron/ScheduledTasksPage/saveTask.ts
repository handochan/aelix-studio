/**
 * @license
 * Copyright 2026 Aelix
 * SPDX-License-Identifier: Apache-2.0
 */

import { ipcBridge } from '@/common';
import type { ICreateCronJobParams, ICronJobUpdateParams } from '@/common/adapter/ipcBridge';

/** The task is saved, but it is not certain that it continues one conversation, as the user wants. */
export class TaskModeUnconfirmed extends Error {}

const continueOneConversation = (job_id: string, text: string) =>
  ipcBridge.cron.updateJob.invoke({
    job_id,
    updates: { target: { payload: { kind: 'message', text }, execution_mode: 'existing' } },
  });

/**
 * Save a new task. A task that continues one conversation gets it with its first run. The Host refuses to create such a
 * task without a conversation, but it lets a task change to that mode. So the task is created first and then changed.
 * If the change fails, the task is removed again, because it would start a new conversation with every run.
 */
export async function createTask(params: ICreateCronJobParams): Promise<void> {
  if (params.execution_mode !== 'existing' || params.conversation_id) {
    await ipcBridge.cron.addJob.invoke(params);
    return;
  }
  const { id } = await ipcBridge.cron.addJob.invoke({ ...params, execution_mode: 'new_conversation' });
  try {
    await continueOneConversation(id, params.prompt ?? '');
  } catch (cause) {
    try {
      await ipcBridge.cron.removeJob.invoke({ job_id: id });
    } catch {
      throw new TaskModeUnconfirmed('The new task could neither be changed nor removed', { cause });
    }
    throw cause;
  }
}

/**
 * Save the changes of a task. The Host does not take another assistant together with the change to one conversation, so
 * in that case the rest is saved first.
 */
export async function updateTask(job_id: string, updates: ICronJobUpdateParams): Promise<void> {
  const { target, metadata } = updates;
  if (target?.execution_mode !== 'existing' || !metadata?.agent_config) {
    await ipcBridge.cron.updateJob.invoke({ job_id, updates });
    return;
  }
  const rest = { ...updates, target: { ...target, execution_mode: 'new_conversation' as const } };
  await ipcBridge.cron.updateJob.invoke({ job_id, updates: rest });
  try {
    await continueOneConversation(job_id, target.payload?.text ?? '');
  } catch (cause) {
    throw new TaskModeUnconfirmed('The task was saved without the change of its mode', { cause });
  }
}
