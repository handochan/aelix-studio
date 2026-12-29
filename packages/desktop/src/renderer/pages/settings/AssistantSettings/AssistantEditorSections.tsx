import { ipcBridge } from '@/common';
import type { AssistantEditorViewModel, AssistantListItem } from './types';
import { useManagedAgentRuntimeCatalog } from '@/renderer/hooks/agent/useManagedAgents';
import { useModelProviderList } from '@/renderer/hooks/agent/useModelProviderList';
import {
  buildAgentRuntimeModeState,
  buildAgentRuntimeModelInfo,
  buildAgentRuntimeThoughtLevelOption,
} from '@/renderer/utils/model/agentRuntimeCatalog';
import type { AgentModeOption } from '@/renderer/utils/model/agentTypes';
import { useAgentLogos, resolveAgentAvatar, resolveRuntimeAssistantAvatar } from '@/renderer/utils/model/agentLogo';
import ThemedLogo from '@/renderer/components/agent/ThemedLogo';
import type { AvailableBackend } from './types';
import { filterAssistantEditorBackends } from './assistantUtils';
import { AionInlineSearchInput } from '@/renderer/components/base';
import { DROPDOWN_SEARCH_THRESHOLD } from '@/renderer/components/agent/runtimeSelectorOptions';
import { Avatar, Button, Select, Tag } from '@arco-design/web-react';
import type { RefInputType } from '@arco-design/web-react/es/Input/interface';
import type { SelectHandle } from '@arco-design/web-react/es/Select/interface';
import { Info, Robot } from '@icon-park/react';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { BUILTIN_AELIX_AGENT_ID, isBuiltinAelixAssistant } from '@/common/types/agent/assistantTypes';
import { unusableMcpServerIds } from '@/renderer/hooks/mcp/unusableServers';
import AelixProfileField from './editor/AelixProfileField';
import IdentitySection from './editor/IdentitySection';
import PromptsSection from './editor/PromptsSection';
import DefaultsSection from './editor/DefaultsSection';
import RulesSection from './editor/RulesSection';
import { FieldProblem } from './editor/editorSectionPrimitives';

export type AssistantEditorSectionsProps = {
  editor: AssistantEditorViewModel;
  activeAssistant: AssistantListItem | null;
};

const AssistantEditorSections: React.FC<AssistantEditorSectionsProps> = ({ editor, activeAssistant }) => {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const localeKey = i18n.language;
  const managedAgentRuntimeCatalog = useManagedAgentRuntimeCatalog();
  const agentLogos = useAgentLogos();
  const { providers, getAvailableModels } = useModelProviderList();
  const [rulesExpanded, setRulesExpanded] = useState(false);
  const [addingPrompt, setAddingPrompt] = useState(false);
  const [newPromptDraft, setNewPromptDraft] = useState('');
  const [editingPromptIndex, setEditingPromptIndex] = useState<number | null>(null);
  const [editingPromptDraft, setEditingPromptDraft] = useState('');
  const [skillsPopupVisible, setSkillsPopupVisible] = useState(false);
  const [mcpPopupVisible, setMcpPopupVisible] = useState(false);

  const { isCreating, missingFields, profile, agent, prompts, defaults, rules, skills, actions } = editor;
  const editName = profile.name;
  const setEditName = profile.setName;
  const editDescription = profile.description;
  const setEditDescription = profile.setDescription;
  const editAvatar = profile.avatar;
  const setEditAvatar = profile.setAvatar;
  const setEditAvatarPreview = profile.setAvatarPreview;
  const editAvatarImage = profile.avatarImage;
  const editAgent = agent.value;
  const setEditAgent = agent.setValue;
  const availableBackends = agent.availableBackends;

  // A refused save leads to the first field to fill, which can be out of view.
  const nameRef = useRef<RefInputType>(null);
  const agentRef = useRef<SelectHandle>(null);
  useEffect(() => {
    if (missingFields.name) nameRef.current?.focus();
    else if (missingFields.agent) agentRef.current?.focus();
  }, [missingFields]);
  const nameMissing = missingFields.name && !editName.trim();
  const agentMissing = missingFields.agent && !editAgent;

  // Agent search, matching the model picker's in-dropdown box: the trigger keeps
  // showing the selection while a fixed search field sits above the list. Shown
  // only past DROPDOWN_SEARCH_THRESHOLD (the same constant the model picker
  // uses), so a two-agent install is not given a search box for two rows.
  const [agentQuery, setAgentQuery] = useState('');
  const showAgentSearch = availableBackends.length > DROPDOWN_SEARCH_THRESHOLD;
  const filteredBackends = useMemo(
    () => filterAssistantEditorBackends(availableBackends, agentQuery),
    [availableBackends, agentQuery]
  );

  // Render the agent's own avatar (icon/logo) for a dropdown row. Falls back to
  // a Robot glyph when the agent has neither an explicit icon nor a catalog logo.
  const renderAgentAvatar = (option: AvailableBackend) => {
    const avatar = resolveAgentAvatar(agentLogos, {
      icon: option.icon,
      backend: option.runtimeKey,
      custom_agent_id: option.customAgentId,
      isExtension: option.isExtension,
    });
    return (
      <Avatar
        size={20}
        shape='square'
        style={{ backgroundColor: avatar.kind === 'image' ? 'transparent' : 'var(--color-fill-2)' }}
      >
        {avatar.kind === 'image' ? (
          <ThemedLogo
            src={avatar.value}
            alt={option.name}
            className='object-contain'
            // Arco Avatar forces color:var(--color-white); pin to theme text so
            // the currentColor mask stays visible in light mode too.
            style={{ width: 20, height: 20, color: 'var(--text-primary)' }}
          />
        ) : avatar.kind === 'emoji' ? (
          <span className='text-14px leading-none'>{avatar.value}</span>
        ) : (
          <Robot theme='outline' size='14' />
        )}
      </Avatar>
    );
  };
  const editRecommendedPromptsText = prompts.text;
  const setEditRecommendedPromptsText = prompts.setText;
  const defaultModelMode = defaults.model.mode;
  const setDefaultModelMode = defaults.model.setMode;
  const defaultModelValue = defaults.model.value;
  const setDefaultModelValue = defaults.model.setValue;
  const defaultPermissionMode = defaults.permission.mode;
  const setDefaultPermissionMode = defaults.permission.setMode;
  const defaultPermissionValue = defaults.permission.value;
  const setDefaultPermissionValue = defaults.permission.setValue;
  const defaultThoughtLevelMode = defaults.thoughtLevel.mode;
  const setDefaultThoughtLevelMode = defaults.thoughtLevel.setMode;
  const defaultThoughtLevelValue = defaults.thoughtLevel.value;
  const setDefaultThoughtLevelValue = defaults.thoughtLevel.setValue;
  const defaultSkillsMode = defaults.skills.mode;
  const setDefaultSkillsMode = defaults.skills.setMode;
  const defaultMcpMode = defaults.mcps.mode;
  const setDefaultMcpMode = defaults.mcps.setMode;
  const availableMcpServers = defaults.mcps.availableServers;
  const selectedMcpIds = defaults.mcps.selectedIds;
  const setSelectedMcpIds = defaults.mcps.setSelectedIds;
  const editContext = rules.content;
  const setEditContext = rules.setContent;
  const promptViewMode = rules.viewMode;
  const setPromptViewMode = rules.setViewMode;
  const availableSkills = skills.availableSkills;
  const selectedSkills = skills.selectedSkills;
  const setSelectedSkills = skills.setSelectedSkills;
  const pendingSkills = skills.pendingSkills;
  const builtinAutoSkills = skills.builtinAutoSkills;
  const disabledBuiltinSkills = skills.disabledBuiltinSkills;
  const setDisabledBuiltinSkills = skills.setDisabledBuiltinSkills;
  const handleDuplicate = actions.duplicate;
  const getEditorSelectPopupContainer = (node: HTMLElement) =>
    node.closest('[data-editor-popup-root]') ?? node.parentElement ?? document.body;

  const isBuiltin = activeAssistant?.source === 'builtin';
  const isGenerated = activeAssistant?.source === 'generated';
  const isReadOnlyAssistant = isBuiltin;
  const isIdentityLocked = isBuiltin || isGenerated;
  const isDescriptionReadOnly = isBuiltin;
  const showSkills = isCreating || activeAssistant !== null;
  const currentBackend = availableBackends.find((option) => option.id === editAgent);
  const editAgentRuntimeKey = currentBackend?.runtimeKey || '';
  const providerModelOptions = providers.flatMap((provider) =>
    getAvailableModels(provider).map((modelName) => ({
      key: `${provider.id}-${modelName}`,
      value: modelName,
      label: `${provider.name || provider.id} · ${modelName}`,
    }))
  );
  const currentAgentRuntimeCatalog = useMemo(
    () =>
      currentBackend
        ? managedAgentRuntimeCatalog.find((agentMetadata) => agentMetadata.id === currentBackend.id)
        : null,
    [currentBackend, managedAgentRuntimeCatalog]
  );
  const currentAgentRuntimeModelInfo = useMemo(
    () => buildAgentRuntimeModelInfo(currentAgentRuntimeCatalog),
    [currentAgentRuntimeCatalog]
  );
  const modelOptions = useMemo(() => {
    if (editAgentRuntimeKey === 'aionrs') {
      return providerModelOptions;
    }

    if (currentAgentRuntimeModelInfo && currentAgentRuntimeModelInfo.available_models.length > 0) {
      return currentAgentRuntimeModelInfo.available_models.map((model) => ({
        key: `${editAgent}-${model.id}`,
        value: model.id,
        label: model.label,
        description: model.description,
      }));
    }

    if (currentBackend && currentBackend.modelOptions.length > 0) {
      return currentBackend.modelOptions.map((model: { value: string; label: string; description?: string }) => ({
        key: `${editAgent}-${model.value}`,
        value: model.value,
        label: model.label,
        description: model.description,
      }));
    }

    return [];
  }, [currentAgentRuntimeModelInfo, currentBackend, editAgent, editAgentRuntimeKey, providerModelOptions]);
  const permissionOptions = useMemo<AgentModeOption[]>(
    () =>
      buildAgentRuntimeModeState(currentAgentRuntimeCatalog).options.map((option) => ({
        ...option,
        label: t(`agentMode.${option.value}`, { defaultValue: option.label }),
      })),
    [currentAgentRuntimeCatalog, localeKey, t]
  );
  const thoughtLevelOption = useMemo(
    () => buildAgentRuntimeThoughtLevelOption(currentAgentRuntimeCatalog),
    [currentAgentRuntimeCatalog]
  );
  const thoughtLevelOptions = thoughtLevelOption?.options ?? [];
  const recommendedPromptItems = useMemo(
    () =>
      editRecommendedPromptsText
        .split('\n')
        .map((item) => item.trim())
        .filter(Boolean),
    [editRecommendedPromptsText]
  );
  const readOnlyLabel = t('common.readOnly', { defaultValue: 'Read only' });
  const rulesContainerHeight = rulesExpanded ? '440px' : promptViewMode === 'edit' ? '280px' : '240px';
  const autoSkillNames = builtinAutoSkills.map((skill) => skill.name);
  const autoDefaultOptionLabel = t('settings.assistantSelectAutoRememberLastUsed', {
    defaultValue: 'Remember last used automatically',
  });
  const selectedItemsLabel = (count: number) =>
    t('settings.assistantSelectedCount', {
      defaultValue: 'Selected {{count}} items',
      count,
    });
  const handlePickAvatarImage = async () => {
    try {
      const selectedFiles = await ipcBridge.dialog.showOpen.invoke({
        properties: ['openFile'],
        filters: [
          {
            name: t('settings.assistantAvatarImageFiles', { defaultValue: 'Image files' }),
            extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg'],
          },
        ],
      });
      const nextAvatar = selectedFiles?.[0];
      if (nextAvatar) {
        const previewBase64 = await ipcBridge.fs.getImageBase64.invoke({ path: nextAvatar });
        setEditAvatar(nextAvatar);
        setEditAvatarPreview(previewBase64 || undefined);
      }
    } catch (error) {
      console.error('Failed to pick assistant avatar image:', error);
    }
  };
  const editableSkillOptions = useMemo(() => {
    const optionMap = new Map<string, { value: string; label: string; isAuto?: boolean; disabled?: boolean }>();

    pendingSkills.forEach((skill) => {
      optionMap.set(skill.name, { value: skill.name, label: skill.name });
    });

    availableSkills.forEach((skill) => {
      optionMap.set(skill.name, {
        value: skill.name,
        label: skill.name,
      });
    });

    builtinAutoSkills.forEach((skill) => {
      optionMap.set(skill.name, {
        value: skill.name,
        label: skill.name,
        isAuto: true,
      });
    });

    return Array.from(optionMap.values());
  }, [availableSkills, builtinAutoSkills, pendingSkills, t]);
  const selectedSkillValues = useMemo(
    () =>
      Array.from(
        new Set([
          ...selectedSkills,
          ...builtinAutoSkills
            .filter((skill) => !disabledBuiltinSkills.includes(skill.name))
            .map((skill) => skill.name),
        ])
      ),
    [builtinAutoSkills, disabledBuiltinSkills, selectedSkills]
  );

  const applyPromptItems = (items: string[]) => {
    setEditRecommendedPromptsText(items.join('\n'));
  };

  const readonlySelectionSummary = (items: string[], emptyLabel: string) =>
    items.length > 0 ? items.join('、') : emptyLabel;

  const handleBeginPromptEdit = (index: number) => {
    setEditingPromptIndex(index);
    setEditingPromptDraft(recommendedPromptItems[index] ?? '');
  };

  const handleSavePromptEdit = () => {
    if (editingPromptIndex === null) return;
    const trimmed = editingPromptDraft.trim();
    if (!trimmed) return;
    const nextItems = [...recommendedPromptItems];
    nextItems[editingPromptIndex] = trimmed;
    applyPromptItems(nextItems);
    setEditingPromptIndex(null);
    setEditingPromptDraft('');
  };

  const handleDeletePrompt = (index: number) => {
    applyPromptItems(recommendedPromptItems.filter((_, promptIndex) => promptIndex !== index));
    if (editingPromptIndex === index) {
      setEditingPromptIndex(null);
      setEditingPromptDraft('');
    }
  };

  const handleAddPrompt = () => {
    const trimmed = newPromptDraft.trim();
    if (!trimmed) return;
    applyPromptItems([...recommendedPromptItems, trimmed]);
    setAddingPrompt(false);
    setNewPromptDraft('');
  };

  const handleSkillSelectionChange = (values: string[]) => {
    const nextSelected = values.filter((value) => !autoSkillNames.includes(value));
    const nextDisabledAuto = autoSkillNames.filter((skillName) => !values.includes(skillName));
    setSelectedSkills(nextSelected);
    setDisabledBuiltinSkills(nextDisabledAuto);
  };

  const renderAvatarPreview = () => {
    if (editAvatarImage) {
      return (
        <img
          src={editAvatarImage}
          alt=''
          className='h-full w-full rounded-inherit object-cover'
          style={{ display: 'block' }}
        />
      );
    }

    if (editAvatar) {
      return <span className='text-20px'>{editAvatar}</span>;
    }

    // The same fallback as in the assistant lists, such as the Aelix mark.
    const agentAvatar = resolveRuntimeAssistantAvatar(agentLogos, {
      source: activeAssistant?.source ?? 'user',
      agent_id: editAgent,
      runtime: availableBackends.find(({ id }) => id === editAgent)?.runtimeKey,
    });
    if (agentAvatar.kind === 'image') {
      return (
        <ThemedLogo
          src={agentAvatar.value}
          alt=''
          className='object-contain'
          style={{ width: 24, height: 24, color: 'var(--text-primary)' }}
        />
      );
    }

    return <Robot theme='outline' size={20} />;
  };

  return (
    <div className='flex flex-col gap-16px pb-24px'>
      {isBuiltin && activeAssistant ? (
        <div
          className='rounded-12px border border-border-2 bg-fill-1 px-14px py-12px text-13px leading-20px text-t-secondary md:rounded-16px'
          data-testid='assistant-builtin-readonly-banner'
        >
          <div className='flex items-start gap-8px'>
            <Info theme='outline' size={16} className='mt-2px flex-shrink-0 text-primary-6' />
            <div>
              <span>
                {t('settings.assistantBuiltinReadonlyTip', {
                  defaultValue:
                    'This is a builtin assistant. You can change Main Agent, Default Model, and Default Permission. To customize other fields, ',
                })}
              </span>
              <span
                role='button'
                tabIndex={0}
                className='cursor-pointer text-13px leading-20px text-t-secondary underline underline-offset-2 hover:text-t-primary'
                onClick={(event) => {
                  event.preventDefault();
                  handleDuplicate(activeAssistant);
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    handleDuplicate(activeAssistant);
                  }
                }}
                data-testid='link-duplicate-from-banner'
              >
                {t('settings.assistantBuiltinReadonlyDuplicateLink', { defaultValue: 'duplicate it' })}
              </span>
              <span>{t('settings.assistantBuiltinReadonlyTipSuffix', { defaultValue: '.' })}</span>
            </div>
          </div>
        </div>
      ) : null}
      {isGenerated ? (
        <div
          className='rounded-12px border border-border-2 bg-fill-1 px-14px py-12px text-13px leading-20px text-t-secondary md:rounded-16px'
          data-testid='assistant-cli-readonly-banner'
        >
          <div className='flex items-start gap-8px'>
            <Info theme='outline' size={16} className='mt-2px flex-shrink-0 text-primary-6' />
            <div>
              {t('settings.assistantCliReadonlyTip', {
                defaultValue:
                  'This assistant is generated by Agents and is linked one-to-one with its CLI. Name, avatar, and main agent are locked; other settings are editable locally and will not be overwritten by updates.',
              })}
              {isBuiltinAelixAssistant(activeAssistant ?? undefined) ? (
                <Button
                  type='text'
                  size='mini'
                  data-testid='link-aelix-profiles'
                  className='!ms-4px !h-auto !p-0 !align-baseline !text-13px !text-primary-6 hover:!underline'
                  onClick={() => void navigate('/settings/agent?aelix=profiles')}
                >
                  {t('settings.aelixNative.profiles.assistantLink')}
                </Button>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}

      <IdentitySection
        isIdentityLocked={isIdentityLocked}
        isDescriptionReadOnly={isDescriptionReadOnly}
        editAvatar={editAvatar}
        editName={editName}
        setEditName={setEditName}
        nameMissing={nameMissing}
        nameRef={nameRef}
        editDescription={editDescription}
        setEditDescription={setEditDescription}
        setEditAvatar={setEditAvatar}
        setEditAvatarPreview={setEditAvatarPreview}
        builtinAvatarOptions={profile.builtinAvatarOptions}
        onPickAvatarImage={() => void handlePickAvatarImage()}
        renderAvatarPreview={renderAvatarPreview}
        readOnlyLabel={readOnlyLabel}
      />

      <PromptsSection
        isReadOnly={isReadOnlyAssistant}
        recommendedPromptItems={recommendedPromptItems}
        addingPrompt={addingPrompt}
        setAddingPrompt={setAddingPrompt}
        newPromptDraft={newPromptDraft}
        setNewPromptDraft={setNewPromptDraft}
        editingPromptIndex={editingPromptIndex}
        setEditingPromptIndex={setEditingPromptIndex}
        editingPromptDraft={editingPromptDraft}
        setEditingPromptDraft={setEditingPromptDraft}
        onAddPrompt={handleAddPrompt}
        onBeginPromptEdit={handleBeginPromptEdit}
        onSavePromptEdit={handleSavePromptEdit}
        onDeletePrompt={handleDeletePrompt}
        readOnlyLabel={readOnlyLabel}
      />

      <div
        className='rounded-12px border border-border-2 bg-2 px-[12px] py-[16px] md:rounded-16px md:px-[24px] md:py-[20px]'
        data-testid='assistant-card-engine'
      >
        <div className='mb-12px flex items-center gap-8px'>
          <div className='text-14px font-500 text-t-primary'>
            {t('settings.assistantEngineSection', { defaultValue: 'Engine' })}
          </div>
          <span className='rounded-6px border border-warning-8 bg-warning-8 px-8px py-2px text-10px font-600 text-white'>
            {t('settings.assistantOnlyNewConversation', { defaultValue: 'New conversations only' })}
          </span>
        </div>
        <div className='flex items-center gap-12px'>
          <div className='w-86px flex-shrink-0 text-13px text-t-secondary'>
            <span className='flex items-center gap-6px leading-none'>
              <span className='text-danger'>*</span>
              <span className='inline-flex shrink-0 items-center text-t-tertiary'>
                <Robot theme='outline' size='14' />
              </span>
              <span>{t('settings.assistantMainAgent', { defaultValue: 'Agent' })}</span>
            </span>
          </div>
          <div className='min-w-0 flex-1'>
            <Select
              ref={agentRef}
              className='w-full'
              getPopupContainer={getEditorSelectPopupContainer}
              status={agentMissing ? 'error' : undefined}
              value={editAgent}
              onChange={(value) => setEditAgent(value as string)}
              disabled={isGenerated}
              data-testid='select-assistant-agent'
              onVisibleChange={(visible) => {
                // Reset on close so reopening starts from the full list rather
                // than the last search, which would look like agents vanished.
                if (!visible) setAgentQuery('');
              }}
              dropdownRender={(menu) =>
                showAgentSearch ? (
                  <div>
                    <div className='px-6px pt-4px pb-6px' style={{ background: 'var(--color-bg-popup)' }}>
                      <AionInlineSearchInput
                        value={agentQuery}
                        onChange={setAgentQuery}
                        placeholder={t('settings.assistantSearchAgent', { defaultValue: 'Search agents' })}
                        data-testid='assistant-agent-search'
                      />
                    </div>
                    {menu}
                  </div>
                ) : (
                  menu
                )
              }
              notFoundContent={
                <div className='px-12px py-10px text-12px text-t-tertiary text-center'>
                  {t('settings.assistantNoMatchingAgent', { defaultValue: 'No matching agents' })}
                </div>
              }
              renderFormat={(_option, value) => {
                const selected = availableBackends.find((item) => item.id === value);
                if (!selected) return (value as string) ?? '';
                return (
                  <span className='flex items-center gap-8px'>
                    {renderAgentAvatar(selected)}
                    <span className='truncate'>{selected.name}</span>
                  </span>
                );
              }}
            >
              {filteredBackends.map((option) => (
                <Select.Option key={option.id} value={option.id}>
                  <span className='flex items-center gap-8px'>
                    {renderAgentAvatar(option)}
                    <span className='truncate'>{option.name}</span>
                    {option.isExtension ? (
                      <Tag size='small' color='arcoblue'>
                        ext
                      </Tag>
                    ) : null}
                  </span>
                </Select.Option>
              ))}
            </Select>
            {agentMissing ? (
              <FieldProblem testId='assistant-agent-missing'>{t('settings.assistantAgentRequired')}</FieldProblem>
            ) : null}
            <div className='mt-6px text-11px text-t-tertiary'>
              {t('settings.assistantEngineAffectsDefaults', {
                defaultValue: 'Changing the main agent updates which model and permission values are available below.',
              })}
            </div>
          </div>
        </div>
        {agent.profile && editAgent === BUILTIN_AELIX_AGENT_ID && !isIdentityLocked ? (
          <AelixProfileField
            value={agent.profile.value}
            opened={agent.profile.opened}
            onChange={agent.profile.setValue}
            getPopupContainer={getEditorSelectPopupContainer}
          />
        ) : null}
      </div>

      <DefaultsSection
        key={`assistant-defaults-${localeKey}-${editAgent}`}
        localeKey={localeKey}
        isBuiltin={isBuiltin}
        isReadOnlyAssistant={isReadOnlyAssistant}
        isCreating={isCreating}
        showSkills={showSkills}
        defaultModelMode={defaultModelMode}
        setDefaultModelMode={setDefaultModelMode}
        defaultModelValue={defaultModelValue}
        setDefaultModelValue={setDefaultModelValue}
        defaultPermissionMode={defaultPermissionMode}
        setDefaultPermissionMode={setDefaultPermissionMode}
        defaultPermissionValue={defaultPermissionValue}
        setDefaultPermissionValue={setDefaultPermissionValue}
        defaultThoughtLevelMode={defaultThoughtLevelMode}
        setDefaultThoughtLevelMode={setDefaultThoughtLevelMode}
        defaultThoughtLevelValue={defaultThoughtLevelValue}
        setDefaultThoughtLevelValue={setDefaultThoughtLevelValue}
        defaultSkillsMode={defaultSkillsMode}
        setDefaultSkillsMode={setDefaultSkillsMode}
        defaultMcpMode={defaultMcpMode}
        setDefaultMcpMode={setDefaultMcpMode}
        modelOptions={modelOptions}
        permissionOptions={permissionOptions}
        showThoughtLevelDefault={thoughtLevelOption !== null}
        thoughtLevelOptions={thoughtLevelOptions}
        editableSkillOptions={editableSkillOptions}
        selectedSkillValues={selectedSkillValues}
        enabledMcpServers={availableMcpServers}
        unusableMcpIds={unusableMcpServerIds(availableMcpServers, editAgent === BUILTIN_AELIX_AGENT_ID)}
        selectedMcpIds={selectedMcpIds}
        setSelectedMcpIds={setSelectedMcpIds}
        handleSkillSelectionChange={handleSkillSelectionChange}
        selectedItemsLabel={selectedItemsLabel}
        autoDefaultOptionLabel={autoDefaultOptionLabel}
        autoModelOptionLabel={agent.profile?.value ? t('settings.aelixNative.assistantProfile.fromProfile') : undefined}
        readonlySelectionSummary={readonlySelectionSummary}
      />

      <RulesSection
        isReadOnly={isReadOnlyAssistant}
        promptViewMode={promptViewMode}
        setPromptViewMode={setPromptViewMode}
        rulesExpanded={rulesExpanded}
        setRulesExpanded={setRulesExpanded}
        rulesContainerHeight={rulesContainerHeight}
        editContext={editContext}
        setEditContext={setEditContext}
        readOnlyLabel={readOnlyLabel}
      />
    </div>
  );
};

export default AssistantEditorSections;
