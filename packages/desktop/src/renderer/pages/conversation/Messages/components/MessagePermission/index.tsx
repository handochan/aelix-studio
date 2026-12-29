/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { ipcBridge } from '@/common';
import { isStudioManualCallId, type IMessagePermission } from '@/common/chat/chatLib';
import React, { useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { extensionCardDescription } from './extensionCard';
import { PermissionRequestPanel } from './PermissionRequestPanel';
import {
  answerKey,
  classifyLegacyPermission,
  studioManualIntent,
  normalizePermissionOperationKind,
  requestDetail,
  type PermissionPanelOption,
} from './permissionOptions';
import { pendingConfirmationMsgId } from '../../usePendingConfirmationsRecovery';
import { useIsRequestOver } from './useIsRequestOver';
import { useRequestedInput } from './useRequestedInput';

type MessagePermissionProps = {
  message: IMessagePermission;
};

const MessagePermission: React.FC<MessagePermissionProps> = React.memo(({ message }) => {
  const { t } = useTranslation();
  const content = message.content || ({} as IMessagePermission['content']);
  const { title, action, call_id, command_type } = content;
  const options = Array.isArray(content.options) ? content.options : [];
  const manual = isStudioManualCallId(call_id);
  // The Host's public Confirmation projects the approval kind to command_type.
  const purpose = manual
    ? command_type === 'read'
      ? 'profile'
      : command_type === 'edit'
        ? 'project'
        : command_type === 'execute'
          ? 'extension'
          : undefined
    : undefined;
  const description =
    purpose === 'extension' ? extensionCardDescription(t, content.description ?? '') : content.description;
  const displayTitle = purpose
    ? t(`conversation.aelixControls.manualApproval.${purpose}.title`)
    : manual
      ? t('messages.permissionRequest')
      : title || description || t('messages.permissionRequest');
  // Only ACP's own lines name the selections that the new file will hold, so they stay under the localized one.
  const displayDescription =
    purpose === 'project'
      ? [t('conversation.aelixControls.manualApproval.project.description'), description].filter(Boolean).join('\n')
      : description;

  // The Host's list names only the tool of an ACP request. The live card says what it wants to do, so this one does, too.
  const isRebuilt = !manual && !action && message.msg_id === pendingConfirmationMsgId(content.id);
  const { input, isReady } = useRequestedInput(message, isRebuilt);
  const requested = requestDetail(input);
  const isOver = useIsRequestOver(manual ? undefined : call_id, content);

  const panelOptions = useMemo<PermissionPanelOption[]>(
    () =>
      options.flatMap((option, index) => {
        const value = option ? String(option.value) : '';
        const fallbackId = `option_${index}`;
        const label = option?.label || `${t('messages.option')} ${index + 1}`;
        const intent = manual ? studioManualIntent(value) : classifyLegacyPermission(value);
        if (!intent) return [];
        const known = answerKey(value, label);
        return [
          {
            id: `${value || fallbackId}:${index}`,
            value,
            label: manual
              ? purpose
                ? t(
                    `conversation.aelixControls.manualApproval.${purpose}.${intent === 'allow-once' ? 'allow' : 'reject'}`
                  )
                : t(intent === 'allow-once' ? 'common.confirm' : 'common.cancel')
              : known
                ? t(known)
                : t(label, { ...option?.params, defaultValue: label }),
            intent,
            testId: `message-permission-option-${value || fallbackId}`,
          },
        ];
      }),
    [manual, options, purpose, t]
  );

  const handleConfirm = useCallback(
    async (selectedValue: string) => {
      if (manual && !studioManualIntent(selectedValue)) return;
      await ipcBridge.conversation.confirmation.confirm.invoke({
        conversation_id: message.conversation_id,
        call_id,
        msg_id: message.msg_id || '',
        data: { value: selectedValue },
        always_allow: !manual && selectedValue === 'proceed_always',
      });
    },
    [call_id, manual, message.conversation_id, message.msg_id]
  );

  return (
    <PermissionRequestPanel
      requestKey={`${message.id}:${call_id}`}
      testIdPrefix='message-permission'
      title={displayTitle}
      description={displayDescription && displayDescription !== displayTitle ? displayDescription : undefined}
      operationKind={manual ? undefined : normalizePermissionOperationKind(isRebuilt ? command_type : action)}
      detail={isRebuilt ? requested.detail : manual ? undefined : command_type}
      detailLabelKey={requested.detailLabelKey}
      caution={input === null ? t('messages.requestDetailsUnknown') : undefined}
      isPreparing={message.isOutdated || !isReady}
      isOver={isOver}
      options={panelOptions}
      onConfirm={handleConfirm}
    />
  );
});

export { PermissionRequestPanel } from './PermissionRequestPanel';
export { useIsRequestOver, useIsStepOver } from './useIsRequestOver';
export {
  answerKey,
  classifyAcpPermission,
  classifyLegacyPermission,
  getPermissionOptionsIdentity,
  getSafePermissionOptionId,
  normalizePermissionOperationKind,
  requestDetail,
} from './permissionOptions';
export type { PermissionIntent, PermissionOperationKind, PermissionPanelOption } from './permissionOptions';
export default MessagePermission;
