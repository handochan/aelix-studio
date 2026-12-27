/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ExtensionSource } from '@aionui/web-host';
import { Alert, Button, Checkbox, Input, Modal, Tabs, Tooltip } from '@arco-design/web-react';
import { FolderOpen } from '@icon-park/react';
import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { failureKey } from '../messages';
import { gateWhile, runFlow } from '../state/flow';
import { withoutUserPart } from '../state/secrets';
import { firstClicksOnly } from './questions';

export type InstallTab = 'index' | 'git' | 'file';

/** What the dialog opens with: a tab, and a package name for "install another version". */
export type InstallPreset = { tab: InstallTab; name?: string };

type Props = {
  visible: boolean;
  preset?: InstallPreset;
  /** Name and Git installs are allowed (settings and Studio policy). */
  onlineAllowed: boolean;
  onlineLocked: boolean;
  /**
   * The host is Windows, where Git installs are not offered yet; undefined while that is not
   * known. The Git tab is on only once the host is known not to be Windows.
   */
  windows: boolean | undefined;
  /** The proxy online installs use, or null for a direct connection. */
  proxy: string | null;
  /** Choose a wheel on the host: the OS dialog in the app, the host file picker in the WebUI. */
  pickWheel: () => Promise<string | undefined>;
  /**
   * Installing into the user's terminal CLI (Studio #165): the masked location of that
   * environment, and whether private Git is on. Git subdirectories, and any Git install while
   * private Git is on, are not offered there yet and say so.
   */
  terminal?: { location: string; privateGit: boolean };
  onCancel: () => void;
  onSubmit: (source: ExtensionSource) => void;
};

/** The directory of a host path, whichever separator the host uses. */
const directoryOf = (file: string): string => file.replace(/[\\/][^\\/]*$/, '');

/** The install dialog: by name from a package index, from Git, or from a wheel file on the host. */
const InstallModal: React.FC<Props> = ({
  visible,
  preset,
  onlineAllowed,
  onlineLocked,
  windows,
  proxy,
  pickWheel,
  terminal,
  onCancel,
  onSubmit,
}) => {
  const { t } = useTranslation();
  const [tab, setTab] = useState<InstallTab>('index');
  const [name, setName] = useState('');
  const [version, setVersion] = useState('');
  const [indexUrl, setIndexUrl] = useState('');
  const [gitUrl, setGitUrl] = useState('');
  const [subdirectory, setSubdirectory] = useState('');
  const [wheel, setWheel] = useState('');
  const [useFolder, setUseFolder] = useState(false);

  /** Changes each time the dialog opens or closes: a file chosen for one opening fills no other. */
  const opening = useRef(0);
  useEffect(() => {
    opening.current += 1;
  }, [visible]);

  const chooseWheel = (): Promise<void> =>
    runFlow(async () => {
      const mine = opening.current;
      const picked = await gateWhile(() => opening.current === mine)(pickWheel());
      // Checked again right where it is used: the dialog may have closed and opened since.
      if (picked && opening.current === mine) setWheel(picked);
    });

  useEffect(() => {
    if (!visible) return;
    const first: InstallTab = onlineAllowed ? (preset?.tab ?? 'index') : 'file';
    setTab(first === 'git' && windows !== false ? 'index' : first);
    setName(preset?.name ?? '');
    setVersion('');
  }, [visible, preset, onlineAllowed, windows]);

  const gitOff = windows !== false;

  /**
   * The URL fields keep no user name or password once the dialog is sent or closed: what was
   * typed for this install is not there the next time it opens.
   */
  const forgetUserParts = (): void => {
    setGitUrl((url) => withoutUserPart(url.trim()));
    setIndexUrl((url) => withoutUserPart(url.trim()));
  };
  const close = (): void => {
    forgetUserParts();
    onCancel();
  };
  const privateGitBlocks = terminal?.privateGit === true;
  const gitBlocked = gitOff || !onlineAllowed || privateGitBlocks;
  const source = ((): ExtensionSource | undefined => {
    const index = indexUrl.trim() ? { indexUrl: indexUrl.trim() } : {};
    if (tab === 'index' && onlineAllowed && name.trim())
      return { kind: 'index', name: name.trim(), ...(version.trim() ? { version: version.trim() } : {}), ...index };
    if (tab === 'git' && !gitBlocked && gitUrl.trim())
      return {
        kind: 'git',
        url: gitUrl.trim(),
        ...(subdirectory.trim() && !terminal ? { subdirectory: subdirectory.trim() } : {}),
        ...index,
      };
    if (tab === 'file' && wheel.trim())
      return { kind: 'file', path: wheel.trim(), ...(useFolder ? { folder: directoryOf(wheel.trim()) } : {}) };
    return undefined;
  })();

  const onlineNotice = (
    <Alert
      type='info'
      content={
        <div className='flex flex-col gap-4px'>
          <span>{t('settings.agentExtensions.install.onlineNotice')}</span>
          <span>
            {proxy
              ? t('settings.agentExtensions.install.proxyNotice', { proxy })
              : t('settings.agentExtensions.install.directNotice')}
          </span>
        </div>
      }
    />
  );
  const offline = !onlineAllowed && (
    <Alert
      type='warning'
      content={t(onlineLocked ? 'settings.offlineInstallHint' : 'settings.agentExtensions.install.onlineDisabled')}
    />
  );
  const indexField = (
    <Input
      value={indexUrl}
      onChange={setIndexUrl}
      placeholder={t('settings.agentExtensions.install.indexUrlPlaceholder')}
      aria-label={t('settings.agentExtensions.install.indexUrl')}
    />
  );

  return (
    <Modal
      {...firstClicksOnly}
      visible={visible}
      style={{ maxWidth: '92vw' }}
      title={t(terminal ? 'settings.agentExtensions.terminal.installTitle' : 'settings.agentExtensions.install.title')}
      onCancel={close}
      unmountOnExit
      footer={
        <>
          <Button onClick={close}>{t('settings.agentExtensions.actions.cancel')}</Button>
          <Button
            type='primary'
            disabled={!source}
            onClick={() => {
              if (!source) return;
              forgetUserParts();
              onSubmit(source);
            }}
            data-testid='install-submit'
          >
            {t('settings.agentExtensions.actions.install')}
          </Button>
        </>
      }
    >
      {terminal && (
        <div
          dir='ltr'
          className='pb-8px text-12px font-mono text-t-secondary break-all'
          data-testid='install-terminal-location'
        >
          {terminal.location}
        </div>
      )}
      <Tabs activeTab={tab} onChange={(key) => setTab(key as InstallTab)}>
        <Tabs.TabPane key='index' title={t('settings.agentExtensions.install.tabs.index')}>
          <div className='flex flex-col gap-12px pt-8px'>
            {offline || onlineNotice}
            <Input
              value={name}
              onChange={setName}
              disabled={!onlineAllowed}
              placeholder={t('settings.agentExtensions.install.namePlaceholder')}
              aria-label={t('settings.agentExtensions.install.name')}
              data-testid='install-name'
            />
            <Input
              value={version}
              onChange={setVersion}
              disabled={!onlineAllowed}
              placeholder={t('settings.agentExtensions.install.versionPlaceholder')}
              aria-label={t('settings.agentExtensions.install.version')}
            />
            {onlineAllowed && indexField}
          </div>
        </Tabs.TabPane>
        <Tabs.TabPane
          key='git'
          disabled={gitOff}
          title={
            windows === true ? (
              // The helper's own refusal on this platform, said before it is asked.
              <Tooltip content={t(failureKey('UNSUPPORTED_PLATFORM'))}>
                <span data-testid='install-git-tab'>{t('settings.agentExtensions.install.tabs.git')}</span>
              </Tooltip>
            ) : (
              <span data-testid='install-git-tab'>{t('settings.agentExtensions.install.tabs.git')}</span>
            )
          }
        >
          <div className='flex flex-col gap-12px pt-8px'>
            {offline || onlineNotice}
            <Input
              value={gitUrl}
              onChange={setGitUrl}
              disabled={gitBlocked}
              placeholder={t('settings.agentExtensions.install.gitUrlPlaceholder')}
              aria-label={t('settings.agentExtensions.install.gitUrl')}
              data-testid='install-git-url'
            />
            {terminal && (
              <Alert
                type={privateGitBlocks ? 'warning' : 'info'}
                // The helper's own refusals, said before it is asked.
                content={t(failureKey(privateGitBlocks ? 'TERMINAL_PRIVATE_GIT' : 'TERMINAL_GIT_SUBDIRECTORY'))}
                data-testid='install-terminal-git'
              />
            )}
            <Input
              value={terminal ? '' : subdirectory}
              onChange={setSubdirectory}
              disabled={gitBlocked || terminal !== undefined}
              placeholder={t('settings.agentExtensions.install.subdirectoryPlaceholder')}
              aria-label={t('settings.agentExtensions.install.subdirectory')}
            />
            {!gitBlocked && indexField}
          </div>
        </Tabs.TabPane>
        <Tabs.TabPane key='file' title={t('settings.agentExtensions.install.tabs.file')}>
          <div className='flex flex-col gap-12px pt-8px'>
            <Alert
              type='info'
              content={t(onlineLocked ? 'settings.offlineInstallHint' : 'settings.agentExtensions.install.fileNotice')}
            />
            <div className='flex gap-8px'>
              <Input
                value={wheel}
                onChange={setWheel}
                placeholder={t('settings.agentExtensions.install.wheelPlaceholder')}
                aria-label={t('settings.agentExtensions.install.wheel')}
                data-testid='install-wheel'
              />
              <Button
                icon={<FolderOpen theme='outline' size='14' fill='currentColor' />}
                onClick={() => void chooseWheel()}
                data-testid='install-pick-wheel'
              >
                {t('settings.agentExtensions.install.choose')}
              </Button>
            </div>
            <Checkbox checked={useFolder} onChange={setUseFolder}>
              {t('settings.agentExtensions.install.folderOption')}
            </Checkbox>
          </div>
        </Tabs.TabPane>
      </Tabs>
    </Modal>
  );
};

export default InstallModal;
