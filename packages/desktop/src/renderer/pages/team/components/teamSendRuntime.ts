import { ipcBridge } from '@/common';
import { isBackendHttpError } from '@/common/adapter/httpBridge';
import type { ConversationCommandQueueRuntimeGate } from '@/renderer/pages/conversation/platforms/useConversationCommandQueue';
import type { ITeamSlotWork, ITeamStopAgentResponse, TeamSlotBlockedReason } from '@/common/types/team/teamTypes';
import type { ChatFileRef } from '@/common/types/chatFile';
import type { TeamRunReconcileResult, TeamRunViewState } from '../hooks/useTeamRunView';

export type TeamSendBoxRuntime = {
  runtimeGate: ConversationCommandQueueRuntimeGate;
  loading: boolean;
  queuedCount: number;
  statusText?: string;
  startedAtMs: number | null;
  onStop?: () => Promise<void>;
  onInterruptSend?: (payload: { input: string; files: ChatFileRef[] }) => Promise<void>;
  /**
   * Present only when the slot is in `runtime_failed`; triggers a directed
   * per-member attach retry (NOT warmupSession/ensure_session).
   */
  onRetryStart?: () => Promise<void>;
  /** True when this slot is the team's active/selected tab; drives sendbox focus. */
  isActive?: boolean;
  /** Called when this slot's sendbox gains focus, to sync tab selection. */
  onFocus?: () => void;
};

/**
 * Build the send-box "retry start" handler. Calls the directed per-member
 * attach route so a single failed teammate runtime is retried in place,
 * without re-running the whole-team ensure/warmup.
 */
export const buildTeamRetryStartHandler =
  ({ team_id, slot_id }: { team_id: string; slot_id: string }): (() => Promise<void>) =>
  async () => {
    await ipcBridge.team.attachAgent.invoke({ team_id, slot_id });
  };

type BuildTeamSendRuntimeOptions = {
  slot_id: string;
  runView: TeamRunViewState;
  statusText?: string;
  onStop?: () => Promise<void>;
  /**
   * True when the team session was idle-reclaimed (see
   * `TeamRunViewState.sessionStopped`). Stopped is recoverable-and-sendable: the
   * next send triggers lazy recovery, so the gate stays open and no spinner is
   * shown, regardless of any stale `session_stopped` slot work.
   */
  sessionStopped?: boolean;
};

type BuildTeamStopHandlerOptions = {
  team_id: string;
  slot_id: string;
  conversation_id: string;
  runView: TeamRunViewState;
  onStopSucceeded?: () => void;
  onStopFailed?: () => void;
  onRunStateStale?: () => Promise<TeamRunReconcileResult>;
};

// `session_stopped` is intentionally NOT fatal: an idle-reclaimed session is
// recoverable and must stay sendable so the lazy-recovery send path can fire.
// A stale `session_stopped` slot still shows the stopped status text (see
// `buildTeamWorkStatusText`) but no longer blocks sending.
const FATAL_BLOCK_REASONS = new Set<TeamSlotBlockedReason>(['runtime_failed', 'removing']);

type TeamWorkStatusTextFormatters = {
  processing: () => string;
  processingWithQueued: (count: number) => string;
  runtimeStarting: () => string;
  runtimeFailed: () => string;
  removing: () => string;
  sessionStopped: () => string;
};

export const getTeamWorkQueuedCount = (work?: ITeamSlotWork): number =>
  (work?.queued_foreground_count ?? 0) + (work?.queued_background_count ?? 0);

const isTeamWorkProcessing = (work?: ITeamSlotWork): boolean => {
  if (work?.state === 'starting' || work?.state === 'running') return true;
  return work?.state === 'queued' && getTeamWorkQueuedCount(work) > 0;
};

export const buildTeamWorkStatusText = (
  work: ITeamSlotWork | undefined,
  format: TeamWorkStatusTextFormatters
): string | undefined => {
  switch (work?.blocked_reason) {
    case 'runtime_starting':
      return format.runtimeStarting();
    case 'runtime_failed':
      return format.runtimeFailed();
    case 'removing':
      return format.removing();
    case 'session_stopped':
      return format.sessionStopped();
    default:
      break;
  }

  if (work?.state === 'paused') return undefined;

  const queuedCount = getTeamWorkQueuedCount(work);
  if (work?.state === 'starting' || work?.state === 'running') {
    return queuedCount > 0 ? format.processingWithQueued(queuedCount) : undefined;
  }

  if (queuedCount > 0) {
    return format.processing();
  }

  return undefined;
};

export const isStaleTeamRunPauseError = (error: unknown): boolean => {
  return (
    isBackendHttpError(error) &&
    error.status === 400 &&
    error.code === 'BAD_REQUEST' &&
    (error.backendMessage.includes('no active team run to pause') || error.backendMessage.includes('is not active'))
  );
};

/** Stop the agent through a Host up to aelix.15. Its Stop of a Team needs the active run, so the agent's turn is next. */
const stopWithOlderHost = async ({
  team_id,
  slot_id,
  conversation_id,
  runView,
}: BuildTeamStopHandlerOptions): Promise<ITeamStopAgentResponse> => {
  const team_run_id = runView.activeRun?.team_run_id;
  if (team_run_id) {
    try {
      await ipcBridge.team.pauseSlotWork.invoke({ team_id, team_run_id, slot_id, reason: 'user_stop' });
      return { outcome: 'stopped' };
    } catch (error) {
      if (!isStaleTeamRunPauseError(error)) throw error;
    }
  }
  const turn_id = runView.slotWorkBySlot[slot_id]?.active_turn_id;
  if (!turn_id) throw new Error('This Host cannot stop work that has neither a run nor a turn');
  const { runtime } = await ipcBridge.conversation.stop.invoke({ conversation_id, turn_id });
  // The Host accepts a Stop for a turn that is over, and leaves the next one alone.
  return { outcome: runtime.is_processing && runtime.turn_id !== turn_id ? 'turn_ended' : 'stopped' };
};

/**
 * The Stop of one agent. It stops the work or calls `onStopFailed`, whatever this window knows about the run. It means
 * the turn that the person sees. If that one has just ended, nothing happens, and the button belongs to the next turn.
 */
export const buildTeamStopHandler = (options: BuildTeamStopHandlerOptions): (() => Promise<void>) => {
  const { team_id, slot_id, runView, onStopSucceeded, onStopFailed, onRunStateStale } = options;
  const turn_id = runView.slotWorkBySlot[slot_id]?.active_turn_id ?? undefined;
  return async () => {
    try {
      const { outcome } = await ipcBridge.team.stopAgent
        .invoke({ team_id, slot_id, reason: 'user_stop', turn_id })
        .catch((error: unknown) => {
          // An older Host does not know the route. If the agent is gone instead, the older ways fail, too.
          if (!isBackendHttpError(error) || error.status !== 404) throw error;
          return stopWithOlderHost(options);
        });
      if (outcome !== 'turn_ended') onStopSucceeded?.();
    } catch (error) {
      console.warn('[TeamChatView] stop agent failed', error);
      onStopFailed?.();
    }
    void onRunStateStale?.();
  };
};

export const buildTeamSendRuntime = ({
  slot_id,
  runView,
  statusText,
  onStop,
  sessionStopped,
}: BuildTeamSendRuntimeOptions): TeamSendBoxRuntime => {
  const work = runView.slotWorkBySlot[slot_id];
  const queuedCount = getTeamWorkQueuedCount(work);
  const fatalBlock = work?.blocked_reason ? FATAL_BLOCK_REASONS.has(work.blocked_reason) : false;
  // Stopped session: force the recoverable-stopped shape — keep the gate open
  // and suppress the spinner, overriding any residual fatal block or active work.
  const effectiveFatalBlock = sessionStopped ? false : fatalBlock;
  const loading = sessionStopped ? false : !fatalBlock && isTeamWorkProcessing(work);
  return {
    loading,
    queuedCount,
    statusText,
    startedAtMs: work?.active_turn_started_at_ms ?? null,
    runtimeGate: {
      hydrated: true,
      canSendMessage: !effectiveFatalBlock,
      isProcessing: false,
    },
    onStop,
  };
};
