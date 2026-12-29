import { ipcBridge } from '@/common';
import { configService } from '@/common/config/configService';
import type { IMcpServer } from '@/common/config/storage';
import {
  BUILTIN_AELIX_AGENT_ID,
  supportsAelixProfiles,
  type AelixProfileRef,
  type Assistant,
  type AssistantDetail,
  type CreateAssistantRequest,
  type UpdateAssistantRequest,
} from '@/common/types/agent/assistantTypes';
import { parseError } from '@/common/utils';
import type { Message } from '@arco-design/web-react';
import type {
  AssistantListItem,
  BuiltinAutoSkill,
  MissingAssistantFields,
  PendingSkill,
  SkillInfo,
} from '@/renderer/pages/settings/AssistantSettings/types';
import { fetchProviders } from '@/renderer/hooks/agent/useModelProviderList';
import { aelixCanRun, aionCliCanAnswer, canMoveToAelix } from '@/renderer/hooks/assistant/useAionCliModel';
import { isButler } from '@/renderer/hooks/assistant/useButlerAvailability';
import { ensureBackendMcpCatalog } from '@/renderer/hooks/mcp/catalog';
import { unusableMcpServerIds } from '@/renderer/hooks/mcp/unusableServers';
import { getSkillImportErrorMessage } from '@/renderer/pages/settings/SkillsSettings/skillImportMessages';
import { emitter } from '@/renderer/utils/emitter';
import { assistantOrderAfterToggle, selectableAssistants } from '@/renderer/utils/model/assistantSelection';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { mutate as swrMutate } from 'swr';

type UseAssistantEditorParams = {
  localeKey: string;
  activeAssistant: AssistantListItem | null;
  setActiveAssistantId: (id: string | null) => void;
  loadAssistants: () => Promise<void>;
  assistants: AssistantListItem[];
  assistantOrder: readonly string[];
  setAssistantOrder: (nextOrder: readonly string[]) => Promise<void>;
  message: ReturnType<typeof Message.useMessage>[0];
};

type AssistantScalarDefaultMode = 'auto' | 'fixed';
type AssistantSkillsDefaultMode = 'auto' | 'fixed';
type AssistantMcpDefaultMode = 'auto' | 'fixed';

const NOTHING_MISSING: MissingAssistantFields = { name: false, agent: false };

const isBuiltinAssistant = (assistant: Assistant | null | undefined): boolean => assistant?.source === 'builtin';
const isGeneratedAssistant = (assistant: Assistant | null | undefined): boolean => assistant?.source === 'generated';

const resolveLocalizedRecommendedPrompts = (
  detail: Awaited<ReturnType<typeof ipcBridge.assistants.get.invoke>>,
  localeKey: string
): string[] => {
  return (
    detail.prompts.recommended_i18n?.[localeKey] ??
    detail.prompts.recommended_i18n?.['en-US'] ??
    detail.prompts.recommended ??
    []
  );
};

const resolveLocalizedProfileField = (
  baseValue: string | undefined,
  localizedValues: Record<string, string> | undefined,
  localeKey: string,
  fallbackValue = ''
): string => localizedValues?.[localeKey] ?? localizedValues?.['en-US'] ?? baseValue ?? fallbackValue;

/** The stored profile. The detail is fresher than the list; an older host sends the field in neither. */
const storedAelixProfile = (assistant: Assistant, detail?: AssistantDetail): AelixProfileRef | null =>
  (detail?.aelix_profile !== undefined ? detail.aelix_profile : assistant.aelix_profile) ?? null;

const copyName = (name: string): string => `${name} (Copy)`;

const agentsChosenByHand = (): string[] => configService.get('assistants.agentChosenByHand') ?? [];

const rememberAgentChosenByHand = (assistantId: string): void => {
  const chosen = agentsChosenByHand();
  if (chosen.includes(assistantId)) return;
  void configService.set('assistants.agentChosenByHand', [...chosen, assistantId]).catch((error) => {
    console.error('Failed to remember the agent chosen for an assistant:', error);
  });
};

/** What failed, and the reason that the Host gives. */
const failureText = (what: string, error: unknown): string => `${what}: ${parseError(error)}`;

const isAutoInjectedBuiltinSkill = (skill: SkillInfo): boolean => skill.source === 'builtin' && skill.is_auto_inject;

const deriveBuiltinAutoSkills = (skills: SkillInfo[]): BuiltinAutoSkill[] =>
  skills.filter(isAutoInjectedBuiltinSkill).map((skill) => ({
    name: skill.name,
    description: skill.description,
  }));

/**
 * Manages all assistant editing state and handlers:
 * create, edit, duplicate, save, delete, and toggle enabled.
 */
export const useAssistantEditor = ({
  localeKey,
  activeAssistant,
  setActiveAssistantId,
  loadAssistants,
  assistants,
  assistantOrder,
  setAssistantOrder,
  message,
}: UseAssistantEditorParams) => {
  const { t } = useTranslation();
  const previousLocaleKeyRef = useRef(localeKey);

  const [editVisible, setEditVisible] = useState(false);
  const [editName, setEditName] = useState('');
  const [editDescription, setEditDescription] = useState('');
  const [editContext, setEditContext] = useState('');
  const [editAvatar, setEditAvatar] = useState('');
  const [editAvatarPreview, setEditAvatarPreview] = useState<string | undefined>(undefined);
  const [editAgent, setEditAgentState] = useState<string>('');
  const [editAelixProfile, setEditAelixProfile] = useState<AelixProfileRef | null>(null);
  const [openedAelixProfile, setOpenedAelixProfile] = useState<AelixProfileRef | null>(null);
  const [editRecommendedPromptsText, setEditRecommendedPromptsText] = useState('');
  const [defaultModelMode, setDefaultModelMode] = useState<AssistantScalarDefaultMode>('auto');
  const [defaultModelValue, setDefaultModelValue] = useState('');
  const [defaultPermissionMode, setDefaultPermissionMode] = useState<AssistantScalarDefaultMode>('auto');
  const [defaultPermissionValue, setDefaultPermissionValue] = useState('');
  const [defaultThoughtLevelMode, setDefaultThoughtLevelMode] = useState<AssistantScalarDefaultMode>('auto');
  const [defaultThoughtLevelValue, setDefaultThoughtLevelValue] = useState('');
  const [defaultSkillsMode, setDefaultSkillsMode] = useState<AssistantSkillsDefaultMode>('fixed');
  const [defaultMcpMode, setDefaultMcpMode] = useState<AssistantMcpDefaultMode>('auto');
  const [availableMcpServers, setAvailableMcpServers] = useState<IMcpServer[]>([]);
  const [selectedMcpIds, setSelectedMcpIds] = useState<string[]>([]);
  // What the chosen agent cannot use is neither shown as selected nor saved, even if it was stored before.
  const usableMcpIds = useMemo(() => {
    const unusable = unusableMcpServerIds(availableMcpServers, editAgent === BUILTIN_AELIX_AGENT_ID);
    return selectedMcpIds.filter((id) => !unusable.includes(id));
  }, [availableMcpServers, editAgent, selectedMcpIds]);
  const [isCreating, setIsCreating] = useState(false);
  const [missingFields, setMissingFields] = useState<MissingAssistantFields>(NOTHING_MISSING);
  const [deleteConfirmVisible, setDeleteConfirmVisible] = useState(false);
  const [promptViewMode, setPromptViewMode] = useState<'edit' | 'preview'>('preview');

  const [availableSkills, setAvailableSkills] = useState<SkillInfo[]>([]);
  const [customSkills, setCustomSkills] = useState<string[]>([]);
  const [selectedSkills, setSelectedSkills] = useState<string[]>([]);
  const [pendingSkills, setPendingSkills] = useState<PendingSkill[]>([]);
  const [deletePendingSkillName, setDeletePendingSkillName] = useState<string | null>(null);
  const [deleteCustomSkillName, setDeleteCustomSkillName] = useState<string | null>(null);

  const [builtinAutoSkills, setBuiltinAutoSkills] = useState<BuiltinAutoSkill[]>([]);
  const [disabledBuiltinSkills, setDisabledBuiltinSkills] = useState<string[]>([]);

  const loadAssistantDetail = useCallback(
    async (assistantId: string) => ipcBridge.assistants.get.invoke({ id: assistantId, locale: localeKey }),
    [localeKey]
  );

  const refreshAssistantCatalog = useCallback(async () => {
    await Promise.all([loadAssistants(), swrMutate('assistants.list')]);
  }, [loadAssistants]);

  const refreshAssistantDetailCaches = useCallback(
    async (assistantId: string | null | undefined) => {
      if (!assistantId) return;
      await swrMutate(`guid.assistant.detail.${assistantId}.${localeKey}`);
    },
    [localeKey]
  );

  const loadEditorResources = useCallback(
    async (assistantId: string) => {
      const [detail, skillsList, mcpServers] = await Promise.all([
        loadAssistantDetail(assistantId),
        ipcBridge.fs.listAvailableSkills.invoke(),
        ensureBackendMcpCatalog().then(({ allServers }) => allServers),
      ]);
      return { detail, skillsList, autoSkills: deriveBuiltinAutoSkills(skillsList), mcpServers };
    },
    [loadAssistantDetail]
  );

  useEffect(() => {
    const localeChanged = previousLocaleKeyRef.current !== localeKey;
    previousLocaleKeyRef.current = localeKey;

    if (!localeChanged || !editVisible || isCreating || activeAssistant?.source !== 'builtin') {
      return;
    }

    let cancelled = false;

    void loadAssistantDetail(activeAssistant.id)
      .then((detail) => {
        if (cancelled) return;

        setEditName(
          resolveLocalizedProfileField(
            detail.profile.name,
            detail.profile.name_i18n,
            localeKey,
            activeAssistant.name_i18n?.[localeKey] || activeAssistant.name || ''
          )
        );
        setEditDescription(
          resolveLocalizedProfileField(
            detail.profile.description,
            detail.profile.description_i18n,
            localeKey,
            activeAssistant.description_i18n?.[localeKey] || activeAssistant.description || ''
          )
        );
        setEditContext(detail.rules.content || '');
        setEditRecommendedPromptsText(resolveLocalizedRecommendedPrompts(detail, localeKey).join('\n'));
      })
      .catch((error) => {
        console.error('Failed to refresh builtin assistant locale data:', error);
      });

    return () => {
      cancelled = true;
    };
  }, [activeAssistant, editVisible, isCreating, loadAssistantDetail, localeKey]);

  const resetSkillEditorState = useCallback(() => {
    setPendingSkills([]);
    setDeletePendingSkillName(null);
    setDeleteCustomSkillName(null);
    setSelectedSkills([]);
    setCustomSkills([]);
    setDisabledBuiltinSkills([]);
  }, []);

  const resetDefaultConfigState = useCallback(() => {
    setEditRecommendedPromptsText('');
    setDefaultModelMode('auto');
    setDefaultModelValue('');
    setDefaultPermissionMode('auto');
    setDefaultPermissionValue('');
    setDefaultThoughtLevelMode('auto');
    setDefaultThoughtLevelValue('');
    setDefaultSkillsMode('fixed');
    setDefaultMcpMode('auto');
    setSelectedMcpIds([]);
  }, []);

  const resetModelAndPermissionDefaults = useCallback(() => {
    setDefaultModelMode('auto');
    setDefaultModelValue('');
    setDefaultPermissionMode('auto');
    setDefaultPermissionValue('');
    setDefaultThoughtLevelMode('auto');
    setDefaultThoughtLevelValue('');
  }, []);

  const setEditAgent = useCallback(
    (nextAgent: string) => {
      if (editAgent === nextAgent) {
        return;
      }

      resetModelAndPermissionDefaults();
      setEditAgentState(nextAgent);
    },
    [editAgent, resetModelAndPermissionDefaults]
  );

  /** Fill the form with a stored reference, which stays the version to return to while it is open. */
  const openAelixProfile = useCallback((profile: AelixProfileRef | null) => {
    setOpenedAelixProfile(profile);
    setEditAelixProfile(profile);
  }, []);

  const chooseAelixProfile = useCallback(
    (profile: AelixProfileRef | null) => {
      setEditAelixProfile(profile);
      const nameAfter = ({ name }: AelixProfileRef) =>
        t('settings.aelixNative.assistantProfile.assistantName', { profile: name });
      const generated = editAelixProfile && nameAfter(editAelixProfile);
      // Studio's own name follows the profile. Without a profile the user has to name the assistant:
      // in most lists only the name tells it from one that has the restrictions of that profile.
      if (!editName.trim() || (generated && (editName === generated || editName === copyName(generated)))) {
        setEditName(profile ? nameAfter(profile) : '');
      }
    },
    [editAelixProfile, editName, t]
  );

  /** The user moves the assistant to another agent, and only Aelix can follow a profile. */
  const chooseAgent = useCallback(
    (nextAgent: string) => {
      if (nextAgent !== BUILTIN_AELIX_AGENT_ID && editAelixProfile) chooseAelixProfile(null);
      setEditAgent(nextAgent);
    },
    [chooseAelixProfile, editAelixProfile, setEditAgent]
  );

  /**
   * Whether an official assistant gets Aelix as its agent once the user starts to use it: it comes with
   * Aion CLI, which cannot answer without a model of its own. An agent that the user chose stays, and so
   * does the agent when the models cannot be read.
   */
  const needsAelix = async (assistant: AssistantListItem): Promise<boolean> => {
    if (!isBuiltinAssistant(assistant) || !canMoveToAelix(assistant, assistants)) return false;
    if (agentsChosenByHand().includes(assistant.id)) return false;
    try {
      return !aionCliCanAnswer(await fetchProviders());
    } catch (error) {
      console.error('Failed to read the models of Aion CLI:', error);
      return false;
    }
  };

  const handleEdit = async (assistant: AssistantListItem) => {
    setIsCreating(false);
    setMissingFields(NOTHING_MISSING);
    setActiveAssistantId(assistant.id);
    setEditVisible(true);
    setPromptViewMode(isBuiltinAssistant(assistant) ? 'preview' : 'edit');
    setEditName(assistant.name || '');
    setEditDescription(assistant.description || '');
    setEditAvatar(assistant.avatar || '');
    setEditAvatarPreview(undefined);
    setEditAgent(assistant.agent_id || '');
    openAelixProfile(storedAelixProfile(assistant));
    resetDefaultConfigState();
    resetSkillEditorState();

    try {
      const { detail, skillsList, autoSkills, mcpServers } = await loadEditorResources(assistant.id);
      setEditName(
        resolveLocalizedProfileField(detail.profile.name, detail.profile.name_i18n, localeKey, assistant.name || '')
      );
      setEditDescription(
        resolveLocalizedProfileField(
          detail.profile.description,
          detail.profile.description_i18n,
          localeKey,
          assistant.description || ''
        )
      );
      setEditAvatar(detail.profile.avatar || '');
      setEditAvatarPreview(undefined);
      setEditAgent(detail.engine.agent_id || assistant.agent_id || '');
      openAelixProfile(storedAelixProfile(assistant, detail));
      setEditContext(detail.rules.content || '');
      setEditRecommendedPromptsText(resolveLocalizedRecommendedPrompts(detail, localeKey).join('\n'));
      setDefaultModelMode(detail.defaults.model.mode === 'fixed' ? 'fixed' : 'auto');
      setDefaultModelValue(detail.defaults.model.value || '');
      setDefaultPermissionMode(detail.defaults.permission.mode === 'fixed' ? 'fixed' : 'auto');
      setDefaultPermissionValue(detail.defaults.permission.value || '');
      setDefaultThoughtLevelMode(detail.defaults.thought_level.mode === 'fixed' ? 'fixed' : 'auto');
      setDefaultThoughtLevelValue(detail.defaults.thought_level.value || '');
      setDefaultSkillsMode(detail.defaults.skills.mode === 'auto' ? 'auto' : 'fixed');
      setDefaultMcpMode(detail.defaults.mcps.mode === 'fixed' ? 'fixed' : 'auto');
      setSelectedMcpIds(detail.defaults.mcps.value ?? []);
      setAvailableSkills(skillsList);
      setBuiltinAutoSkills(autoSkills);
      setAvailableMcpServers(mcpServers);
      setSelectedSkills(detail.capabilities.default_skill_ids ?? []);
      setCustomSkills(isBuiltinAssistant(assistant) ? [] : (detail.capabilities.custom_skill_names ?? []));
      setDisabledBuiltinSkills(detail.capabilities.default_disabled_builtin_skill_ids ?? []);
    } catch (error) {
      console.error('Failed to load assistant detail:', error);
      setEditContext('');
      resetDefaultConfigState();
      setAvailableSkills([]);
      setBuiltinAutoSkills([]);
      setAvailableMcpServers([]);
      resetSkillEditorState();
    }
  };

  const handleCreate = async () => {
    setIsCreating(true);
    setMissingFields(NOTHING_MISSING);
    setActiveAssistantId(null);
    setEditVisible(true);
    setPromptViewMode('edit');
    setEditName('');
    setEditDescription('');
    setEditContext('');
    setEditAvatar('\u{1F916}');
    setEditAvatarPreview(undefined);
    setEditAgent(aelixCanRun(assistants) ? BUILTIN_AELIX_AGENT_ID : '');
    openAelixProfile(null);
    resetDefaultConfigState();
    resetSkillEditorState();

    try {
      const [skillsList, mcpServers] = await Promise.all([
        ipcBridge.fs.listAvailableSkills.invoke(),
        ensureBackendMcpCatalog().then(({ allServers }) => allServers),
      ]);
      setAvailableSkills(skillsList);
      setBuiltinAutoSkills(deriveBuiltinAutoSkills(skillsList));
      setAvailableMcpServers(mcpServers);
    } catch (error) {
      console.error('Failed to load skills:', error);
      setAvailableSkills([]);
      setBuiltinAutoSkills([]);
      setAvailableMcpServers([]);
    }
  };

  const handleDuplicate = async (assistant: AssistantListItem) => {
    setIsCreating(true);
    setMissingFields(NOTHING_MISSING);
    setActiveAssistantId(null);
    setEditVisible(true);
    setPromptViewMode('edit');
    setEditName(copyName(assistant.name_i18n?.[localeKey] || assistant.name));
    setEditDescription(assistant.description_i18n?.[localeKey] || assistant.description || '');
    setEditAvatar(assistant.avatar || '\u{1F916}');
    setEditAvatarPreview(undefined);
    setEditAgent(assistant.agent_id || '');
    openAelixProfile(storedAelixProfile(assistant));
    resetDefaultConfigState();
    resetSkillEditorState();

    try {
      const [{ detail, skillsList, autoSkills, mcpServers }, onAelix] = await Promise.all([
        loadEditorResources(assistant.id),
        needsAelix(assistant),
      ]);
      setEditContext(detail.rules.content || '');
      setEditRecommendedPromptsText(resolveLocalizedRecommendedPrompts(detail, localeKey).join('\n'));
      setDefaultModelMode(detail.defaults.model.mode === 'fixed' ? 'fixed' : 'auto');
      setDefaultModelValue(detail.defaults.model.value || '');
      setDefaultPermissionMode(detail.defaults.permission.mode === 'fixed' ? 'fixed' : 'auto');
      setDefaultPermissionValue(detail.defaults.permission.value || '');
      setDefaultThoughtLevelMode(detail.defaults.thought_level.mode === 'fixed' ? 'fixed' : 'auto');
      setDefaultThoughtLevelValue(detail.defaults.thought_level.value || '');
      if (onAelix) {
        // The model, the permission and the thought level belong to the agent.
        resetModelAndPermissionDefaults();
        setEditAgentState(BUILTIN_AELIX_AGENT_ID);
      }
      setDefaultSkillsMode(detail.defaults.skills.mode === 'auto' ? 'auto' : 'fixed');
      setDefaultMcpMode(detail.defaults.mcps.mode === 'fixed' ? 'fixed' : 'auto');
      setSelectedMcpIds(detail.defaults.mcps.value ?? []);
      setAvailableSkills(skillsList);
      setBuiltinAutoSkills(autoSkills);
      setAvailableMcpServers(mcpServers);
      setSelectedSkills(detail.capabilities.default_skill_ids ?? []);
      setCustomSkills(detail.capabilities.custom_skill_names ?? []);
      setDisabledBuiltinSkills(detail.capabilities.default_disabled_builtin_skill_ids ?? []);
    } catch (error) {
      console.error('Failed to load assistant content for duplication:', error);
      setEditContext('');
      resetDefaultConfigState();
      setAvailableSkills([]);
      setBuiltinAutoSkills([]);
      setAvailableMcpServers([]);
      resetSkillEditorState();
    }
  };

  const persistAssistantRules = useCallback(
    async (assistantId: string, rules: string) => {
      const trimmedRules = rules.trim();
      if (trimmedRules) {
        await ipcBridge.fs.writeAssistantRule.invoke({
          assistant_id: assistantId,
          locale: localeKey,
          content: rules,
        });
        return;
      }

      await ipcBridge.fs.deleteAssistantRule.invoke({ assistant_id: assistantId });
    },
    [localeKey]
  );

  const handleSave = async () => {
    try {
      if (!editName.trim() || !editAgent) {
        setMissingFields({ name: !editName.trim(), agent: !editAgent });
        return;
      }

      if (defaultModelMode === 'fixed' && !defaultModelValue.trim()) {
        message.error(
          t('settings.assistantDefaultModelRequired', {
            defaultValue: 'Please choose a default model when using a fixed value.',
          })
        );
        return;
      }

      if (defaultPermissionMode === 'fixed' && !defaultPermissionValue.trim()) {
        message.error(
          t('settings.assistantDefaultPermissionRequired', {
            defaultValue: 'Please choose a default permission when using a fixed value.',
          })
        );
        return;
      }

      if (defaultThoughtLevelMode === 'fixed' && !defaultThoughtLevelValue.trim()) {
        message.error(
          t('settings.assistantDefaultThoughtLevelRequired', {
            defaultValue: 'Please choose a default thought level when using a fixed value.',
          })
        );
        return;
      }

      if (pendingSkills.length > 0) {
        const skillsToImport = pendingSkills.filter(
          (pending) => !availableSkills.some((available) => available.name === pending.name)
        );

        for (const pendingSkill of skillsToImport) {
          try {
            await ipcBridge.fs.importSkills.invoke({ skill_path: pendingSkill.path });
          } catch (error) {
            console.error(`Failed to import skill "${pendingSkill.name}":`, error);
            message.error(getSkillImportErrorMessage(error, t));
            return;
          }
        }

        if (skillsToImport.length > 0) {
          const skillsList = await ipcBridge.fs.listAvailableSkills.invoke();
          setAvailableSkills(skillsList);
        }
      }

      const pendingSkillNames = pendingSkills.map((skill) => skill.name);
      const finalCustomSkills = Array.from(new Set([...customSkills, ...pendingSkillNames]));
      const recommendedPrompts = editRecommendedPromptsText
        .split('\n')
        .map((prompt) => prompt.trim())
        .filter(Boolean);
      const defaults = {
        model:
          defaultModelMode === 'fixed'
            ? { mode: 'fixed', value: defaultModelValue.trim() }
            : { mode: defaultModelMode },
        permission:
          defaultPermissionMode === 'fixed'
            ? { mode: 'fixed', value: defaultPermissionValue.trim() }
            : { mode: defaultPermissionMode },
        thought_level:
          defaultThoughtLevelMode === 'fixed'
            ? { mode: 'fixed', value: defaultThoughtLevelValue.trim() }
            : { mode: defaultThoughtLevelMode },
        skills: { mode: defaultSkillsMode, value: selectedSkills },
        mcps: { mode: defaultMcpMode, value: usableMcpIds },
      };
      const profile = supportsAelixProfiles(assistants) && {
        aelix_profile: editAgent === BUILTIN_AELIX_AGENT_ID ? editAelixProfile : null,
      };

      if (isCreating) {
        const createRequest: CreateAssistantRequest = {
          name: editName,
          description: editDescription || undefined,
          avatar: editAvatar || undefined,
          agent_id: editAgent || undefined,
          enabled_skills: selectedSkills,
          custom_skill_names: finalCustomSkills,
          disabled_builtin_skills: disabledBuiltinSkills.length > 0 ? disabledBuiltinSkills : undefined,
          recommended_prompts: recommendedPrompts,
          defaults,
          ...profile,
        };
        const created = await ipcBridge.assistants.create.invoke(createRequest);
        await persistAssistantRules(created.id, editContext);

        setActiveAssistantId(created.id);
        await refreshAssistantCatalog();
        message.success(t('common.createSuccess', { defaultValue: 'Created successfully' }));
      } else {
        if (!activeAssistant) return;

        let updateRequest: UpdateAssistantRequest;
        if (isBuiltinAssistant(activeAssistant)) {
          updateRequest = {
            id: activeAssistant.id,
            agent_id: editAgent || undefined,
            defaults: {
              model:
                defaultModelMode === 'fixed'
                  ? { mode: 'fixed', value: defaultModelValue.trim() }
                  : { mode: defaultModelMode },
              permission:
                defaultPermissionMode === 'fixed'
                  ? { mode: 'fixed', value: defaultPermissionValue.trim() }
                  : { mode: defaultPermissionMode },
              thought_level:
                defaultThoughtLevelMode === 'fixed'
                  ? { mode: 'fixed', value: defaultThoughtLevelValue.trim() }
                  : { mode: defaultThoughtLevelMode },
            },
          };
        } else if (isGeneratedAssistant(activeAssistant)) {
          updateRequest = {
            id: activeAssistant.id,
            description: editDescription || undefined,
            enabled_skills: selectedSkills,
            custom_skill_names: finalCustomSkills,
            disabled_builtin_skills: disabledBuiltinSkills.length > 0 ? disabledBuiltinSkills : undefined,
            recommended_prompts: recommendedPrompts,
            defaults,
          };
        } else {
          updateRequest = {
            id: activeAssistant.id,
            name: editName,
            description: editDescription || undefined,
            avatar: editAvatar || undefined,
            agent_id: editAgent || undefined,
            enabled_skills: selectedSkills,
            custom_skill_names: finalCustomSkills,
            disabled_builtin_skills: disabledBuiltinSkills.length > 0 ? disabledBuiltinSkills : undefined,
            recommended_prompts: recommendedPrompts,
            defaults,
            ...profile,
          };
        }
        await ipcBridge.assistants.update.invoke(updateRequest);
        if (isBuiltinAssistant(activeAssistant) && editAgent !== activeAssistant.agent_id) {
          rememberAgentChosenByHand(activeAssistant.id);
        }

        if (!isBuiltinAssistant(activeAssistant)) {
          await persistAssistantRules(activeAssistant.id, editContext);
        }

        await refreshAssistantCatalog();
        await refreshAssistantDetailCaches(activeAssistant.id);
        emitter.emit('chat.history.refresh');
        message.success(t('common.saveSuccess', { defaultValue: 'Saved successfully' }));
      }

      setEditVisible(false);
      setPendingSkills([]);
    } catch (error) {
      console.error('Failed to save assistant:', error);
      message.error(failureText(t('common.saveFailed', { defaultValue: 'Failed to save' }), error));
    }
  };

  const handleDeleteClick = () => {
    if (!activeAssistant) return;

    if (activeAssistant?.source !== 'user') {
      message.warning(t('settings.cannotDeleteBuiltin', { defaultValue: 'Cannot delete builtin assistants' }));
      return;
    }

    setDeleteConfirmVisible(true);
  };

  const handleDeleteRequest = (assistant: AssistantListItem) => {
    setActiveAssistantId(assistant.id);

    if (assistant.source !== 'user') {
      message.warning(t('settings.cannotDeleteBuiltin', { defaultValue: 'Cannot delete builtin assistants' }));
      return;
    }

    setDeleteConfirmVisible(true);
  };

  const handleDeleteConfirm = async () => {
    if (!activeAssistant) return;

    try {
      await ipcBridge.assistants.delete.invoke({ id: activeAssistant.id });
      await refreshAssistantCatalog();
      setDeleteConfirmVisible(false);
      setEditVisible(false);
      message.success(t('common.success', { defaultValue: 'Success' }));
    } catch (error) {
      console.error('Failed to delete assistant:', error);
      message.error(t('common.failed', { defaultValue: 'Failed' }));
    }
  };

  const handleToggleEnabled = async (assistant: AssistantListItem, enabled: boolean) => {
    const previousOrder = selectableAssistants(assistants, assistantOrder).map((item) => item.id);
    const nextOrder = assistantOrderAfterToggle(assistants, assistantOrder, assistant.id, enabled);
    let orderPersisted = false;

    try {
      await swrMutate(
        'assistants.list',
        (previousAssistants: Assistant[] | undefined) =>
          previousAssistants?.map((existingAssistant) =>
            existingAssistant.id === assistant.id ? { ...existingAssistant, enabled } : existingAssistant
          ),
        { revalidate: false }
      );
      await setAssistantOrder(nextOrder);
      orderPersisted = true;
      if (enabled && (await needsAelix(assistant))) {
        // Before the switch, because with a new agent the Host also writes a value of its own for the switch.
        await ipcBridge.assistants.update.invoke({ id: assistant.id, agent_id: BUILTIN_AELIX_AGENT_ID });
      }
      await ipcBridge.assistants.setState.invoke({ id: assistant.id, enabled });
      if (isButler(assistant)) {
        void configService.set('assistants.butlerSwitchedOn', enabled).catch((error) => {
          console.error('Failed to remember the choice for the Butler:', error);
        });
      }
      await refreshAssistantCatalog();
      await refreshAssistantDetailCaches(assistant.id);
    } catch (error) {
      console.error('Failed to toggle assistant:', error);
      if (orderPersisted) {
        try {
          await setAssistantOrder(previousOrder);
        } catch (rollbackError) {
          console.error('Failed to restore assistant order after toggle failure:', rollbackError);
        }
      }
      await refreshAssistantCatalog();
      message.error(failureText(t('common.failed', { defaultValue: 'Failed' }), error));
    }
  };

  return {
    editVisible,
    setEditVisible,
    editName,
    setEditName,
    editDescription,
    setEditDescription,
    editContext,
    setEditContext,
    editAvatar,
    setEditAvatar,
    editAvatarPreview,
    setEditAvatarPreview,
    editAgent,
    setEditAgent: chooseAgent,
    editAelixProfile,
    openedAelixProfile,
    chooseAelixProfile,
    editRecommendedPromptsText,
    setEditRecommendedPromptsText,
    defaultModelMode,
    setDefaultModelMode,
    defaultModelValue,
    setDefaultModelValue,
    defaultPermissionMode,
    setDefaultPermissionMode,
    defaultPermissionValue,
    setDefaultPermissionValue,
    defaultThoughtLevelMode,
    setDefaultThoughtLevelMode,
    defaultThoughtLevelValue,
    setDefaultThoughtLevelValue,
    defaultSkillsMode,
    setDefaultSkillsMode,
    defaultMcpMode,
    setDefaultMcpMode,
    availableMcpServers,
    selectedMcpIds: usableMcpIds,
    setSelectedMcpIds,
    isCreating,
    missingFields,
    deleteConfirmVisible,
    setDeleteConfirmVisible,
    promptViewMode,
    setPromptViewMode,
    availableSkills,
    setAvailableSkills,
    customSkills,
    setCustomSkills,
    selectedSkills,
    setSelectedSkills,
    pendingSkills,
    setPendingSkills,
    deletePendingSkillName,
    setDeletePendingSkillName,
    deleteCustomSkillName,
    setDeleteCustomSkillName,
    builtinAutoSkills,
    disabledBuiltinSkills,
    setDisabledBuiltinSkills,
    handleEdit,
    handleCreate,
    handleDuplicate,
    handleSave,
    handleDeleteClick,
    handleDeleteRequest,
    handleDeleteConfirm,
    handleToggleEnabled,
  };
};
