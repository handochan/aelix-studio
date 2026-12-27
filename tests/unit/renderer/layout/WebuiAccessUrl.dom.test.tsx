import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getStatus: vi.fn(),
  start: vi.fn(),
  stop: vi.fn(),
  changePassword: vi.fn(),
  passwordChanged: vi.fn(),
  statusChanged: vi.fn(),
  generateQRToken: vi.fn(),
  savePreference: vi.fn(),
  preferences: {} as Record<string, unknown>,
  message: { success: vi.fn(), error: vi.fn() },
  talkToButler: vi.fn(),
  openExternal: vi.fn(),
  writeText: vi.fn(),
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
vi.mock('@/common/config/configService', () => ({
  configService: { get: (key: string) => mocks.preferences[key], set: mocks.savePreference },
}));
vi.mock('@/renderer/utils/platform', () => ({ isElectronDesktop: () => true }));
vi.mock('@/renderer/hooks/assistant/useTalkToButler', () => ({ useTalkToButler: () => mocks.talkToButler }));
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
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en-US' } }),
}));

import WebuiModalContent from '@/renderer/components/settings/SettingsModal/contents/WebuiModalContent';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.preferences = { 'webui.desktop.allowRemote': false };
  mocks.savePreference.mockResolvedValue(undefined);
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
  afterEach(() => vi.unstubAllGlobals());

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
    expect(mocks.savePreference).toHaveBeenCalledWith('webui.desktop.allowRemote', true);
  });

  it('turns off network access of a WebUI that reopened after the page was shown', async () => {
    mocks.preferences['webui.desktop.allowRemote'] = true;
    mocks.getStatus.mockResolvedValueOnce(stopped).mockResolvedValue({ ...stopped, ...network, running: true });
    mocks.start.mockResolvedValue(local);
    render(<WebuiModalContent />);
    const { network: control } = await switches();
    await waitFor(() => expect(isOn(control)).toBe(true));
    fireEvent.click(control);
    await waitFor(() => expect(mocks.savePreference).toHaveBeenCalledWith('webui.desktop.allowRemote', false));
    expect(mocks.start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ allowRemote: false }));
    expect(isOn(control)).toBe(false);
  });

  it('only saves the choice while the WebUI is off', async () => {
    mocks.getStatus.mockResolvedValue(stopped);
    render(<WebuiModalContent />);
    fireEvent.click((await switches()).network);
    await waitFor(() => expect(mocks.savePreference).toHaveBeenCalledWith('webui.desktop.allowRemote', true));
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

  it('says so and shows the WebUI as off when it could not open', async () => {
    mocks.getStatus.mockResolvedValue(stopped);
    mocks.start.mockResolvedValue(null);
    render(<WebuiModalContent />);
    const { enable } = await switches();
    fireEvent.click(enable);
    await waitFor(() => expect(mocks.message.error).toHaveBeenCalledWith('settings.webui.startFailed'));
    await waitFor(() => expect(isOn(enable)).toBe(false));
    expect(mocks.savePreference).not.toHaveBeenCalled();
  });

  it('closes the WebUI even if the switch cannot be saved', async () => {
    mocks.getStatus.mockResolvedValue({ ...stopped, ...network, running: true });
    mocks.stop.mockResolvedValue(undefined);
    mocks.savePreference.mockRejectedValue(new Error('backend unavailable'));
    render(<WebuiModalContent />);
    const { enable } = await switches();
    await waitFor(() => expect(isOn(enable)).toBe(true));
    fireEvent.click(enable);
    await waitFor(() => expect(mocks.message.error).toHaveBeenCalled());
    expect(mocks.stop).toHaveBeenCalledOnce();
  });

  it('stops showing the generated password everywhere once it is replaced', async () => {
    // jsdom has no media queries; the form's grid subscribes to them.
    vi.stubGlobal('matchMedia', () => ({ matches: false, addListener: vi.fn(), removeListener: vi.fn() }));
    mocks.getStatus.mockResolvedValue({ ...stopped, ...local, running: true, initialPassword: 'generated-password' });
    render(<WebuiModalContent />);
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
    expect(mocks.changePassword).toHaveBeenCalledExactlyOnceWith({ newPassword: 'chosen-by-operator' });
    expect(screen.queryByText('generated-password')).toBeNull();
  });
});
