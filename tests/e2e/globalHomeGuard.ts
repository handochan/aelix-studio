/**
 * Run-level real-home guard. A worker reports a guard failure through its exit code, which does not
 * fail a Playwright run, so the main process compares the account home once more after all workers.
 */
import { guardStudioHome, scratchRootPrefix } from '../../scripts/local-run/isolation.mjs';

export default function globalSetup(): () => void {
  const check = guardStudioHome();
  // The shared fixture's scratch roots all start with this prefix.
  return () => check([scratchRootPrefix()]);
}
