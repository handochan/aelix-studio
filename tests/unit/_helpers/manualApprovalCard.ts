import type { IConfirmation } from '@/common/chat/chatLib';
import manualApproval from '@/renderer/services/runtime/NativeResources/acp-manual-approval-v1.json';
import d16 from '@/renderer/services/runtime/NativeResources/studio-7-d16-v1.json';

const { projectCardConsent: project } = manualApproval;

/**
 * The pinned examples fix each card's description, consent and choices. Titles, kinds and choice names come
 * from the ACP producers at the same commit (`runtime/profile_reselection.py`, `session.py`).
 */
const CARDS = {
  profile: {
    title: 'Use the changed profile?',
    command_type: 'read',
    lines: manualApproval.profileCardDescription,
    choices: ['Use this profile once', 'Restore the original profile'],
  },
  project: {
    title: 'Create project settings?',
    command_type: 'edit',
    lines: [
      d16.find(({ id }) => id === 'project-file-consent')!.nativeConfirm!.title,
      'Permission mode: Ask (unchanged). Writes need approval: yes (unchanged).',
      `Selections (${project.kind}): turn on ${JSON.stringify(project.turnOn)}; turn off ${JSON.stringify(project.turnOff)}.`,
    ],
    choices: ['Create once', 'Decline'],
  },
};

/** The Confirmation the Host publishes for a manual card: it forwards no `consent` object and no action. */
export function hostManualCard(purpose: keyof typeof CARDS, id: string): IConfirmation<string> {
  const { title, command_type, lines, choices } = CARDS[purpose];
  return {
    id,
    call_id: id,
    title,
    command_type,
    description: lines.join('\n'),
    options: manualApproval.choices.map(({ optionId }, index) => ({ label: choices[index], value: optionId })),
  };
}
