/**
 * Changes to the user's terminal CLI (D04 stage 2, Studio #165): the helper service uses
 * these and nothing else from this directory.
 */
export { needsCheckout } from './checkout.js';
export {
  changeTerminal,
  stillRunning,
  type TerminalContext,
  type TerminalHeld,
  type TerminalOutcome,
  type TerminalRequest,
} from './run.js';
