/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import type { TForkCapability } from '@/common/chat/forkConversation';
import type { IConversationMcpStatus } from '@/common/config/storage';
import type { ChatFileRef } from '@/common/types/chatFile';
import { useLateForkCapability } from '@/renderer/hooks/chat/useForkConversation';
import { ConversationProvider } from '@/renderer/hooks/context/ConversationContext';
import ConversationPlanBar from '@renderer/pages/conversation/PlanBar/ConversationPlanBar';
import { usePlanRecovery } from '@renderer/pages/conversation/PlanBar/usePlanRecovery';
import { CHAT_SURFACE_CONTAINER_CLASS } from '@/renderer/pages/conversation/utils/chatSurfaceWidth';
import { useTeamPermission } from '@/renderer/pages/team/hooks/TeamPermissionContext';
import FollowNotice from '@/renderer/pages/team/permission/FollowNotice';
import type { TeamSendBoxRuntime } from '@/renderer/pages/team/components/teamSendRuntime';
import FlexFullContainer from '@renderer/components/layout/FlexFullContainer';
import MessageList from '@renderer/pages/conversation/Messages/MessageList';
import { ConversationArtifactProvider } from '@renderer/pages/conversation/Messages/artifacts';
import {
  ChildRecordsProvider,
  NoticeBar,
  QuestionRows,
} from '@renderer/pages/conversation/Messages/acp/SubagentProgress';
import {
  MessageListLoadingProvider,
  MessageListProvider,
  MessagePaginationProvider,
  useMessageLstCache,
} from '@renderer/pages/conversation/Messages/hooks';
import { usePendingConfirmationsRecovery } from '@renderer/pages/conversation/Messages/usePendingConfirmationsRecovery';
import HOC from '@renderer/utils/ui/HOC';
import React from 'react';
import AcpE2EStreamInjector from './AcpE2EStreamInjector';
import AcpSendBox from './AcpSendBox';
import SessionHolderGate from './SessionHolder';
import type { SessionLockView } from './SessionHolder/useSessionLockView';
import type { AcpConfigOptionsPort } from '@/renderer/hooks/agent/useAcpConfigOptions';
import { useAcpMessage } from './useAcpMessage';

const AcpChat: React.FC<{
  conversation_id: string;
  workspace?: string;
  backend: string;
  session_mode?: string;
  agent_name?: string;
  cron_job_id?: string;
  hideSendBox?: boolean;
  sessionView?: SessionLockView;
  viewConfigPort?: AcpConfigOptionsPort;
  hasInitialModel?: boolean;
  emptySlot?: React.ReactNode;
  loadedSkills?: string[];
  loadedMcpServers?: string[];
  loadedMcpStatuses?: IConversationMcpStatus[];
  teamSendMessage?: (payload: { input: string; files: ChatFileRef[] }) => Promise<void>;
  teamRuntime?: TeamSendBoxRuntime;
  assistantId?: string;
  forkCapability?: TForkCapability;
  promptCapability?: { image: boolean; audio: boolean };
}> = ({
  conversation_id,
  workspace,
  backend,
  session_mode,
  agent_name,
  cron_job_id,
  hideSendBox,
  sessionView,
  viewConfigPort,
  hasInitialModel,
  emptySlot,
  loadedSkills,
  loadedMcpServers,
  loadedMcpStatuses,
  teamSendMessage,
  teamRuntime,
  assistantId,
  forkCapability,
  promptCapability,
}) => {
  const teamPermission = useTeamPermission();
  const hasBackgroundAgents = backend === 'aelix' && !teamRuntime && !teamSendMessage && !teamPermission;
  useMessageLstCache(conversation_id, backend === 'aelix', hasBackgroundAgents);
  const manualApprovalPending = usePendingConfirmationsRecovery(conversation_id, backend === 'aelix');
  usePlanRecovery(conversation_id);
  useLateForkCapability(conversation_id, forkCapability);
  const messageState = useAcpMessage(conversation_id, {
    skipWarmup: Boolean(teamPermission),
    prepareRuntime: teamPermission?.warmupSession ?? sessionView?.ensure,
  });

  const renderSendBox = (sendBlocked = false) => (
    <AcpSendBox
      conversation_id={conversation_id}
      backend={backend}
      session_mode={session_mode}
      agent_name={agent_name}
      messageState={messageState}
      manualApprovalPending={manualApprovalPending}
      teamSendMessage={teamSendMessage}
      teamRuntime={teamRuntime}
      sendBlocked={sendBlocked}
      viewConfigPort={viewConfigPort}
      hasInitialModel={hasInitialModel}
    ></AcpSendBox>
  );

  return (
    <ConversationProvider
      value={{
        conversation_id: conversation_id,
        workspace,
        type: 'acp',
        cron_job_id,
        hideSendBox,
        loadedSkills,
        loadedMcpServers,
        loadedMcpStatuses,
        assistantId,
        forkCapability,
        promptCapability,
      }}
    >
      <ConversationArtifactProvider conversation_id={conversation_id}>
        {/* S3 child records use the same relay as running input, so the same chats read them. */}
        <ChildRecordsProvider conversationId={conversation_id} enabled={hasBackgroundAgents}>
          <QuestionRows />
          <div className={`${CHAT_SURFACE_CONTAINER_CLASS} flex-1 flex flex-col px-20px min-h-0`}>
            <FlexFullContainer>
              <MessageList className='flex-1' emptySlot={emptySlot} />
            </FlexFullContainer>
            <AcpE2EStreamInjector conversationId={conversation_id} />
            <ConversationPlanBar conversation_id={conversation_id} />
            <NoticeBar />
            {conversation_id === teamPermission?.leaderConversationId && <FollowNotice />}
            {/* Team chats prepare their runtime through the team, so the holder probe stays out of them. */}
            {!hideSendBox &&
              (!sessionView || teamPermission ? (
                renderSendBox()
              ) : (
                <SessionHolderGate
                  conversationId={conversation_id}
                  view={sessionView}
                  onWritable={messageState.fetchSlashCommands}
                >
                  {renderSendBox}
                </SessionHolderGate>
              ))}
          </div>
        </ChildRecordsProvider>
      </ConversationArtifactProvider>
    </ConversationProvider>
  );
};

export default HOC.Wrapper(MessageListProvider, MessageListLoadingProvider, MessagePaginationProvider)(AcpChat);
