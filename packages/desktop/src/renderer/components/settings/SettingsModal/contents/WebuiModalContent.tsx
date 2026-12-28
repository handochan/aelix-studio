/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { WEBUI_DEFAULT_PORT } from '@/common/config/constants';
import { shell, webui, type IWebUIStartResult, type IWebUIStatus } from '@/common/adapter/ipcBridge';
import { isBackendHttpError } from '@/common/adapter/httpBridge';
import { configService } from '@/common/config/configService';
import AionModal from '@/renderer/components/base/AionModal';
import AionScrollArea from '@/renderer/components/base/AionScrollArea';
import { useButlerCanAnswer } from '@/renderer/hooks/assistant/useButlerAvailability';
import { useTalkToButler } from '@/renderer/hooks/assistant/useTalkToButler';
import ChannelDingTalkLogo from '@/renderer/assets/channel-logos/dingtalk.svg';
import ChannelDiscordLogo from '@/renderer/assets/channel-logos/discord.svg';
import ChannelLarkLogo from '@/renderer/assets/channel-logos/lark.svg';
import ChannelSlackLogo from '@/renderer/assets/channel-logos/slack.svg';
import ChannelTelegramLogo from '@/renderer/assets/channel-logos/telegram.svg';
import ChannelWecomLogo from '@/renderer/assets/channel-logos/wecom.svg';
import ChannelWeixinLogo from '@/renderer/assets/channel-logos/weixin.svg';
import { isElectronDesktop } from '@/renderer/utils/platform';
import { Alert, Button, Form, Input, Message, Switch, Tabs, Tooltip } from '@arco-design/web-react';
import { CheckOne, Communication, Copy, Earth, EditTwo, Refresh } from '@icon-park/react';
import React, { Suspense, useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatTime } from '@/renderer/services/i18n/format';
import { useSettingsViewMode } from '../settingsViewContext';

/**
 * 偏好设置行组件
 * Preference row component
 */
const PreferenceRow: React.FC<{
  label: string;
  description?: React.ReactNode;
  extra?: React.ReactNode;
  children: React.ReactNode;
}> = ({ label, description, extra, children }) => (
  <div className='flex items-center justify-between gap-12px py-12px'>
    <div className='min-w-0 flex-1'>
      <div className='flex items-center gap-8px'>
        <span className='text-14px text-t-primary'>{label}</span>
        {extra}
      </div>
      {description && <div className='text-12px text-t-tertiary mt-2px'>{description}</div>}
    </div>
    <div className='flex items-center shrink-0'>{children}</div>
  </div>
);

const CHANNEL_LOGOS = [
  { src: ChannelTelegramLogo, alt: 'Telegram' },
  { src: ChannelLarkLogo, alt: 'Lark' },
  { src: ChannelDingTalkLogo, alt: 'DingTalk' },
  { src: ChannelWeixinLogo, alt: 'WeChat' },
  { src: ChannelWecomLogo, alt: 'WeCom' },
  { src: ChannelSlackLogo, alt: 'Slack' },
  { src: ChannelDiscordLogo, alt: 'Discord' },
] as const;

const ChannelModalContentLazy = React.lazy(() => import('./channels/ChannelModalContent'));
const QRCodeSVGLazy = React.lazy(async () => {
  const mod = await import('qrcode.react');
  return { default: mod.QRCodeSVG };
});

const DESKTOP_WEBUI_ENABLED_KEY = 'webui.desktop.enabled';
const DESKTOP_WEBUI_ALLOW_REMOTE_KEY = 'webui.desktop.allowRemote';

/** 未打开的原因 / Why the WebUI is not open */
const CLOSED_BECAUSE = {
  password: 'settings.webui.closedPassword',
  port: 'settings.webui.closedPort',
  other: 'settings.webui.closedOther',
} as const;

/** 保存等待时间 / How long the Switches wait for the host to save a choice */
const SAVE_TIMEOUT_MS = 10_000;

type WebuiChoice = typeof DESKTOP_WEBUI_ENABLED_KEY | typeof DESKTOP_WEBUI_ALLOW_REMOTE_KEY;

/** 设置中是否保持开启 / Whether the WebUI, or its network access, is set to open at every launch */
const isSetToOpen = (choice: WebuiChoice): boolean => configService.get(choice) === true;

/** 二维码；没有 url 表示生成失败 / A sign-in QR code. Without a url, it could not be made */
type QrCode = { url?: string; expiresAt?: number };

/**
 * WebUI 设置内容组件
 * WebUI settings content component
 */
const WebuiModalContent: React.FC = () => {
  const { t, i18n } = useTranslation();
  const talkToButler = useTalkToButler();
  const butlerCanAnswer = useButlerCanAnswer();
  const viewMode = useSettingsViewMode();
  const isPageMode = viewMode === 'page';
  const [activeTab, setActiveTab] = useState<'webui' | 'channels'>('webui');

  // 检测是否在 Electron 桌面环境 / Check if running in Electron desktop environment
  const isDesktop = isElectronDesktop();

  const [status, setStatus] = useState<IWebUIStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [startLoading, setStartLoading] = useState(false);
  const port = WEBUI_DEFAULT_PORT;
  const [webuiEnabled, setWebuiEnabled] = useState(false);
  const [allowRemotePreference, setAllowRemotePreference] = useState(false);
  const [cachedPassword, setCachedPassword] = useState<string | null>(null);
  // 标记密码是否可以明文显示（首次启动且未复制过）/ Flag for plaintext password display (first startup and not copied)
  const [canShowPlainPassword, setCanShowPlainPassword] = useState(false);
  // 设置新密码弹窗 / Set new password modal
  const [setPasswordModalVisible, setSetPasswordModalVisible] = useState(false);
  const [passwordLoading, setPasswordLoading] = useState(false);
  const [setUsernameModalVisible, setSetUsernameModalVisible] = useState(false);
  const [usernameLoading, setUsernameLoading] = useState(false);
  const [form] = Form.useForm();
  const [usernameForm] = Form.useForm();

  // 二维码登录相关状态 / QR code login related state
  const [qrCode, setQrCode] = useState<QrCode | null>(null);
  const { url: qrUrl, expiresAt: qrExpiresAt } = qrCode ?? {};
  const [qrLoading, setQrLoading] = useState(false);

  // 显示实际打开的服务 / Show the WebUI that is really open, with a generated password in plaintext
  const showRunning = useCallback((opened: IWebUIStartResult) => {
    setWebuiEnabled(true);
    setAllowRemotePreference(opened.allowRemote || isSetToOpen(DESKTOP_WEBUI_ALLOW_REMOTE_KEY));
    if (opened.initialPassword) {
      setCachedPassword(opened.initialPassword);
      setCanShowPlainPassword(true);
    }
    setStatus((prev) => ({
      ...(prev || { adminUsername: 'admin' }),
      ...opened,
      networkUrl: opened.networkUrl,
      lanIP: opened.lanIP ?? prev?.lanIP,
      initialPassword: opened.initialPassword ?? prev?.initialPassword,
      running: true,
    }));
  }, []);

  // 加载状态 / Load status
  const loadStatus = useCallback(async () => {
    setLoading(true);
    try {
      setAllowRemotePreference(isSetToOpen(DESKTOP_WEBUI_ALLOW_REMOTE_KEY));

      // getStatus goes via IPC to the Electron main process which tracks the
      // WebUI lifecycle; backend does not know it's being wrapped.
      const statusData: IWebUIStatus | null = await webui.getStatus.invoke();

      if (statusData) {
        setStatus(statusData);
        // A Switch is also on when what it controls is closed but set to open: the next launch opens it
        // unless it is turned off here. "Running", the URL and the notice show what is really open.
        setWebuiEnabled(statusData.running || isSetToOpen(DESKTOP_WEBUI_ENABLED_KEY));
        if (statusData.running && statusData.allowRemote) setAllowRemotePreference(true);

        if (statusData.initialPassword) {
          setCachedPassword(statusData.initialPassword);
          // 有初始密码说明可以显示明文 / Having initial password means can show plaintext
          setCanShowPlainPassword(true);
        }
        // 注意：如果 running 但没有密码，会在下面的 useEffect 中自动重置
        // Note: If running but no password, auto-reset will be triggered in the useEffect below
      } else {
        // getStatus failed — fall back to treating server as stopped rather
        // than believing a possibly-stale config flag.
        setWebuiEnabled(false);
        setStatus(
          (prev) =>
            prev || {
              running: false,
              port: WEBUI_DEFAULT_PORT,
              allowRemote: false,
              localUrl: '',
              adminUsername: 'admin',
            }
        );
      }
    } catch (error) {
      console.error('[WebuiModal] Failed to load WebUI status:', error);
      setWebuiEnabled(false);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  // 监听状态变更事件 / Listen to status change events
  useEffect(() => {
    const unsubscribe = webui.statusChanged.on((data) => {
      // Keep the Switches in lock-step with the actual server state so a
      // main-process auto-restore (or external stop) is reflected in the UI
      // without a page reload.
      if (data.running === false) {
        setWebuiEnabled((on) => on && isSetToOpen(DESKTOP_WEBUI_ENABLED_KEY));
        setStatus((prev) => (prev ? { ...prev, running: false, failure: data.failure } : null));
      } else {
        showRunning(data);
      }
    });
    return () => unsubscribe();
  }, [showRunning]);

  // 注意：不再自动重置密码，用户已有密码存储在数据库中
  // Note: No longer auto-reset password, user already has password stored in database
  // 如果用户忘记密码，可以手动点击重置按钮
  // If user forgets password, they can manually click reset button
  useEffect(() => {
    // 仅在组件首次加载且没有显示过密码时，标记为密文状态
    // Only when component first loads and password hasn't been shown, mark as hidden
    if (status?.running && !status?.initialPassword && !cachedPassword && !loading) {
      // 不自动重置，只是确保密码显示为 ******
      // Don't auto-reset, just ensure password shows as ******
      setCanShowPlainPassword(false);
    }
  }, [status?.running, status?.initialPassword, cachedPassword, loading]);

  const accessUrl = status?.running ? (status.allowRemote && status.networkUrl) || status.localUrl : undefined;

  // 保存选择；失败时恢复原值并提示
  // Save a choice. If that fails, go back to the saved one, which the next launch uses, and say so
  const saveChoice = async (choice: WebuiChoice, on: boolean): Promise<boolean> => {
    const saved = configService.get(choice);
    try {
      await configService.set(choice, on, { timeoutMs: SAVE_TIMEOUT_MS });
      return true;
    } catch (error) {
      console.error('[WebuiModal] Failed to save the setting:', error);
      // set() keeps the new value even if the host did not save it.
      configService.setLocal(choice, saved);
      Message.error({ content: t('settings.webui.notSaved'), duration: 6000 });
      return false;
    }
  };

  // 启动/停止 WebUI / Start/Stop WebUI
  const handleToggle = async (enabled: boolean) => {
    // 立即显示 loading / Immediately show loading
    setStartLoading(true);
    setWebuiEnabled(enabled);

    try {
      if (enabled) {
        // Await the real result — Promise.race with a 3s fallback used to hide
        // backend failures behind a fake "started" toast while the server was
        // still RESOLVING or had crashed, leaving webui.desktop.enabled unset.
        const opened = await webui.start.invoke({ port, allowRemote: allowRemotePreference });
        if (!opened) {
          Message.error(t('settings.webui.startFailed'));
          await loadStatus();
          return;
        }
        showRunning(opened);
        if (await saveChoice(DESKTOP_WEBUI_ENABLED_KEY, true)) Message.success(t('settings.webui.startSuccess'));
      } else {
        // Close it before saving: a failed save must not leave it open.
        await webui.stop.invoke();
        setStatus((prev) => (prev ? { ...prev, running: false, failure: undefined } : null));
        if (await saveChoice(DESKTOP_WEBUI_ENABLED_KEY, false)) Message.success(t('settings.webui.stopSuccess'));
        else setWebuiEnabled(isSetToOpen(DESKTOP_WEBUI_ENABLED_KEY));
      }
    } catch (error) {
      console.error('Toggle WebUI error:', error);
      Message.error(t('settings.webui.operationFailed'));
      // 恢复为真实状态 / Show what is really open, not what was asked for
      await loadStatus();
    } finally {
      setStartLoading(false);
    }
  };

  // 处理局域网/VPN 访问切换 / Handle LAN/VPN access toggle
  // 需要重启服务器才能更改绑定地址 / Need to restart server to change binding address
  const handleAllowRemoteChange = async (checked: boolean) => {
    setStartLoading(true);
    setAllowRemotePreference(checked);
    const save = () => saveChoice(DESKTOP_WEBUI_ALLOW_REMOTE_KEY, checked);
    const reopen = async (): Promise<void> => {
      const reopened = await webui.start.invoke({ port, allowRemote: checked });
      if (!reopened) throw new Error('The WebUI did not reopen');
      showRunning(reopened);
    };

    try {
      let wasOpen: boolean;
      let saved: boolean;
      if (checked) {
        // Ask what is open now: a WebUI restored at launch may have opened after this page loaded.
        wasOpen = (await webui.getStatus.invoke()).running;
        if (wasOpen) await reopen();
        saved = await save();
      } else {
        // Close the old access first: that needs no answer from the host. Save before the WebUI reopens, so that
        // the choice lasts even if that fails. A WebUI that could not open is closed and keeps its notice.
        const couldNotOpen = !status?.running && status?.failure;
        wasOpen = couldNotOpen ? false : await webui.stop.invoke();
        saved = await save();
        if (wasOpen) await reopen();
      }
      // While the WebUI is closed, the Switch shows the saved choice.
      if (!wasOpen) setAllowRemotePreference(isSetToOpen(DESKTOP_WEBUI_ALLOW_REMOTE_KEY));
      else if (saved) Message.success(t('settings.webui.restartSuccess'));
    } catch (error) {
      console.error('[WebuiModal] Failed to change network access:', error);
      Message.error(t('settings.webui.operationFailed'));
      // The main process may wait for the host before it answers. The Switches do not.
      void loadStatus();
    } finally {
      setStartLoading(false);
    }
  };

  // 复制内容 / Copy content
  const handleCopy = (text: string) => {
    void navigator.clipboard.writeText(text);
    Message.success(t('common.copySuccess'));
  };

  // 打开设置新密码弹窗 / Open set new password modal
  const handleResetPassword = () => {
    form.resetFields();
    setSetPasswordModalVisible(true);
  };

  const handleResetUsername = () => {
    usernameForm.setFieldsValue({
      newUsername: status?.adminUsername || 'admin',
    });
    setSetUsernameModalVisible(true);
  };

  // 提交新密码 / Submit new password
  const handleSetNewPassword = async () => {
    try {
      const values = await form.validate();
      setPasswordLoading(true);

      // changePassword goes through httpBridge; on 4xx/5xx it throws
      // BackendHttpError, caught below and translated via errorCodeMap.
      await webui.changePassword.invoke({
        newPassword: values.newPassword,
      });
      // 更改密码后换新的二维码 / Get a new QR code after a password change
      setQrCode(null);
      await webui.passwordChanged.invoke();
      Message.success(t('settings.webui.passwordChanged'));
      setSetPasswordModalVisible(false);
      form.resetFields();
      // 更新缓存的密码为新密码，不再显示明文 / Update cached password, no longer show plaintext
      setCachedPassword(values.newPassword);
      setCanShowPlainPassword(false);
      setStatus((prev) => (prev ? { ...prev, initialPassword: undefined } : null));
    } catch (error) {
      console.error('Set new password error:', error);
      const errorCodeMap: Record<string, string> = {
        PASSWORD_TOO_SHORT: t('settings.webui.passwordTooShort'),
        PASSWORD_TOO_LONG: t('settings.webui.passwordTooLong'),
        PASSWORD_TOO_COMMON: t('settings.webui.passwordTooCommon'),
      };
      const rawMsg =
        isBackendHttpError(error) && error.backendMessage
          ? error.backendMessage
          : error instanceof Error
            ? error.message
            : '';
      const codes = rawMsg.split('; ');
      const translated = codes.map((code) => errorCodeMap[code]).filter(Boolean);
      Message.error(translated.length > 0 ? translated.join('; ') : rawMsg || t('settings.webui.passwordChangeFailed'));
    } finally {
      setPasswordLoading(false);
    }
  };

  const handleSetNewUsername = async () => {
    try {
      const values = await usernameForm.validate();
      setUsernameLoading(true);

      // HTTP bridge: changeUsername returns { username: string } directly;
      // httpBridge throws BackendHttpError on 4xx/5xx — caught below.
      const result = await webui.changeUsername.invoke({
        newUsername: values.newUsername,
      });
      const nextUsername = result?.username ?? values.newUsername.trim();
      Message.success(t('settings.webui.usernameChanged'));
      setSetUsernameModalVisible(false);
      usernameForm.resetFields();
      setStatus((prev) => (prev ? { ...prev, adminUsername: nextUsername } : null));
    } catch (error) {
      console.error('Set new username error:', error);
      const fallback = t('settings.webui.usernameChangeFailed');
      const msg = isBackendHttpError(error) && error.backendMessage ? error.backendMessage : fallback;
      Message.error(msg);
    } finally {
      setUsernameLoading(false);
    }
  };

  // 生成二维码 / Generate QR code. On a retry after a failure, the page already says that it failed
  const generateQRCode = useCallback(
    async (retry = false) => {
      if (!accessUrl) return;

      setQrLoading(true);
      try {
        // Backend returns only { token, expires_at_ms }; the scannable URL is
        // composed here from the current status so it points at the right host
        // (networkUrl for remote-enabled servers, localUrl otherwise).
        const qrData = await webui.generateQRToken.invoke();
        if (!qrData) throw new Error('no data returned');
        setQrCode({ url: `${accessUrl}/qr-login?token=${qrData.token}`, expiresAt: qrData.expires_at_ms });
      } catch (error) {
        console.error('Generate QR code error:', error);
        setQrCode({});
        if (!retry) Message.error(t('settings.webui.qrGenerateFailed'));
      } finally {
        setQrLoading(false);
      }
    },
    [accessUrl, t]
  );

  // 其他设备可访问时显示二维码，4 分钟后更换（token 5 分钟过期），失败后每分钟重试
  // Show a QR code while other devices can connect, and replace it after 4 minutes, as its token expires in 5.
  // After a failure, try again every minute
  useEffect(() => {
    if (!status?.running || !status.allowRemote) {
      setQrCode(null);
      return undefined;
    }
    if (!qrCode) {
      void generateQRCode();
      return undefined;
    }
    const retry = !qrCode.url;
    const renewal = setTimeout(() => void generateQRCode(retry), (retry ? 1 : 4) * 60 * 1000);
    return () => clearTimeout(renewal);
  }, [status?.allowRemote, status?.running, generateQRCode, qrCode]);

  // 格式化过期时间 / Format expiration time
  const formatExpiresAt = (timestamp: number) => {
    return formatTime(timestamp, i18n.language, { hour: '2-digit', minute: '2-digit' });
  };

  // 获取实际密码 / Get actual password
  const actualPassword = status?.initialPassword || cachedPassword;
  // 获取显示的密码 / Get display password
  // 密码默认显示 ***，只在首次启动时显示明文 / Password shows *** by default, only show plaintext on first startup
  // 重置中显示加载状态 / Show loading state when resetting
  const getDisplayPassword = () => {
    // 可以显示明文且有密码时显示明文 / Show plaintext when allowed and has password
    if (canShowPlainPassword && actualPassword) return actualPassword;
    // 否则显示 ****** / Otherwise show ******
    return t('settings.webui.passwordHidden');
  };
  const displayPassword = getDisplayPassword();
  const displayUsername = status?.adminUsername || 'admin';

  // 浏览器端只显示 Channels 配置，不显示 WebUI 服务配置 / In browser mode, only show Channels config, not WebUI service config
  if (!isDesktop) {
    return (
      <div className='flex flex-col h-full w-full'>
        <AionScrollArea className='flex-1 min-h-0 pb-16px' disableOverflow={isPageMode}>
          <div className='space-y-16px'>
            <h2 className='text-20px font-500 text-t-primary m-0'>{t('settings.channels', 'Channels')}</h2>
            <Suspense fallback={<div className='text-13px text-t-secondary'>{t('common.loading')}</div>}>
              <ChannelModalContentLazy />
            </Suspense>
          </div>
        </AionScrollArea>
      </div>
    );
  }

  const webuiPanel = (
    <AionScrollArea className='flex-1 min-h-0 pb-16px' disableOverflow={isPageMode}>
      <div className='space-y-12px px-[12px] md:px-[28px]'>
        {/* 标题 / Title */}
        <h2 className='text-20px font-500 text-t-primary m-0'>WebUI</h2>

        {/* 描述说明 / Description */}
        <div className='space-y-6px'>
          <p className='m-0 text-13px text-t-secondary leading-relaxed'>{t('settings.webui.description')}</p>
          <div className='flex flex-wrap gap-x-12px gap-y-6px'>
            {[
              t('settings.webui.enable', { defaultValue: 'Enable WebUI' }),
              t('settings.webui.accessUrl', { defaultValue: 'Access URL' }),
              t('settings.webui.allowRemote', { defaultValue: 'Allow LAN/VPN Access' }),
            ].map((stepLabel, idx) => (
              <div key={stepLabel} className='inline-flex items-center gap-6px'>
                <span className='inline-flex items-center justify-center w-16px h-16px rd-50% text-10px font-600 bg-[rgba(var(--primary-6),0.12)] text-[rgb(var(--primary-6))]'>
                  {idx + 1}
                </span>
                <CheckOne theme='outline' size='12' className='text-[rgb(var(--primary-6))]' />
                <span className='text-12px text-t-secondary'>{stepLabel}</span>
              </div>
            ))}
          </div>
        </div>

        {/* Messaging 强引导入口 / Messaging primary entry — disabled, kept for future use
        <div className='rd-12px border border-line bg-2 px-12px py-10px flex items-center justify-between gap-10px'>
            <div className='min-w-0 flex items-center gap-8px'>
              <Communication theme='outline' size='18' className='text-[rgb(var(--primary-6))] shrink-0' />
              <div className='min-w-0'>
                <div className='text-13px text-t-primary font-500'>{t('settings.webui.featureChannelsTitle')}</div>
                <div className='text-12px text-t-secondary truncate'>{t('settings.webui.featureChannelsDesc')}</div>
              </div>
            </div>
            <Button type='primary' size='small' className='rd-100px' onClick={() => setActiveTab('channels')}>
              {t('settings.webui.goToChannels')}
            </Button>
          </div>
        */}

        {/* WebUI 服务卡片 / WebUI Service Card */}
        <div className='px-[12px] md:px-[28px] py-14px bg-2 rd-16px'>
          {/* WebUI 引导提示 / WebUI hint */}
          <div className='mb-8px rd-10px border border-line bg-fill-1 px-10px py-8px flex items-start gap-6px'>
            <Earth theme='outline' size='16' className='mt-1px text-[rgb(var(--primary-6))]' />
            <div className='text-12px text-t-secondary leading-relaxed'>{t('settings.webui.featureRemoteDesc')}</div>
          </div>

          {/* 启用 WebUI / Enable WebUI */}
          <PreferenceRow
            label={t('settings.webui.enable')}
            extra={
              startLoading && webuiEnabled ? (
                <span className='text-12px text-warning'>{t('settings.webui.starting')}</span>
              ) : status?.running ? (
                <span className='text-12px text-success'>✓ {t('settings.webui.running')}</span>
              ) : null
            }
          >
            <Switch checked={webuiEnabled} loading={startLoading} onChange={handleToggle} />
          </PreferenceRow>

          {/* 未能打开的原因 / Why it is not open */}
          {!status?.running && status?.failure && (
            <Alert
              type='warning'
              className='mb-8px'
              content={
                <div className='flex flex-wrap items-center gap-12px'>
                  <span className='flex-1 min-w-200px'>
                    {t(CLOSED_BECAUSE[status.failure.reason], { port: status.failure.port })}
                  </span>
                  <Button size='small' type='primary' disabled={startLoading} onClick={() => void handleToggle(true)}>
                    {t('common.retry')}
                  </Button>
                </div>
              }
            />
          )}

          {/* Use only the URL reported by the running WebUI. */}
          {webuiEnabled && accessUrl && (
            <PreferenceRow label={t('settings.webui.accessUrl')}>
              <div className='flex items-center gap-8px min-w-0'>
                <button
                  className='text-14px text-primary font-mono hover:underline cursor-pointer bg-transparent border-none p-0 truncate'
                  onClick={() => shell.openExternal.invoke(accessUrl).catch(console.error)}
                >
                  {accessUrl}
                </button>
                <Tooltip content={t('common.copy')}>
                  <button
                    className='p-4px text-t-tertiary hover:text-t-primary cursor-pointer bg-transparent border-none'
                    aria-label={t('common.copy')}
                    onClick={() => handleCopy(accessUrl)}
                  >
                    <Copy size={16} />
                  </button>
                </Tooltip>
              </div>
            </PreferenceRow>
          )}

          {/* 允许局域网访问 / Allow LAN Access */}
          <PreferenceRow
            label={t('settings.webui.allowRemote')}
            description={
              <span className='text-t-secondary'>
                {t('settings.webui.allowRemoteDesc')}
                {butlerCanAnswer ? (
                  <>
                    {'  '}
                    <button
                      className='text-primary hover:underline cursor-pointer bg-transparent border-none p-0 text-12px'
                      onClick={() =>
                        void talkToButler({
                          prompt: t('settings.talkToButler.prompt.setupRemote', {
                            defaultValue: 'Help me open Aelix Studio from my phone on the same LAN or over my VPN.',
                          }),
                        })
                      }
                    >
                      {t('settings.webui.letButlerSetup', { defaultValue: 'Let the butler set it up' })}
                    </button>
                  </>
                ) : null}
              </span>
            }
          >
            <Switch checked={allowRemotePreference} loading={startLoading} onChange={handleAllowRemoteChange} />
          </PreferenceRow>
        </div>

        {/* 登录信息卡片 / Login Info Card */}
        <div className='px-[12px] md:px-[28px] py-14px bg-2 rd-16px'>
          <div className='text-14px font-500 mb-8px text-t-primary'>{t('settings.webui.loginInfo')}</div>

          {/* 账号 / Account */}
          <div className='flex items-center justify-between gap-12px py-12px'>
            <span className='text-14px text-t-secondary shrink-0'>{t('settings.webui.username')}:</span>
            <div className='inline-flex items-center gap-8px rd-100px border border-line bg-fill-1 px-10px py-4px min-w-0'>
              <span className='text-14px text-t-primary truncate'>{displayUsername}</span>
              <Tooltip content={t('common.copy')}>
                <Button
                  type='text'
                  size='mini'
                  className='rd-100px !px-6px inline-flex items-center !h-24px'
                  onClick={() => handleCopy(displayUsername)}
                >
                  <Copy size={14} />
                </Button>
              </Tooltip>
              <Tooltip content={t('settings.webui.editUsernameTooltip')}>
                <Button
                  type='text'
                  size='mini'
                  className='rd-100px !px-6px inline-flex items-center !h-24px'
                  onClick={handleResetUsername}
                >
                  <EditTwo size={14} />
                </Button>
              </Tooltip>
            </div>
          </div>

          {/* 密码 / Password */}
          <div className='flex items-center justify-between gap-12px py-12px'>
            <span className='text-14px text-t-secondary shrink-0'>{t('settings.webui.initialPassword')}:</span>
            <div className='inline-flex items-center gap-8px rd-100px border border-line bg-fill-1 px-10px py-4px min-w-0'>
              <span className='text-14px text-t-primary truncate'>{displayPassword}</span>
              <Tooltip content={t('settings.webui.resetPasswordTooltip')}>
                <Button
                  type='text'
                  size='mini'
                  className='rd-100px !px-6px inline-flex items-center !h-24px'
                  onClick={handleResetPassword}
                >
                  <EditTwo size={14} />
                </Button>
              </Tooltip>
            </div>
          </div>

          {/* 二维码登录（仅服务器运行且允许远程访问时显示）/ QR Code Login (only when server running and remote access allowed) */}
          {status?.running && status.allowRemote && (
            <>
              <div className='border-t border-line my-12px' />
              <div className='text-14px font-500 mb-4px text-t-primary'>{t('settings.webui.qrLogin')}</div>
              <div className='text-12px text-t-tertiary mb-12px'>{t('settings.webui.qrLoginHint')}</div>

              <div className='flex flex-col items-center gap-12px'>
                {/* 二维码显示区域 / QR Code display area */}
                <div className='p-12px bg-fill-1 border border-line rd-10px'>
                  {qrLoading ? (
                    <div className='w-140px h-140px flex items-center justify-center'>
                      <span className='text-14px text-t-tertiary'>{t('common.loading')}</span>
                    </div>
                  ) : qrUrl ? (
                    <div className='p-8px bg-white rd-8px'>
                      <Suspense
                        fallback={
                          <div className='w-140px h-140px flex items-center justify-center'>
                            <span className='text-14px text-t-tertiary'>{t('common.loading')}</span>
                          </div>
                        }
                      >
                        <QRCodeSVGLazy value={qrUrl} size={140} level='M' />
                      </Suspense>
                    </div>
                  ) : (
                    <div className='w-140px h-140px flex items-center justify-center'>
                      <span className='text-14px text-t-tertiary'>{t('settings.webui.qrGenerateFailed')}</span>
                    </div>
                  )}
                </div>

                {/* 过期时间、复制链接和刷新按钮 / Expiration time, copy link and refresh button */}
                <div className='flex items-center gap-8px'>
                  {qrExpiresAt && (
                    <span className='text-12px text-t-tertiary'>
                      {t('settings.webui.qrExpires', { time: formatExpiresAt(qrExpiresAt) })}
                    </span>
                  )}
                  {qrUrl && (
                    <Tooltip content={t('settings.webui.copyQrLink')}>
                      <button
                        className='p-4px bg-transparent border-none text-t-tertiary hover:text-t-primary cursor-pointer'
                        onClick={() => handleCopy(qrUrl)}
                      >
                        <Copy size={16} />
                      </button>
                    </Tooltip>
                  )}
                  <Tooltip content={t('settings.webui.refreshQr')}>
                    <button
                      className='p-4px bg-transparent border-none text-t-tertiary hover:text-t-primary cursor-pointer'
                      onClick={() => void generateQRCode()}
                      disabled={qrLoading}
                    >
                      <Refresh size={16} className={qrLoading ? 'animate-spin' : ''} />
                    </button>
                  </Tooltip>
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </AionScrollArea>
  );

  return (
    <div className='flex flex-col h-full w-full'>
      <Tabs
        activeTab={activeTab}
        onChange={(key) => setActiveTab((key as 'webui' | 'channels') || 'webui')}
        type='line'
        className='mb-12px settings-remote-tabs'
      >
        <Tabs.TabPane
          key='webui'
          title={
            <span
              data-webui-tab='webui'
              className={`inline-flex items-center gap-6px transition-colors ${activeTab === 'webui' ? 'text-t-primary font-600' : 'text-t-secondary'}`}
            >
              <Earth theme='outline' size='15' />
              <span>WebUI</span>
            </span>
          }
        />
        <Tabs.TabPane
          key='channels'
          title={
            <span
              data-webui-tab='channels'
              className={`inline-flex items-center gap-6px transition-colors ${activeTab === 'channels' ? 'text-t-primary font-600' : 'text-t-secondary'}`}
            >
              <Communication theme='outline' size='15' />
              <span>{t('settings.channels', 'Channels')}</span>
              <span className='inline-flex items-center gap-4px ms-2px'>
                {CHANNEL_LOGOS.map((item) => (
                  <span
                    key={item.alt}
                    className='inline-flex items-center justify-center w-16px h-16px rd-50% border border-line bg-fill-1'
                    title={item.alt}
                    aria-label={item.alt}
                  >
                    <img src={item.src} alt={item.alt} className='w-14px h-14px object-contain' />
                  </span>
                ))}
              </span>
            </span>
          }
        />
      </Tabs>

      {activeTab === 'webui' ? (
        webuiPanel
      ) : (
        <div className='flex-1 min-h-0'>
          <Suspense
            fallback={<div className='px-[12px] md:px-[28px] text-13px text-t-secondary'>{t('common.loading')}</div>}
          >
            <ChannelModalContentLazy />
          </Suspense>
        </div>
      )}

      <AionModal
        visible={setUsernameModalVisible}
        onCancel={() => setSetUsernameModalVisible(false)}
        onOk={handleSetNewUsername}
        confirmLoading={usernameLoading}
        title={t('settings.webui.setNewUsername')}
        size='small'
      >
        <Form form={usernameForm} layout='vertical' className='pt-16px'>
          <Form.Item
            label={t('settings.webui.newUsername')}
            field='newUsername'
            rules={[
              { required: true, message: t('settings.webui.newUsernameRequired') },
              {
                validator: (value, callback) => {
                  if (typeof value !== 'string') {
                    callback();
                    return;
                  }

                  const trimmed = value.trim();
                  if (trimmed.length < 3) {
                    callback(t('settings.webui.usernameMinLength'));
                    return;
                  }

                  if (trimmed.length > 32) {
                    callback(t('settings.webui.usernameMaxLength'));
                    return;
                  }

                  if (!/^[a-zA-Z0-9_-]+$/.test(trimmed)) {
                    callback(t('settings.webui.usernameFormatError'));
                    return;
                  }

                  if (/^[_-]|[_-]$/.test(trimmed)) {
                    callback(t('settings.webui.usernameEdgeError'));
                    return;
                  }

                  callback();
                },
              },
            ]}
          >
            <Input placeholder={t('settings.webui.newUsernamePlaceholder')} />
          </Form.Item>
        </Form>
      </AionModal>

      {/* 设置新密码弹窗 / Set New Password Modal */}
      <AionModal
        visible={setPasswordModalVisible}
        onCancel={() => setSetPasswordModalVisible(false)}
        onOk={handleSetNewPassword}
        confirmLoading={passwordLoading}
        title={t('settings.webui.setNewPassword')}
        size='small'
      >
        <Form form={form} layout='vertical' className='pt-16px'>
          <Form.Item
            label={t('settings.webui.newPassword')}
            field='newPassword'
            rules={[
              { required: true, message: t('settings.webui.newPasswordRequired') },
              { minLength: 8, message: t('settings.webui.passwordMinLength') },
            ]}
          >
            <Input.Password placeholder={t('settings.webui.newPasswordPlaceholder')} />
          </Form.Item>
          <Form.Item
            label={t('settings.webui.confirmPassword')}
            field='confirmPassword'
            rules={[
              { required: true, message: t('settings.webui.confirmPasswordRequired') },
              {
                validator: (value, callback) => {
                  if (value !== form.getFieldValue('newPassword')) {
                    callback(t('settings.webui.passwordMismatch'));
                  } else {
                    callback();
                  }
                },
              },
            ]}
          >
            <Input.Password placeholder={t('settings.webui.confirmPasswordPlaceholder')} />
          </Form.Item>
        </Form>
      </AionModal>
    </div>
  );
};

export default WebuiModalContent;
