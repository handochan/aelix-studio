import { describe, expect, it, vi } from 'vitest';

const { setPreference } = vi.hoisted(() => ({ setPreference: vi.fn() }));
vi.mock('@process/utils/initStorage', () => ({
  ProcessConfig: { get: vi.fn().mockResolvedValue(undefined), set: setPreference },
  ConfigRecovery: {},
  readAutoCheckPreference: vi.fn(),
  readOfflineMode: vi.fn(),
  saveOfflineMode: vi.fn(),
}));
const { providers, refreshTrayMenu } = vi.hoisted(() => ({
  providers: new Map<string, (request: { language: string }) => Promise<void>>(),
  refreshTrayMenu: vi.fn(),
}));
vi.mock('@/common', () => ({
  ipcBridge: {
    systemSettings: new Proxy(
      {},
      { get: (_all, name: string) => ({ provider: (handler: never) => providers.set(name, handler), emit: () => {} }) }
    ),
  },
}));
vi.mock('electron', () => ({ app: {}, session: {}, webContents: {} }));
vi.mock('@aionui/web-host', () => ({ getStudioExtensionService: () => undefined }));
vi.mock('@process/startup/backgroundNetworking', () => ({}));
vi.mock('@process/utils/appMenu', () => ({}));
vi.mock('@process/utils/tray', () => ({ refreshTrayMenu }));
vi.mock('@process/utils/closeToTraySetting', () => ({}));
import { initSystemSettingsBridge } from '@/process/bridge/systemSettingsBridge';
import mainI18n, { getRecoveryNoticeTranslator, i18nReady } from '@/process/services/i18n';

describe('recovery notice language', () => {
  it.each([
    [undefined, 'ko-KR', '설정을 복구하지 못해 초기화했습니다.'],
    [undefined, 'ko_KR', '설정을 복구하지 못해 초기화했습니다.'],
    [undefined, 'it-IT', 'Your settings could not be recovered and were reset.'],
    ['ja-JP', 'ko-KR', '設定を復元できなかったため、初期化しました。'],
  ] as const)(
    'selects the notice for saved=%s and OS=%s without saving the OS hint',
    async (saved, system, message) => {
      await i18nReady;
      const previousLanguage = mainI18n.language;
      const translate = await getRecoveryNoticeTranslator(saved, system);
      expect(translate('common.configurationRecovery.message')).toBe(message);
      expect(mainI18n.language).toBe(previousLanguage);
      expect(setPreference).not.toHaveBeenCalled();
    }
  );
});

describe('language of the tray menu', () => {
  it('follows the window, and the menu is built again only in the new language', async () => {
    const menus: string[] = [];
    refreshTrayMenu.mockImplementation(async () => void menus.push(mainI18n.t('common.tray.quit')));
    initSystemSettingsBridge();

    await providers.get('followWindowLanguage')!({ language: 'ko-KR' });
    await providers.get('followWindowLanguage')!({ language: 'en-US' });

    expect(menus).toEqual(['종료', 'Quit']);
  });
});
