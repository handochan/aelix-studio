/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import wordmarkDark from '@renderer/assets/logos/brand/wordmark-dark.svg';
import wordmarkLight from '@renderer/assets/logos/brand/wordmark-light.svg';
import { Divider, Typography, Button, Switch, Message } from '@arco-design/web-react';
import { Github, Right } from '@icon-park/react';
import React, { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import classNames from 'classnames';
import { useSettingsViewMode } from '../settingsViewContext';
import { isElectronDesktop, openExternalUrl } from '@/renderer/utils/platform';
import FeedbackReportModal from './FeedbackReportModal';
import { ipcBridge } from '@/common';
import { studioUpdatesEnabled } from '@/common/update/updatePolicy';
import { useOfflineMode } from '@/renderer/hooks/config/useOfflineMode';
import { getIncludePrerelease, runUpdateCheck } from '@/renderer/components/settings/checkForUpdatesShared';
import { UPDATE_AVAILABLE_EVENT } from '@/renderer/components/settings/useUpdateNotificationController';
import { IS_DISCONTINUED_BUILD } from '@/renderer/utils/discontinuedBuild';
import { OPEN_MIGRATION_DIALOG_EVENT } from '@/renderer/components/settings/UpdateMigrationDialog';
import {
  getUpdateReadyState,
  setUpdateReadyState,
  subscribeUpdateReadyState,
  type UpdateReadyState,
} from '@/renderer/components/settings/updateReadyState';

// __APP_VERSION__ is injected by electron.vite.config.ts `define:` from the
// repo-root package.json. The previous `import packageJson from
// '../../../../../../package.json'` resolved to packages/desktop/package.json
// which is a workspace placeholder permanently pinned at "0.0.0".
declare const __APP_VERSION__: string;

const STUDIO_RELEASES_URL = 'https://github.com/handochan/aelix-studio/releases';

type LinkItem =
  | { title: string; url: string; icon: React.ReactNode; onClick?: never }
  | { title: string; onClick: () => void; icon: React.ReactNode; url?: never };

const AboutModalContent: React.FC = () => {
  const { t, i18n } = useTranslation();
  const viewMode = useSettingsViewMode();
  const isPageMode = viewMode === 'page';
  const isElectron = isElectronDesktop();
  const updatesEnabled = IS_DISCONTINUED_BUILD || studioUpdatesEnabled(__APP_VERSION__);

  const [offline, setOffline] = useOfflineMode(isElectron);
  const offlineHintId = useId();
  const [offlineSaving, setOfflineSaving] = useState(false);
  const [autoCheck, setAutoCheck] = useState(true);
  const [autoCheckSaving, setAutoCheckSaving] = useState(false);
  const [includePrerelease, setIncludePrerelease] = useState(false);
  const [showFeedbackModal, setShowFeedbackModal] = useState(false);
  const [updateReadyState, setLocalUpdateReadyState] = useState<UpdateReadyState>(() => getUpdateReadyState());
  const [checking, setChecking] = useState(false);
  const updateReady = updatesEnabled && updateReadyState.ready;

  useEffect(() => {
    if (isElectron && updatesEnabled)
      void ipcBridge.systemSettings.getAutoUpdateEnabled
        .invoke()
        .then(setAutoCheck)
        .catch(() => {});
  }, [isElectron, updatesEnabled]);

  const changeOfflineMode = async (enabled: boolean) => {
    setOfflineSaving(true);
    try {
      const saved = await ipcBridge.systemSettings.setOfflineMode.invoke({ enabled });
      if (saved === false) throw new Error('Offline mode could not be saved');
      setOffline(enabled);
    } catch {
      Message.error(t('settings.offlineModeSaveFailed'));
    } finally {
      setOfflineSaving(false);
    }
  };

  const changeAutoCheck = async (enabled: boolean) => {
    setAutoCheckSaving(true);
    try {
      await ipcBridge.systemSettings.setAutoUpdateEnabled.invoke({ enabled });
      setAutoCheck(enabled);
    } catch {
      Message.error(t('settings.autoUpdateSaveFailed'));
    } finally {
      setAutoCheckSaving(false);
    }
  };

  useEffect(() => {
    const saved = localStorage.getItem('update.includePrerelease');
    setIncludePrerelease(saved === 'true');
  }, []);

  useEffect(() => subscribeUpdateReadyState(setLocalUpdateReadyState), []);

  const handlePrereleaseChange = (val: boolean) => {
    setIncludePrerelease(val);
    localStorage.setItem('update.includePrerelease', String(val));
  };

  const openLink = async (url: string) => {
    try {
      await openExternalUrl(url);
    } catch (error) {
      console.log('Failed to open link:', error);
    }
  };

  const checkUpdate = async () => {
    // Discontinued build: guide to the AionPro website instead of any in-app
    // version detection. Dead-branched out of normal builds by the flag.
    if (IS_DISCONTINUED_BUILD) {
      window.dispatchEvent(new CustomEvent(OPEN_MIGRATION_DIALOG_EVENT));
      return;
    }

    if (!updatesEnabled) return;
    if (updateReady) {
      if (updateReadyState.preparing) return;
      if (updateReadyState.filePath) {
        void ipcBridge.shell.openFile.invoke(updateReadyState.filePath);
        return;
      }
      setUpdateReadyState({ ...updateReadyState, preparing: true });
      void ipcBridge.autoUpdate.quitAndInstall.invoke().catch(() => {
        Message.error(t('update.errors.prepareInstallFailed'));
        setUpdateReadyState({ ...updateReadyState, preparing: false });
      });
      return;
    }

    if (offline !== false || offlineSaving || checking) return;
    setChecking(true);
    try {
      const outcome = await runUpdateCheck({
        includePrerelease: getIncludePrerelease(),
        fallbackVersion: __APP_VERSION__,
        checkFailedLabel: t('update.checkFailed'),
      });
      if (outcome.kind === 'available') {
        // Only reveal the bottom-right card once an update is confirmed; hand
        // over the already-fetched outcome so the card skips the checking flash.
        window.dispatchEvent(new CustomEvent(UPDATE_AVAILABLE_EVENT, { detail: outcome }));
      } else if (outcome.kind === 'upToDate') {
        Message.info(t('update.alreadyLatest'));
      } else {
        Message.error(outcome.message || t('update.checkFailed'));
      }
    } finally {
      setChecking(false);
    }
  };

  // The guides are in Korean and in English. This one leads to the others.
  const guide = i18n.language?.startsWith('ko') ? 'install.ko-KR.md' : 'install.md';
  const linkItems: LinkItem[] = [
    {
      title: t('settings.helpDocumentation'),
      url: `https://github.com/handochan/aelix-studio/blob/main/docs/guides/studio/${guide}`,
      icon: <Right theme='outline' size='16' className='rtl-mirror' />,
    },
    {
      title: t('settings.updateLog'),
      url: STUDIO_RELEASES_URL,
      icon: <Right theme='outline' size='16' className='rtl-mirror' />,
    },
    {
      title: t('settings.bugReport'),
      onClick: () => setShowFeedbackModal(true),
      icon: <Right theme='outline' size='16' className='rtl-mirror' />,
    },
    {
      title: t('settings.contactMe'),
      url: 'https://github.com/handochan/aelix-studio/issues',
      icon: <Right theme='outline' size='16' className='rtl-mirror' />,
    },
    {
      title: t('settings.officialWebsite'),
      url: 'https://github.com/handochan/aelix-studio',
      icon: <Right theme='outline' size='16' className='rtl-mirror' />,
    },
  ];

  return (
    <div className='flex flex-col h-full w-full'>
      {/* Content Area */}
      <div
        className={classNames(
          'flex-1 min-h-0 overflow-y-auto overflow-x-hidden px-24px',
          isPageMode && 'px-0 overflow-visible'
        )}
      >
        <div className='flex flex-col max-w-500px mx-auto'>
          {/* App Info Section */}
          <div className='flex flex-col items-center pb-24px'>
            <img src={wordmarkLight} alt='' className='mb-8px w-112px dark:hidden' />
            <img src={wordmarkDark} alt='' className='mb-8px hidden w-112px dark:block' />
            <Typography.Title heading={3} className='text-24px font-bold text-t-primary mb-8px'>
              {t('login.brand')}
            </Typography.Title>
            <Typography.Text className='text-14px text-t-secondary mb-12px text-center'>
              {t('settings.appDescription')}
            </Typography.Text>
            <div className='flex items-center justify-center gap-8px mb-16px'>
              <span className='px-10px py-4px rd-6px text-13px bg-fill-2 text-t-primary font-500'>
                v{__APP_VERSION__}
              </span>
              <div
                className='text-t-primary cursor-pointer hover:text-t-secondary transition-colors p-4px'
                onClick={() =>
                  openLink('https://github.com/handochan/aelix-studio').catch((error) =>
                    console.error('Failed to open link:', error)
                  )
                }
              >
                <Github theme='outline' size='20' />
              </div>
            </div>

            {/* Check Update Section */}
            {isElectron && (
              <div className='flex flex-col items-center gap-12px w-full max-w-300px bg-fill-2 p-16px rounded-lg'>
                {updatesEnabled && (
                  <div className='flex flex-col gap-8px w-full'>
                    <div className='flex items-center justify-between gap-8px'>
                      <Typography.Text>{t('settings.autoUpdateCheck')}</Typography.Text>
                      <Switch
                        aria-label={t('settings.autoUpdateCheck')}
                        checked={autoCheck}
                        loading={autoCheckSaving}
                        onChange={(enabled) => void changeAutoCheck(enabled)}
                      />
                    </div>
                    <Typography.Text className='text-12px text-t-secondary'>
                      {t('settings.autoUpdateCheckDescription')}
                    </Typography.Text>
                  </div>
                )}
                <div className='flex flex-col gap-8px w-full'>
                  <div className='flex items-center justify-between gap-8px'>
                    <Typography.Text>{t('settings.offlineMode')}</Typography.Text>
                    <Switch
                      data-testid='studio-offline-mode'
                      aria-label={t('settings.offlineMode')}
                      checked={offline === true}
                      disabled={offline === undefined}
                      loading={offlineSaving}
                      onChange={(enabled) => void changeOfflineMode(enabled)}
                    />
                  </div>
                  <Typography.Text className='text-12px text-t-secondary'>
                    {t('settings.offlineModeDescription')}
                    {updatesEnabled && offline && !updateReady && (
                      <>
                        {' '}
                        <span id={offlineHintId}>{t('settings.offlineUpdateHint')}</span>
                      </>
                    )}
                  </Typography.Text>
                </div>
                {updatesEnabled && (
                  <Button
                    type='primary'
                    long
                    loading={checking || updateReadyState.preparing}
                    disabled={updateReadyState.preparing || (!updateReady && (offline !== false || offlineSaving))}
                    aria-describedby={offline && !updateReady ? offlineHintId : undefined}
                    onClick={() => void checkUpdate()}
                  >
                    {updateReadyState.preparing
                      ? t('update.preparingInstall')
                      : updateReady
                        ? t('settings.updateReadyInstall', { version: updateReadyState.version })
                        : checking
                          ? t('settings.checkingForUpdates')
                          : t('settings.checkForUpdates')}
                  </Button>
                )}
                {updatesEnabled && (
                  <div className='flex items-center justify-between w-full'>
                    <Typography.Text className='text-12px text-t-secondary'>
                      {t('settings.includePrereleaseUpdates')}
                    </Typography.Text>
                    <Switch size='small' checked={includePrerelease} onChange={handlePrereleaseChange} />
                  </div>
                )}
                {!updatesEnabled && (
                  <div data-testid='studio-updates-closed' className='flex flex-col gap-8px w-full'>
                    <Typography.Text className='text-12px text-t-secondary'>
                      {t('update.inAppUpdatesDisabled')}
                    </Typography.Text>
                    <Button long onClick={() => void openLink(STUDIO_RELEASES_URL)}>
                      {t('update.downloadInstaller')}
                    </Button>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Divider */}
          <Divider className='my-16px' />

          {/* Links Section */}
          <div className='flex flex-col gap-4px pt-8px'>
            {linkItems.map((item, index) => (
              <div
                key={index}
                className='flex items-center justify-between px-16px py-12px rd-8px hover:bg-fill-2 transition-all cursor-pointer group'
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  if ('url' in item) {
                    openLink(item.url).catch((error) => console.error('Failed to open link:', error));
                  } else {
                    item.onClick();
                  }
                }}
              >
                <Typography.Text className='text-14px text-t-primary'>{item.title}</Typography.Text>
                <div className='text-t-secondary group-hover:text-t-primary transition-colors'>{item.icon}</div>
              </div>
            ))}
          </div>
        </div>
      </div>
      <FeedbackReportModal visible={showFeedbackModal} onCancel={() => setShowFeedbackModal(false)} />
    </div>
  );
};

export default AboutModalContent;
