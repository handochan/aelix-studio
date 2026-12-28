import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { resolveLocaleKey } from '@/common/utils';
import { isAionrsAssistant } from '@/common/types/agent/assistantTypes';
import { aelixProfileProblem, useAelixProfiles } from '@/renderer/hooks/assistant/useAelixProfiles';
import { useAionCliWithoutModel } from '@/renderer/hooks/assistant/useAionCliModel';
import { useConversationAssistants } from '@renderer/pages/conversation/hooks/useConversationAssistants';
import {
  assistantToOption,
  filterTeamSupportedAssistants,
  type TeamAssistantOption,
} from '../components/assistantSelectUtils';

export function useTeamAssistantOptions(locale = 'en-US'): {
  assistants: TeamAssistantOption[];
  loading: boolean;
  error: unknown;
  filterByQuery: (query: string) => TeamAssistantOption[];
} {
  const result = useConversationAssistants() as {
    presetAssistants?: Parameters<typeof assistantToOption>[0][];
    loading?: boolean;
    isLoading?: boolean;
    error?: unknown;
  };
  const { t } = useTranslation();
  const localeKey = resolveLocaleKey(locale);
  const profiles = useAelixProfiles(Boolean(result.presetAssistants?.some((assistant) => assistant.aelix_profile)));
  const aionCliWithoutModel = useAionCliWithoutModel();
  const assistants = useMemo(
    () =>
      filterTeamSupportedAssistants(
        (result.presetAssistants ?? []).map((assistant) => {
          const option = assistantToOption(assistant, localeKey);
          const problem = assistant.aelix_profile && aelixProfileProblem(assistant.aelix_profile, profiles, t);
          // A member that could not start its session is refused here, where the reason can be shown.
          if (problem) {
            option.team_selectable = false;
            option.team_block_reason = problem;
          } else if (aionCliWithoutModel && isAionrsAssistant(assistant)) {
            option.team_selectable = false;
            option.team_block_reason = t('settings.noConfiguredModels');
            option.block_note = t('cron.page.form.aionrsNoProvider');
          }
          return option;
        })
      ),
    [result.presetAssistants, localeKey, profiles, aionCliWithoutModel, t]
  );
  const filterByQuery = useMemo(
    () => (query: string) => {
      const q = query.trim().toLowerCase();
      if (!q) return assistants;
      return assistants.filter((assistant) => assistant.name.toLowerCase().includes(q));
    },
    [assistants]
  );

  return {
    assistants,
    loading: Boolean(result.loading ?? result.isLoading),
    error: result.error,
    filterByQuery,
  };
}
