import type { App, Session, WebContents } from 'electron';
import { createServer } from 'node:net';
import { isExternalStudioResource, isFileAddress } from '@/common/utils/urlValidation';

// electron-updater's HTTP executor uses a separate, in-memory session.
export const STUDIO_UPDATER_PARTITION = 'electron-updater';

const guarded = new WeakSet<Session['webRequest']>();

/** Apply the switch at request time, including redirects and subresources in document guests. */
export function protectStudioResources(
  session: Pick<Session, 'webRequest'>,
  offline: () => boolean,
  isNetworkRelay?: (url: URL) => boolean
): void {
  if (guarded.has(session.webRequest)) return;
  guarded.add(session.webRequest);
  session.webRequest.onBeforeRequest(({ url }, reply) => {
    if (!offline()) {
      reply({});
      return;
    }
    const target = URL.parse(url);
    if (!target) {
      reply({ cancel: true });
      return;
    }
    // These native routes can turn a loopback request into an external one.
    reply({ cancel: isNetworkRelay?.(target) === true || isExternalStudioResource(target) });
  });
}

let discardProxy: Promise<string> | undefined;

function localDiscardProxy(application: Pick<App, 'once'>): Promise<string> {
  discardProxy ??= new Promise<string>((resolve, reject) => {
    const server = createServer((socket) => socket.destroy());
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('Studio offline proxy could not bind'));
        return;
      }
      application.once('will-quit', () => server.close());
      server.unref();
      resolve(`socks5://127.0.0.1:${address.port}`);
    });
  }).catch((error) => {
    discardProxy = undefined;
    throw error;
  });
  return discardProxy;
}

/** Backstop renderer preconnects, which can bypass URL request interception. */
async function setStudioRendererOffline(
  application: Pick<App, 'once'>,
  rendererSession: Pick<Session, 'setProxy' | 'closeAllConnections'>,
  offline: boolean
): Promise<void> {
  await rendererSession.setProxy(
    offline ? { mode: 'fixed_servers', proxyRules: await localDiscardProxy(application) } : { mode: 'system' }
  );
  // Enable only when every session has disconnected its connections.
  if (offline) await rendererSession.closeAllConnections();
  else await rendererSession.closeAllConnections().catch(console.error);
}

const managedSessions = new Set<Session>();
let rendererOffline = false;
let transportChange = Promise.resolve();

function serializeTransport(change: () => Promise<void>): Promise<void> {
  const pending = transportChange.then(change);
  transportChange = pending.catch(() => {});
  return pending;
}

/** Prepare a managed session before its first guest is allowed to navigate. */
export function prepareStudioRendererSession(
  application: Pick<App, 'once'>,
  session: Session,
  offline: () => boolean,
  isNetworkRelay?: (url: URL) => boolean
): Promise<void> {
  protectStudioResources(session, offline, isNetworkRelay);
  return serializeTransport(async () => {
    if (managedSessions.has(session)) return;
    if (rendererOffline) await setStudioRendererOffline(application, session, true);
    managedSessions.add(session);
  });
}

export function isManagedStudioRendererSession(session: Session): boolean {
  return managedSessions.has(session);
}

/** Set the policy before navigation, including frames embedded in a managed window. */
export function applyStudioRendererNetworkPolicy(contents: WebContents): void {
  if (managedSessions.has(contents.session)) {
    contents.setWebRTCIPHandlingPolicy(rendererOffline ? 'disable_non_proxied_udp' : 'default');
  }
}

/** What a page may do in a preview or in the in-app browser. Nothing here reaches a device. */
const PAGE_PERMISSIONS = new Set([
  'fullscreen',
  'pointerLock',
  'clipboard-sanitized-write',
  // A sign-in that is embedded in another site needs its own cookies.
  'storage-access',
  'top-level-storage-access',
]);

/**
 * The in-app browser and previews ask for no device permissions. Studio's own window keeps
 * what Electron gives to a session without these handlers. Any other window counts as a page.
 */
export function limitPagePermissions(
  session: Pick<Session, 'setPermissionRequestHandler' | 'setPermissionCheckHandler' | 'setDevicePermissionHandler'>,
  isStudioWindow: (contents: WebContents) => boolean = () => false
): void {
  // A frame from another site in a page comes without contents.
  const isStudio = (contents: WebContents | null) => contents !== null && isStudioWindow(contents);
  session.setPermissionRequestHandler((contents, permission, callback) =>
    callback(isStudio(contents) || PAGE_PERMISSIONS.has(permission))
  );
  session.setPermissionCheckHandler((contents, permission) =>
    isStudio(contents) ? permission !== 'deprecated-sync-clipboard-read' : PAGE_PERMISSIONS.has(permission)
  );
  // USB, serial and HID. Studio does not offer to choose such a device either.
  session.setDevicePermissionHandler(() => false);
}

const withoutHash = (address: string): string | undefined => {
  const url = URL.parse(address);
  if (url) url.hash = '';
  return url?.href;
};

/** Studio's own window shows only Studio. A link to a website opens in the browser of the computer. */
export function keepStudioInItsWindow(
  contents: Pick<WebContents, 'setWindowOpenHandler' | 'on'>,
  rendererUrls: string[],
  openInBrowser: (url: string) => Promise<void>
): void {
  const studio = new Set(rendererUrls.map(withoutHash));
  const leave = (url: string): void => {
    if (/^(https?|mailto):/i.test(url)) void openInBrowser(url).catch(console.error);
  };
  contents.setWindowOpenHandler(({ url }) => {
    leave(url);
    return { action: 'deny' };
  });
  contents.on('will-navigate', (event) => {
    if (studio.has(withoutHash(event.url))) return;
    event.preventDefault();
    leave(event.url);
  });
}

/** The in-app browser opens web addresses. An HTML file of a project has its place in a preview. */
export function refuseFiles(session: Pick<Session, 'webRequest'>): void {
  session.webRequest.onBeforeRequest(({ url }, reply) => reply({ cancel: isFileAddress(url) }));
}

/** Switch every app-managed renderer partition together, preserving explicit browser partitions. */
export function setStudioRenderersOffline(
  application: Pick<App, 'once'>,
  offline: boolean,
  getContents: () => WebContents[]
): Promise<void> {
  return serializeTransport(async () => {
    const sessions = [...managedSessions];
    const changed = await Promise.allSettled(
      sessions.map((session) => setStudioRendererOffline(application, session, offline))
    );
    const failure = changed.find((result) => result.status === 'rejected');
    if (failure) {
      await Promise.allSettled(
        sessions.map((session) => setStudioRendererOffline(application, session, rendererOffline))
      );
      throw failure.reason;
    }
    rendererOffline = offline;
    for (const contents of getContents()) applyStudioRendererNetworkPolicy(contents);
  });
}

type BackgroundNetworkApp = Pick<App, 'commandLine' | 'on' | 'configureHostResolver'>;

/** Disable unsolicited engine services while retaining user-configured network access. */
export function configureBackgroundNetworking(application: BackgroundNetworkApp): void {
  for (const flag of ['disable-background-networking', 'disable-component-update', 'disable-domain-reliability']) {
    application.commandLine.appendSwitch(flag);
  }
  application.on('ready', () => {
    // Keep the OS resolver policy; do not silently upgrade it to a public DoH endpoint.
    application.configureHostResolver({ enableBuiltInResolver: false, secureDnsMode: 'off' });
  });
}
