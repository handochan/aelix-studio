// Core types for @aionui/web-host (M3 interface contract, locked for M4-M8)

/**
 * App metadata injected by host environment (Electron or Node)
 */
export type AppMetadata = {
  version: string;
  isPackaged: boolean;
  resourcesPath: string;
  userDataPath: string;
  /** Verified host bundle for this platform when it is not `<resourcesPath>/bundled-aioncore/<platform>-<arch>`. */
  bundledHostDirectory?: string;
};

/**
 * Backend binary resolver function injected by host environment
 */
export type BackendBinaryResolver = () => string;

/**
 * System dirs exported to the backend via AIONUI_{CACHE,WORK,LOG}_DIR env.
 * Backend surfaces these on `/api/system/info`. Omit and the backend inherits
 * process.env, which may carry stale values from the parent shell — better to
 * be explicit.
 */
export type BackendSystemDirs = {
  cacheDir: string;
  workDir: string;
  logDir: string;
};

/**
 * Options for starting WebHost
 */
export type WebHostOptions = {
  app: AppMetadata;
  staticDir: string;
  port?: number;
  /** Let devices on the same LAN or VPN connect. Refused while the operator account has no password. */
  allowRemote?: boolean;
  /**
   * Runs once the backend answers and before any listener opens: a fresh data directory registers
   * its operator here, so nobody can connect to an instance without one.
   */
  beforeListen?: (backendPort: number) => Promise<void>;
  /** Read the owning desktop's current policy at request time. */
  readOfflineMode?: () => boolean;
  dataDir?: string;
  logDir?: string;
  dirs?: BackendSystemDirs;
  backend:
    | { kind: 'ownBackend'; resolveBackend: BackendBinaryResolver }
    /** `fetch` asks a backend that another process launched, and whose launch credential only that process holds. */
    | { kind: 'useExistingBackend'; port: number; fetch?: (url: string, options?: RequestInit) => Promise<Response> };
};

/**
 * Handle returned by startWebHost
 */
export type WebHostHandle = {
  port: number;
  backendPort: number;
  url: string;
  localUrl: string;
  networkUrl?: string;
  lanIP?: string;
  stop: () => Promise<void>;
};
