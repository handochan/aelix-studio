/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import GuidActionRow from '@/renderer/pages/guid/components/GuidActionRow';
import type { IMcpServer } from '@/common/config/storage';
import type { MobileActionSheetEntry } from '@/renderer/components/chat/MobileActionSheet';
import { ipcBridge } from '@/common';

const environment = vi.hoisted(() => ({ isMobile: false, isDesktop: true }));

vi.mock('@/common', () => ({
  ipcBridge: {
    dialog: {
      showOpen: { invoke: vi.fn().mockResolvedValue([]) },
    },
  },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key,
  }),
}));

vi.mock('@/renderer/hooks/context/LayoutContext', () => ({
  useLayoutContext: () => ({ isMobile: environment.isMobile }),
}));

vi.mock('@/renderer/components/agent/AgentModeSelector', () => ({
  default: () => <div data-testid='agent-mode-selector' />,
}));

vi.mock('@/renderer/components/chat/MobileActionSheet', () => ({
  default: ({ entries }: { entries: MobileActionSheetEntry[] }) => (
    <div data-testid='mobile-action-sheet'>
      {entries.map((entry) => (
        <div key={entry.key}>
          <button type='button' data-testid={entry.key} data-meta={entry.meta} onClick={entry.onClick}>
            {entry.label}
          </button>
          {entry.key === 'mcp' &&
            entry.submenu?.options.map((option) => (
              <div key={option.key} data-testid={`sheet-${option.key}`} aria-disabled={option.disabled}>
                {option.label} {option.description}
              </div>
            ))}
        </div>
      ))}
    </div>
  ),
}));

vi.mock('@/renderer/services/FileService', () => ({
  getCleanFileNames: (files: string[]) => files,
  FileService: { processDroppedFiles: vi.fn().mockResolvedValue([]) },
}));

vi.mock('@/renderer/utils/platform', () => ({
  isElectronDesktop: () => environment.isDesktop,
}));

vi.mock('@icon-park/react', () => {
  const Icon = () => <span aria-hidden='true' />;
  return {
    ArrowUp: Icon,
    Brain: Icon,
    FolderOpen: Icon,
    FolderUpload: Icon,
    Lightning: Icon,
    Paperclip: Icon,
    Plus: Icon,
    Search: Icon,
    Shield: Icon,
    UploadOne: Icon,
  };
});

vi.mock('@arco-design/web-react', () => {
  const Menu = Object.assign(
    ({ children, className }: { children?: React.ReactNode; className?: string }) => (
      <div data-testid='dropdown-menu' className={className}>
        {children}
      </div>
    ),
    {
      Item: ({
        children,
        className,
        disabled,
        onClick,
      }: {
        children?: React.ReactNode;
        className?: string;
        disabled?: boolean;
        onClick?: (e: React.MouseEvent) => void;
      }) => (
        <div role='menuitem' className={className} aria-disabled={disabled} onClick={disabled ? undefined : onClick}>
          {children}
        </div>
      ),
      // SubMenu renders both the title row and its children so tests can inspect both levels.
      SubMenu: ({ children, title }: { children?: React.ReactNode; title?: React.ReactNode }) => (
        <div role='group'>
          <div data-testid='submenu-title'>{title}</div>
          <div data-testid='submenu-body'>{children}</div>
        </div>
      ),
    }
  );
  return {
    Button: ({
      children,
      disabled,
      onClick,
      ...props
    }: {
      children?: React.ReactNode;
      disabled?: boolean;
      onClick?: () => void;
      [key: string]: unknown;
    }) => (
      <button type='button' disabled={disabled} onClick={onClick} {...props}>
        {children}
      </button>
    ),
    Checkbox: ({
      children,
      checked,
      disabled,
      onChange,
    }: {
      children?: React.ReactNode;
      checked?: boolean;
      disabled?: boolean;
      onChange?: () => void;
    }) => (
      <label>
        <input type='checkbox' checked={checked ?? false} disabled={disabled} onChange={() => onChange?.()} />
        {children}
      </label>
    ),
    Dropdown: ({ children, droplist }: { children?: React.ReactNode; droplist?: React.ReactNode }) => (
      <div>
        {children}
        {droplist}
      </div>
    ),
    Menu,
    Message: { success: vi.fn(), error: vi.fn() },
    Tooltip: ({
      children,
      content,
      disabled,
    }: {
      children?: React.ReactNode;
      content?: React.ReactNode;
      disabled?: boolean;
    }) => <span data-tooltip={disabled ? undefined : (content as string | undefined)}>{children}</span>,
  };
});

const makeSkills = (count: number) =>
  Array.from({ length: count }, (_, i) => ({ name: `skill-${i}`, description: '', isAuto: false }));

const makeMcpServers = (count: number): IMcpServer[] =>
  Array.from({ length: count }, (_, i) => ({ id: `mcp-${i}`, name: `server-${i}` }) as IMcpServer);

const renderActionRow = (overrides: Partial<React.ComponentProps<typeof GuidActionRow>> = {}) =>
  render(
    <GuidActionRow
      files={[]}
      onFilesUploaded={vi.fn()}
      modelSelectorNode={null}
      isGeminiMode={false}
      modelList={[]}
      current_model={undefined}
      setCurrentModel={vi.fn()}
      currentAcpCachedModelInfo={null}
      selectedAcpModel={null}
      setSelectedAcpModel={vi.fn()}
      selectedMode=''
      onModeSelect={vi.fn()}
      allSkills={makeSkills(8)}
      disabledBuiltinSkills={[]}
      enabledSkills={[]}
      onToggleSkill={vi.fn()}
      mcpServers={makeMcpServers(8)}
      selectedMcpServerIds={[]}
      onToggleMcpServer={vi.fn()}
      loading={false}
      isButtonDisabled={false}
      onSend={vi.fn()}
      {...overrides}
    />
  );

describe('GuidActionRow send gating', () => {
  beforeEach(() => {
    environment.isMobile = false;
  });

  it('lets the page answer a press on the pale arrow, and shows no tooltip over that answer', () => {
    const onSend = vi.fn();
    const held = { isButtonDisabled: true, sendDisabledHint: 'Pick a model first', onSend };
    renderActionRow(held).unmount();
    renderActionRow({ ...held, sendHintShown: true });
    const wrapper = screen.getByTestId('guid-send-hint');
    fireEvent.click(wrapper);
    expect(onSend).toHaveBeenCalledOnce();
    expect(screen.getByTestId('guid-send-btn')).toHaveClass('pointer-events-none');
    expect(wrapper.parentElement).not.toHaveAttribute('data-tooltip');
    expect(screen.getByTestId('guid-send-btn')).toHaveAttribute('aria-describedby');
  });

  it('answers a press on an active arrow once', () => {
    const onSend = vi.fn();
    renderActionRow({ isButtonDisabled: false, onSend });
    fireEvent.click(screen.getByTestId('guid-send-btn'));
    expect(onSend).toHaveBeenCalledOnce();
  });

  it('explains a disabled Send on hover and shows no hint otherwise', () => {
    const { rerender } = renderActionRow({ isButtonDisabled: true, sendDisabledHint: 'Pick a model first' });
    const send = screen.getByTestId('guid-send-btn');
    expect(send).toBeDisabled();
    expect(screen.getByTestId('guid-send-hint').parentElement).toHaveAttribute('data-tooltip', 'Pick a model first');
    // Assistive technology reads the reason from the button itself.
    const describedBy = send.getAttribute('aria-describedby');
    expect(describedBy && document.getElementById(describedBy)).toHaveTextContent('Pick a model first');
    rerender(
      <GuidActionRow
        files={[]}
        onFilesUploaded={vi.fn()}
        modelSelectorNode={null}
        isGeminiMode={false}
        modelList={[]}
        current_model={undefined}
        setCurrentModel={vi.fn()}
        currentAcpCachedModelInfo={null}
        selectedAcpModel={null}
        setSelectedAcpModel={vi.fn()}
        selectedMode=''
        onModeSelect={vi.fn()}
        allSkills={[]}
        disabledBuiltinSkills={[]}
        enabledSkills={[]}
        onToggleSkill={vi.fn()}
        mcpServers={[]}
        selectedMcpServerIds={[]}
        onToggleMcpServer={vi.fn()}
        loading={false}
        isButtonDisabled={false}
        onSend={vi.fn()}
      />
    );
    expect(screen.getByTestId('guid-send-hint').parentElement).not.toHaveAttribute('data-tooltip');
    expect(screen.getByTestId('guid-send-btn')).not.toHaveAttribute('aria-describedby');
  });

  it('sends the mobile model entry to the providers when there is nothing to pick', () => {
    environment.isMobile = true;
    const onAddModel = vi.fn();
    renderActionRow({
      currentAcpCachedModelInfo: { current_model_id: null, current_model_label: null, available_models: [] },
      modelSelectionRequired: true,
      modelSetupRequired: true,
      onAddModel,
    });
    const entry = screen.getByTestId('model');
    expect(entry).toHaveAttribute('data-meta', 'settings.pleaseSelectProvider');
    fireEvent.click(entry);
    expect(onAddModel).toHaveBeenCalledOnce();
  });

  it('asks for a model in the mobile sheet instead of naming the first advertised one', () => {
    environment.isMobile = true;
    const currentAcpCachedModelInfo = {
      current_model_id: 'fixture/one',
      current_model_label: 'Loopback one',
      available_models: [
        { id: 'fixture/one', label: 'Loopback one' },
        { id: 'fixture/two', label: 'Loopback two' },
      ],
    };
    renderActionRow({ currentAcpCachedModelInfo, modelSelectionRequired: true });
    expect(screen.getByTestId('model')).toHaveAttribute('data-meta', 'conversation.welcome.selectModel');
  });
});

describe('GuidActionRow permission mode on a phone', () => {
  const dynamicModes = [
    { value: 'default', label: 'Ask' },
    { value: 'yolo', label: 'Full auto' },
  ];

  it('shows on the page that the new chat will not ask, and leaves the asking mode in the sheet', () => {
    environment.isMobile = true;
    const modelSelectorNode = <span data-testid='model-selector' />;
    const { unmount } = renderActionRow({ dynamicModes, selectedMode: 'default', modelSelectorNode });
    expect(screen.queryByTestId('agent-mode-selector')).not.toBeInTheDocument();
    unmount();

    const fullAuto = renderActionRow({ dynamicModes, selectedMode: 'yolo', modelSelectorNode });
    expect(screen.getByTestId('agent-mode-selector')).toBeInTheDocument();
    expect(screen.queryByTestId('model-selector')).not.toBeInTheDocument();
    fullAuto.unmount();
    environment.isMobile = false;
  });

  it.each([
    ['auto', false],
    ['read-only', true],
    ['full-access', true],
  ])('says on the page when Codex starts in "%s", unless it is its own default: %s', (selectedMode, isShown) => {
    environment.isMobile = true;
    const codexModes = [
      { value: 'read-only', label: 'Read Only' },
      { value: 'auto', label: 'Default' },
      { value: 'full-access', label: 'Full Access' },
    ];
    const { unmount } = renderActionRow({ dynamicModes: codexModes, selectedMode });
    expect(screen.queryAllByTestId('agent-mode-selector')).toHaveLength(isShown ? 1 : 0);
    unmount();
    environment.isMobile = false;
  });

  it('keeps both selectors on the desktop in every mode', () => {
    environment.isMobile = false;
    const modelSelectorNode = <span data-testid='model-selector' />;
    for (const selectedMode of ['default', 'yolo']) {
      const { unmount } = renderActionRow({ dynamicModes, selectedMode, modelSelectorNode });
      expect(screen.getByTestId('agent-mode-selector')).toBeInTheDocument();
      expect(screen.getByTestId('model-selector')).toBeInTheDocument();
      unmount();
    }
    // An agent without modes still offers its models.
    renderActionRow({ dynamicModes: [], modelSelectorNode });
    expect(screen.getByTestId('model-selector')).toBeInTheDocument();
  });
});

describe('GuidActionRow model of an Aelix profile', () => {
  it('says in the mobile sheet that the profile sets the model until the user picks one', () => {
    environment.isMobile = true;
    const currentAcpCachedModelInfo = {
      current_model_id: null,
      current_model_label: null,
      available_models: [{ id: 'fixture/one', label: 'Loopback one' }],
    };
    const { unmount } = renderActionRow({ currentAcpCachedModelInfo, unpickedModelLabel: 'Set by the profile' });
    expect(screen.getByTestId('model')).toHaveAttribute('data-meta', 'Set by the profile');
    unmount();

    renderActionRow({
      currentAcpCachedModelInfo,
      unpickedModelLabel: 'Set by the profile',
      selectedAcpModel: 'fixture/one',
    });
    expect(screen.getByTestId('model')).toHaveAttribute('data-meta', 'Loopback one');
    environment.isMobile = false;
  });
});

describe('GuidActionRow skill/MCP submenu search', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    environment.isMobile = false;
    environment.isDesktop = true;
  });

  it('offers both host files and device upload in the mobile WebUI action sheet', () => {
    environment.isMobile = true;
    environment.isDesktop = false;
    renderActionRow({ allSkills: [], mcpServers: [] });

    expect(screen.getByTestId('attach-host-files')).toHaveTextContent('Add files');
    expect(screen.getByTestId('attach-my-device')).toHaveTextContent('Upload from device');
  });

  it('adds files selected from the host picker in mobile WebUI', async () => {
    environment.isMobile = true;
    environment.isDesktop = false;
    const onFilesPicked = vi.fn();
    vi.mocked(ipcBridge.dialog.showOpen.invoke).mockResolvedValue(['/host/project/a.txt']);
    renderActionRow({ allSkills: [], mcpServers: [], onFilesPicked });

    fireEvent.click(screen.getByTestId('attach-host-files'));

    await waitFor(() => expect(onFilesPicked).toHaveBeenCalledWith(['/host/project/a.txt']));
  });

  it('shows both search boxes when skills and MCP servers exceed the threshold', () => {
    renderActionRow();

    expect(screen.getByTestId('guid-skill-search')).toBeInTheDocument();
    expect(screen.getByTestId('guid-mcp-search')).toBeInTheDocument();
  });

  it('hides the search boxes when the lists are at or below the threshold', () => {
    renderActionRow({ allSkills: makeSkills(5), mcpServers: makeMcpServers(5) });

    expect(screen.queryByTestId('guid-skill-search')).not.toBeInTheDocument();
    expect(screen.queryByTestId('guid-mcp-search')).not.toBeInTheDocument();
    // Lists still render in full.
    expect(screen.getByText('skill-4')).toBeInTheDocument();
    expect(screen.getByText('server-4')).toBeInTheDocument();
  });

  it('filters skills case-insensitively and keeps other items hidden', () => {
    renderActionRow();

    fireEvent.change(screen.getByTestId('guid-skill-search'), { target: { value: 'SKILL-3' } });

    expect(screen.getByText('skill-3')).toBeInTheDocument();
    expect(screen.queryByText('skill-4')).not.toBeInTheDocument();
    // MCP list is untouched by the skill query.
    expect(screen.getByText('server-4')).toBeInTheDocument();
  });

  it('filters MCP servers independently from skills', () => {
    renderActionRow();

    fireEvent.change(screen.getByTestId('guid-mcp-search'), { target: { value: 'server-2' } });

    expect(screen.getByText('server-2')).toBeInTheDocument();
    expect(screen.queryByText('server-3')).not.toBeInTheDocument();
    expect(screen.getByText('skill-3')).toBeInTheDocument();
  });

  it('shows a server that the assistant cannot use, says why, and does not let it be picked', () => {
    const onToggleMcpServer = vi.fn();
    const servers = { mcpServers: makeMcpServers(2), unusableMcpServerIds: ['mcp-1'], onToggleMcpServer };
    const { unmount } = renderActionRow({ ...servers, allSkills: [] });
    const [usable, unusable] = ['server-0', 'server-1'].map(
      (name) => screen.getByText(name).closest('[role=menuitem]')!
    );
    expect(unusable).toHaveTextContent('mcp.notForAelix');
    expect(unusable).toHaveAttribute('aria-disabled', 'true');
    expect(within(unusable as HTMLElement).getByRole('checkbox')).toBeDisabled();
    expect(usable).not.toHaveTextContent('mcp.notForAelix');
    expect(within(usable as HTMLElement).getByRole('checkbox')).toBeEnabled();
    fireEvent.click(unusable);
    expect(onToggleMcpServer).not.toHaveBeenCalled();
    fireEvent.click(usable);
    expect(onToggleMcpServer).toHaveBeenCalledExactlyOnceWith('mcp-0');
    unmount();

    environment.isMobile = true;
    renderActionRow({ ...servers, allSkills: [] });
    environment.isMobile = false;
    expect(screen.getByTestId('sheet-mcp-1')).toHaveTextContent('server-1 mcp.notForAelix');
    expect(screen.getByTestId('sheet-mcp-1')).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByTestId('sheet-mcp-0')).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('shows an empty state when no skill matches', () => {
    renderActionRow();

    fireEvent.change(screen.getByTestId('guid-skill-search'), { target: { value: 'zzz' } });

    expect(screen.getByText('No matching skills.')).toBeInTheDocument();
  });

  it('shows an empty state when no MCP server matches', () => {
    renderActionRow();

    fireEvent.change(screen.getByTestId('guid-mcp-search'), { target: { value: 'zzz' } });

    expect(screen.getByText('No servers found matching your criteria')).toBeInTheDocument();
  });

  it('still toggles a skill from a filtered list', () => {
    const onToggleSkill = vi.fn();
    renderActionRow({ onToggleSkill });

    fireEvent.change(screen.getByTestId('guid-skill-search'), { target: { value: 'skill-3' } });
    fireEvent.click(screen.getByText('skill-3').closest('[role="menuitem"]')!);

    expect(onToggleSkill).toHaveBeenCalledWith('skill-3', false);
  });
});
