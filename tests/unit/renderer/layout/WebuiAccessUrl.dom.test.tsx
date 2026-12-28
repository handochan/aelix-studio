import fs from 'node:fs';
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { supportedLanguages } from '@/common/config/i18n-config.json';

type Strings = { [key: string]: string | Strings };
const mocks = vi.hoisted(() => ({
  getStatus: vi.fn(),
  start: vi.fn(),
  stop: vi.fn(),
  changePassword: vi.fn(),
  passwordChanged: vi.fn(),
  statusChanged: vi.fn(),
  generateQRToken: vi.fn(),
  saveSettings: vi.fn(),
  /** The settings that the host has saved. */
  preferences: {} as Record<string, unknown>,
  message: { success: vi.fn(), error: vi.fn() },
  talkToButler: vi.fn(),
  butlerCanAnswer: true,
  openExternal: vi.fn(),
  writeText: vi.fn(),
  /** The settings strings of one language; keys are shown as they are without it. */
  strings: undefined as Strings | undefined,
}));

vi.mock('@arco-design/web-react', async (importOriginal) => {
  const arco = await importOriginal<typeof import('@arco-design/web-react')>();
  return { ...arco, Message: mocks.message };
});

vi.mock('@/common/adapter/ipcBridge', () => ({
  webui: {
    getStatus: { invoke: mocks.getStatus },
    start: { invoke: mocks.start },
    stop: { invoke: mocks.stop },
    changePassword: { invoke: mocks.changePassword },
    passwordChanged: { invoke: mocks.passwordChanged },
    generateQRToken: { invoke: mocks.generateQRToken },
    statusChanged: { on: mocks.statusChanged },
  },
  shell: { openExternal: { invoke: mocks.openExternal } },
}));
vi.mock('@/common/adapter/httpBridge', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/common/adapter/httpBridge')>()),
  httpRequest: (_method: string, _path: string, changes: object, options?: { timeoutMs?: number }) =>
    mocks.saveSettings(changes, options?.timeoutMs),
}));
vi.mock('react-router-dom', () => ({ useNavigate: () => vi.fn() }));
vi.mock('qrcode.react', () => ({ QRCodeSVG: ({ value }: { value: string }) => <span>{value}</span> }));
vi.mock('@/renderer/utils/platform', () => ({ isElectronDesktop: () => true }));
vi.mock('@/renderer/hooks/assistant/useTalkToButler', () => ({ useTalkToButler: () => mocks.talkToButler }));
vi.mock('@/renderer/hooks/assistant/useButlerAvailability', () => ({
  useButlerCanAnswer: () => mocks.butlerCanAnswer,
}));
vi.mock('@/renderer/components/base/AionModal', () => ({
  default: ({ visible, onOk, children }: React.PropsWithChildren<{ visible: boolean; onOk: () => void }>) =>
    visible ? (
      <div>
        {children}
        <button onClick={onOk}>modal ok</button>
      </div>
    ) : null,
}));
vi.mock('@/renderer/components/base/AionScrollArea', () => ({
  default: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
}));
vi.mock('@/renderer/components/settings/SettingsModal/settingsViewContext', () => ({
  useSettingsViewMode: () => 'page',
}));
vi.mock('react-i18next', () => {
  // The same object for every render, as react-i18next returns.
  const translation = {
    t: (key: string, values?: Record<string, unknown>) => {
      const [module, ...path] = key.split('.');
      if (!mocks.strings || module !== 'settings') return key;
      const flat = mocks.strings[path.join('.')];
      const nested = path.reduce<Strings | string | undefined>(
        (node, part) => (typeof node === 'object' ? node[part] : undefined),
        mocks.strings
      );
      return String(flat ?? nested ?? key).replace(/{{(\w+)}}/g, (_placeholder, name: string) =>
        String(values?.[name])
      );
    },
    i18n: { language: 'en-US' },
  };
  return { useTranslation: () => translation };
});

import { configService } from '@/common/config/configService';
import WebuiModalContent from '@/renderer/components/settings/SettingsModal/contents/WebuiModalContent';
import QuickActionButtons from '@/renderer/pages/guid/components/QuickActionButtons';

/** What the host has saved, as the app loaded it at launch. */
const savedChoices = (enabled: boolean, allowRemote: boolean): void => {
  mocks.preferences = { 'webui.desktop.enabled': enabled, 'webui.desktop.allowRemote': allowRemote };
  configService.setLocal('webui.desktop.enabled', enabled);
  configService.setLocal('webui.desktop.allowRemote', allowRemote);
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.strings = undefined;
  savedChoices(false, false);
  mocks.saveSettings.mockImplementation(async (changes: object) => void Object.assign(mocks.preferences, changes));
  // Whether it was open.
  mocks.stop.mockResolvedValue(true);
  mocks.statusChanged.mockReturnValue(() => {});
  mocks.generateQRToken.mockResolvedValue({ token: 'qr', expires_at_ms: 0 });
});

describe('Desktop WebUI access link', () => {
  beforeEach(() => {
    mocks.openExternal.mockResolvedValue(undefined);
    mocks.writeText.mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText: mocks.writeText } });
  });

  afterEach(() => vi.unstubAllGlobals());

  it('copies and opens the exact address from IPC on the first request', async () => {
    const localUrl = 'http://[::1]:28982';
    mocks.getStatus.mockResolvedValue({
      running: true,
      port: 28982,
      allowRemote: false,
      localUrl,
      adminUsername: 'admin',
    });
    render(<WebuiModalContent />);

    fireEvent.click(await screen.findByRole('button', { name: localUrl }));
    fireEvent.click(screen.getByRole('button', { name: 'common.copy' }));

    expect(mocks.openExternal).toHaveBeenCalledExactlyOnceWith(localUrl);
    expect(mocks.writeText).toHaveBeenCalledExactlyOnceWith(localUrl);
  });

  it('waits for the listener before exposing the IPv4 fallback reported by start', async () => {
    const localUrl = 'http://127.0.0.1:28983';
    mocks.getStatus.mockResolvedValue({
      running: false,
      port: 25982,
      allowRemote: false,
      localUrl: 'http://[::1]:25982',
      adminUsername: 'admin',
    });
    let finishStart: (value: { localUrl: string; port: number; allowRemote: boolean }) => void = () => {};
    mocks.start.mockReturnValue(
      new Promise((resolve) => {
        finishStart = resolve;
      })
    );
    render(<WebuiModalContent />);

    await waitFor(() => expect(mocks.getStatus).toHaveBeenCalled());
    fireEvent.click(await screen.findAllByRole('switch').then((switches) => switches[0]));
    expect(screen.queryByRole('button', { name: /http:/ })).toBeNull();

    finishStart({ localUrl, port: 28983, allowRemote: false });
    fireEvent.click(await screen.findByRole('button', { name: localUrl }));
    expect(mocks.openExternal).toHaveBeenCalledExactlyOnceWith(localUrl);
  });
});

const isOn = (control: HTMLElement): boolean => control.getAttribute('aria-checked') === 'true';

describe('Desktop WebUI network access', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const stopped = { running: false, port: 25982, allowRemote: false, localUrl: '', adminUsername: 'admin' };
  const local = { port: 25982, allowRemote: false, localUrl: 'http://[::1]:25982' };
  const network = { ...local, allowRemote: true, networkUrl: 'http://192.168.40.23:25982' };

  const switches = async (): Promise<{ enable: HTMLElement; network: HTMLElement }> => {
    await waitFor(() => expect(mocks.getStatus).toHaveBeenCalled());
    const [enable, networkAccess] = await screen.findAllByRole('switch');
    return { enable, network: networkAccess };
  };
  /** What the main process announces after a start, a stop or the restore at launch. */
  const announce = (status: object): void => act(() => mocks.statusChanged.mock.calls[0][0](status));

  it('shows the password that was generated when network access was turned on', async () => {
    mocks.getStatus.mockResolvedValue({ ...stopped, ...local, running: true });
    mocks.start.mockResolvedValue({ ...network, initialPassword: 'generated-password' });
    render(<WebuiModalContent />);
    fireEvent.click((await switches()).network);
    expect(await screen.findByText('generated-password')).toBeInTheDocument();
    expect(mocks.start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ allowRemote: true }));
    expect(mocks.preferences['webui.desktop.allowRemote']).toBe(true);
  });

  it('turns off network access of a WebUI that reopened after the page was shown', async () => {
    savedChoices(true, true);
    mocks.getStatus.mockResolvedValue(stopped);
    mocks.start.mockResolvedValue(local);
    render(<WebuiModalContent />);
    const { network: control } = await switches();
    await waitFor(() => expect(isOn(control)).toBe(true));
    fireEvent.click(control);
    await waitFor(() => expect(mocks.start).toHaveBeenCalledOnce());
    expect(mocks.start).toHaveBeenCalledWith(expect.objectContaining({ allowRemote: false }));
    expect(mocks.preferences['webui.desktop.allowRemote']).toBe(false);
    expect(isOn(control)).toBe(false);
  });

  it.each([true, false])('only saves the choice while the WebUI is off: %s', async (chosen) => {
    savedChoices(false, !chosen);
    mocks.getStatus.mockResolvedValue(stopped);
    mocks.stop.mockResolvedValue(false);
    render(<WebuiModalContent />);
    const { network: control } = await switches();
    await waitFor(() => expect(isOn(control)).toBe(!chosen));
    fireEvent.click(control);
    await waitFor(() => expect(control).not.toHaveClass('arco-switch-loading'));
    expect(mocks.preferences['webui.desktop.allowRemote']).toBe(chosen);
    expect(isOn(control)).toBe(chosen);
    expect(mocks.start).not.toHaveBeenCalled();
  });

  it('shows the network access that is really open when the WebUI reopens at launch', async () => {
    mocks.getStatus.mockResolvedValue(stopped);
    render(<WebuiModalContent />);
    const controls = await switches();
    announce({ running: true, ...network, initialPassword: 'generated-at-launch' });
    expect([isOn(controls.enable), isOn(controls.network)]).toEqual([true, true]);
    expect(screen.getByRole('button', { name: network.networkUrl })).toBeInTheDocument();
    expect(screen.getByText('generated-at-launch')).toBeInTheDocument();
  });

  it('shows the network access that is really open rather than the saved choice', async () => {
    mocks.getStatus.mockResolvedValue({ ...stopped, ...network, running: true });
    render(<WebuiModalContent />);
    const controls = await switches();
    await waitFor(() => expect(isOn(controls.network)).toBe(true));
  });

  const closed = (reason: string): object => ({ ...stopped, failure: { reason, port: 25982 } });

  it('says why and shows the WebUI as off when it could not open', async () => {
    mocks.getStatus.mockResolvedValueOnce(stopped).mockResolvedValue(closed('password'));
    mocks.start.mockResolvedValue(null);
    render(<WebuiModalContent />);
    const { enable } = await switches();
    fireEvent.click(enable);
    expect(await screen.findByRole('alert')).toHaveTextContent('settings.webui.closedPassword');
    expect(mocks.message.error).toHaveBeenCalledWith('settings.webui.startFailed');
    await waitFor(() => expect(isOn(enable)).toBe(false));
    expect(mocks.saveSettings).not.toHaveBeenCalled();
  });

  describe('that could not open at launch', () => {
    beforeEach(() => {
      savedChoices(true, true);
      mocks.getStatus.mockResolvedValue(closed('port'));
    });

    it('stays on in Settings, which says why and opens it again', async () => {
      mocks.start.mockResolvedValue(network);
      render(<WebuiModalContent />);
      const controls = await switches();
      expect(await screen.findByRole('alert')).toHaveTextContent('settings.webui.closedPort');
      expect([isOn(controls.enable), isOn(controls.network)]).toEqual([true, true]);
      expect(screen.queryByText(/settings.webui.running/)).toBeNull();

      fireEvent.click(screen.getByRole('button', { name: 'common.retry' }));
      expect(await screen.findByRole('button', { name: network.networkUrl })).toBeInTheDocument();
      expect(mocks.start).toHaveBeenCalledExactlyOnceWith({ port: expect.any(Number), allowRemote: true });
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('is off for good once it is turned off', async () => {
      render(<WebuiModalContent />);
      const { enable } = await switches();
      await screen.findByRole('alert');
      fireEvent.click(enable);
      await waitFor(() => expect(mocks.preferences['webui.desktop.enabled']).toBe(false));
      expect(isOn(enable)).toBe(false);
      expect(screen.queryByRole('alert')).toBeNull();
      expect(mocks.start).not.toHaveBeenCalled();
    });

    it('keeps saying why when network access is turned off', async () => {
      render(<WebuiModalContent />);
      const { network: control } = await switches();
      await screen.findByRole('alert');
      fireEvent.click(control);
      await waitFor(() => expect(mocks.preferences['webui.desktop.allowRemote']).toBe(false));
      // Closing it again would clear the reason.
      expect(mocks.stop).not.toHaveBeenCalled();
      expect(screen.getByRole('alert')).toHaveTextContent('settings.webui.closedPort');
    });

    it('says so on a page that is already open', async () => {
      mocks.getStatus.mockResolvedValue(stopped);
      render(<WebuiModalContent />);
      const { enable } = await switches();
      await waitFor(() => expect(isOn(enable)).toBe(true));
      announce({ running: false, failure: { reason: 'other', port: 25982 } });
      expect(screen.getByRole('alert')).toHaveTextContent('settings.webui.closedOther');
      expect(isOn(enable)).toBe(true);
    });
  });

  describe('when the WebUI cannot reopen', () => {
    const openWith = (access: object): void => {
      savedChoices(true, access === network);
      mocks.getStatus.mockResolvedValue({ ...stopped, ...access, running: true });
      mocks.start.mockImplementation(async () => {
        mocks.getStatus.mockResolvedValue(closed('password'));
        return null;
      });
    };

    it('keeps network access off for the next launch', async () => {
      openWith(network);
      render(<WebuiModalContent />);
      const controls = await switches();
      await waitFor(() => expect(isOn(controls.network)).toBe(true));
      fireEvent.click(controls.network);
      expect(await screen.findByRole('alert')).toHaveTextContent('settings.webui.closedPassword');
      expect(mocks.message.error).toHaveBeenCalledWith('settings.webui.operationFailed');
      expect(mocks.message.success).not.toHaveBeenCalled();
      expect(mocks.preferences).toEqual({ 'webui.desktop.enabled': true, 'webui.desktop.allowRemote': false });
      expect(isOn(controls.network)).toBe(false);
    });

    it('does not remember network access that never opened', async () => {
      openWith(local);
      render(<WebuiModalContent />);
      const controls = await switches();
      await waitFor(() => expect(isOn(controls.enable)).toBe(true));
      fireEvent.click(controls.network);
      await screen.findByRole('alert');
      expect(mocks.preferences['webui.desktop.allowRemote']).toBe(false);
      await waitFor(() => expect(isOn(controls.network)).toBe(false));
    });
  });

  describe('that the host cannot save', () => {
    const saidNotSaved = { content: 'settings.webui.notSaved', duration: expect.any(Number) };
    beforeEach(() => {
      savedChoices(true, true);
      mocks.saveSettings.mockRejectedValueOnce(new Error('the host cannot save'));
    });

    /** Turn a Switch off twice: the host saves the choice only the second time. */
    const turnOffTwice = async (name: 'enable' | 'network', after: object): Promise<void> => {
      mocks.getStatus.mockResolvedValueOnce({ ...stopped, ...network, running: true });
      render(<WebuiModalContent />);
      const control = (await switches())[name];
      await waitFor(() => expect(isOn(control)).toBe(true));
      mocks.getStatus.mockResolvedValue(after);

      fireEvent.click(control);
      await waitFor(() => expect(mocks.message.error).toHaveBeenCalledExactlyOnceWith(saidNotSaved));
      // On again: the next launch opens it.
      await waitFor(() => expect(isOn(control)).toBe(true));
      expect(mocks.message.success).not.toHaveBeenCalled();

      await waitFor(() => expect(control).not.toHaveClass('arco-switch-loading'));
      fireEvent.click(control);
      await waitFor(() => expect(mocks.message.success).toHaveBeenCalledOnce());
      expect(isOn(control)).toBe(false);
    };

    it('closes the WebUI, says so and stays on until it is saved', async () => {
      await turnOffTwice('enable', stopped);
      expect(mocks.stop).toHaveBeenCalledTimes(2);
      expect(mocks.preferences).toEqual({ 'webui.desktop.enabled': false, 'webui.desktop.allowRemote': true });
    });

    it('closes network access, says so and stays on until it is saved', async () => {
      mocks.start.mockResolvedValue(local);
      await turnOffTwice('network', { ...stopped, ...local, running: true });
      expect(mocks.start.mock.calls).toEqual(Array(2).fill([expect.objectContaining({ allowRemote: false })]));
      expect(mocks.preferences).toEqual({ 'webui.desktop.enabled': true, 'webui.desktop.allowRemote': false });
    });

    it('says so also when the WebUI cannot reopen', async () => {
      mocks.getStatus.mockResolvedValue({ ...stopped, ...network, running: true });
      mocks.start.mockResolvedValue(null);
      render(<WebuiModalContent />);
      const controls = await switches();
      await waitFor(() => expect(isOn(controls.network)).toBe(true));
      mocks.getStatus.mockResolvedValue(closed('other'));
      fireEvent.click(controls.network);
      expect(await screen.findByRole('alert')).toHaveTextContent('settings.webui.closedOther');
      expect(mocks.message.error).toHaveBeenCalledWith(saidNotSaved);
      expect(isOn(controls.network)).toBe(true);
    });

    it('says so and stays on while the WebUI that was turned on is open', async () => {
      savedChoices(false, false);
      mocks.getStatus.mockResolvedValue(stopped);
      mocks.start.mockResolvedValue(local);
      render(<WebuiModalContent />);
      const { enable } = await switches();
      fireEvent.click(enable);
      await waitFor(() => expect(mocks.message.error).toHaveBeenCalledExactlyOnceWith(saidNotSaved));
      expect(mocks.message.success).not.toHaveBeenCalled();
      expect(isOn(enable)).toBe(true);
    });

    it('goes back to off if it was only for the next launch', async () => {
      savedChoices(false, false);
      mocks.getStatus.mockResolvedValue(stopped);
      render(<WebuiModalContent />);
      const { network: control } = await switches();
      fireEvent.click(control);
      await waitFor(() => expect(mocks.message.error).toHaveBeenCalledExactlyOnceWith(saidNotSaved));
      await waitFor(() => expect(isOn(control)).toBe(false));
    });
  });

  it.each(['enable', 'network'] as const)(
    'closes at once and frees both Switches while the host never answers: %s',
    async (name) => {
      vi.useFakeTimers();
      const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
      savedChoices(true, true);
      mocks.getStatus.mockResolvedValue({ ...stopped, ...network, running: true });
      render(<WebuiModalContent />);
      for (let renders = 0; renders < 3; renders++) await pass(0);
      const [enable, networkAccess] = screen.getAllByRole('switch');
      const control = { enable, network: networkAccess }[name];

      // A request without a time limit waits forever. The main process waits a minute whenever it asks the host.
      const afterAMinute = (reply: unknown) => () => new Promise((resolve) => setTimeout(resolve, 60_000, reply));
      mocks.saveSettings.mockImplementation(
        (_changes: object, limit?: number) =>
          new Promise((_resolve, reject) => limit && setTimeout(reject, limit, new Error('no answer')))
      );
      mocks.getStatus.mockImplementation(afterAMinute(closed('password')));
      mocks.start.mockImplementation(afterAMinute(null));

      fireEvent.click(control);
      await pass(0);
      expect(mocks.stop).toHaveBeenCalledOnce();

      await pass(75_000);
      expect(mocks.message.error).toHaveBeenCalledWith(expect.objectContaining({ content: 'settings.webui.notSaved' }));
      expect(isOn(control)).toBe(true);
      for (const usable of [enable, networkAccess]) expect(usable).not.toHaveClass('arco-switch-loading');
    }
  );

  const shownCode = async () => (await screen.findByText(/qr-login/)).textContent;
  /** Replace the generated password that the panel shows. */
  const choosePassword = async () => {
    // jsdom has no media queries; the form's grid subscribes to them.
    vi.stubGlobal('matchMedia', () => ({ matches: false, addListener: vi.fn(), removeListener: vi.fn() }));
    const shown = await screen.findByText('generated-password');
    fireEvent.click(shown.parentElement!.querySelector('button')!);
    fireEvent.change(await screen.findByPlaceholderText('settings.webui.newPasswordPlaceholder'), {
      target: { value: 'chosen-by-operator' },
    });
    fireEvent.change(screen.getByPlaceholderText('settings.webui.confirmPasswordPlaceholder'), {
      target: { value: 'chosen-by-operator' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'modal ok' }));
    await waitFor(() => expect(mocks.passwordChanged).toHaveBeenCalledOnce());
  };

  it('stops showing the generated password everywhere once it is replaced', async () => {
    mocks.getStatus.mockResolvedValue({ ...stopped, ...local, running: true, initialPassword: 'generated-password' });
    render(<WebuiModalContent />);
    await choosePassword();
    expect(mocks.changePassword).toHaveBeenCalledExactlyOnceWith({ newPassword: 'chosen-by-operator' });
    expect(screen.queryByText('generated-password')).toBeNull();
  });

  it('replaces the QR code together with the password', async () => {
    mocks.getStatus.mockResolvedValue({
      ...stopped,
      ...network,
      running: true,
      initialPassword: 'generated-password',
    });
    mocks.generateQRToken.mockResolvedValueOnce({ token: 'before', expires_at_ms: 0 });
    render(<WebuiModalContent />);
    expect(await shownCode()).toBe(`${network.networkUrl}/qr-login?token=before`);
    mocks.generateQRToken.mockResolvedValueOnce({ token: 'after', expires_at_ms: 0 });
    await choosePassword();
    await waitFor(async () => expect(await shownCode()).toBe(`${network.networkUrl}/qr-login?token=after`));
  });

  it('does not offer the earlier QR code when a new one cannot be made', async () => {
    mocks.getStatus.mockResolvedValue({
      ...stopped,
      ...network,
      running: true,
      initialPassword: 'generated-password',
    });
    render(<WebuiModalContent />);
    await shownCode();
    mocks.generateQRToken.mockRejectedValue(new Error('unavailable'));
    await choosePassword();
    expect(await screen.findByText('settings.webui.qrGenerateFailed')).toBeInTheDocument();
    expect(screen.queryByText(/qr-login/)).toBeNull();
  });

  it('replaces the QR code before it expires', async () => {
    vi.useFakeTimers();
    const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
    mocks.getStatus.mockResolvedValue({ ...stopped, ...network, running: true });
    render(<WebuiModalContent />);
    // The status, the code and its timer each take a render.
    for (let renders = 0; renders < 3; renders++) await pass(0);
    expect(mocks.generateQRToken).toHaveBeenCalledOnce();
    // A code is good for 5 minutes.
    await pass(3 * 60 * 1000);
    expect(mocks.generateQRToken).toHaveBeenCalledOnce();
    await pass(2 * 60 * 1000 - 1);
    expect(mocks.generateQRToken).toHaveBeenCalledTimes(2);
  });

  it('makes another QR code after some that failed, without offering an old one', async () => {
    vi.useFakeTimers();
    const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
    mocks.getStatus.mockResolvedValue({ ...stopped, ...network, running: true });
    render(<WebuiModalContent />);
    for (let renders = 0; renders < 3; renders++) await pass(0);
    expect(mocks.generateQRToken).toHaveBeenCalledOnce();

    const minutes = 60 * 1000;
    mocks.generateQRToken.mockRejectedValue(new Error('unavailable'));
    await pass(6 * minutes);
    expect(screen.queryByText(/qr-login/)).toBeNull();
    expect(screen.getByText('settings.webui.qrGenerateFailed')).toBeInTheDocument();
    // The page says it; a message appears for the first failure only.
    expect(mocks.message.error).toHaveBeenCalledOnce();

    mocks.generateQRToken.mockResolvedValue({ token: 'renewed', expires_at_ms: 0 });
    await pass(minutes);
    expect(screen.getByText(`${network.networkUrl}/qr-login?token=renewed`)).toBeInTheDocument();
  });
});

describe('Buttons on the home page', () => {
  const openLink = vi.fn();
  const quickActions = (
    <QuickActionButtons onOpenLink={openLink} onOpenBugReport={vi.fn()} inactiveBorderColor='' activeShadow='' />
  );

  it('ask for a star on the Studio repository', () => {
    render(quickActions);
    fireEvent.click(screen.getByText('conversation.welcome.quickActionStar'));
    expect(openLink).toHaveBeenCalledExactlyOnceWith('https://github.com/handochan/aelix-studio');
  });

  it('name the WebUI, not remote access', async () => {
    mocks.getStatus.mockResolvedValue({ running: true, port: 25982, allowRemote: false, localUrl: '' });
    render(quickActions);
    expect(await screen.findByText('settings.webui.name · settings.webui.running')).toBeInTheDocument();
  });

  it('show that the WebUI could not open', async () => {
    render(quickActions);
    act(() => mocks.statusChanged.mock.calls[0][0]({ running: false, failure: { reason: 'password', port: 25982 } }));
    expect(screen.getByText('settings.webui.name · settings.webui.operationFailed')).toBeInTheDocument();
  });
});

describe.each(supportedLanguages)('WebUI wording in %s', (language) => {
  // "Remote" and "anywhere" in the supported languages: the WebUI serves this computer, a LAN or a VPN.
  const GENERAL =
    /remot|anywhere|fernzugriff|distan[ct]|à distance|uzak|удал[её]нн|віддален|ریموت|远程|遠端|遠程|リモート|원격|外网|外網|외부/i;

  beforeEach(() => {
    const file = `packages/desktop/src/renderer/services/i18n/locales/${language}/settings.json`;
    mocks.strings = JSON.parse(fs.readFileSync(file, 'utf8')) as Strings;
    const failure = { reason: 'port', port: 25982 };
    mocks.getStatus.mockResolvedValue({ running: false, failure, port: 25982, allowRemote: false, localUrl: '' });
  });

  it('offers other devices the LAN and VPN only', async () => {
    const { container } = render(<WebuiModalContent />);
    expect(await screen.findByRole('alert')).toHaveTextContent('25982');
    const strings = mocks.strings!;
    for (const key of ['webui.description', 'webui.allowRemote', 'webui.allowRemoteDesc', 'webui.featureRemoteDesc']) {
      expect(strings[key]).toContain('VPN');
      expect(container.textContent).toContain(strings[key]);
    }
    expect(container.textContent).not.toMatch(GENERAL);

    fireEvent.click(screen.getByRole('button', { name: String(strings['webui.letButlerSetup']) }));
    const { prompt } = mocks.talkToButler.mock.calls[0][0] as { prompt: string };
    expect(prompt).toContain('VPN');
    expect(prompt).not.toMatch(GENERAL);
  });

  it('does not send the user to a Butler that cannot answer', async () => {
    mocks.butlerCanAnswer = false;
    const { container } = render(<WebuiModalContent />);
    await screen.findByRole('alert');
    expect(container.textContent).toContain(mocks.strings!['webui.allowRemoteDesc']);
    expect(container.textContent).not.toContain(mocks.strings!['webui.letButlerSetup']);
    mocks.butlerCanAnswer = true;
  });

  it('uses the same terms in feedback and does not advise a public tunnel', () => {
    const { bugReportModuleWebui, bugReportModuleWebuiDescription, wecom } = mocks.strings as Record<string, string> & {
      wecom: Record<string, string>;
    };
    for (const text of [bugReportModuleWebui, bugReportModuleWebuiDescription, wecom.callbackHint]) {
      expect(text).toContain('VPN');
      expect(text).not.toMatch(GENERAL);
    }
    expect(mocks.strings!['webui.name']).toBe('WebUI');
    expect(`${wecom.callbackHint} ${wecom.callbackRecommendation}`).not.toMatch(/ngrok|tunnel|cloudflare/i);
  });
});
