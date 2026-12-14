/**
 * S3 delegated children (Studio #93): read-only model of parent-bound child
 * records over the H2 relay. Slice 2 adds approvals, steer/stop and the wake
 * (`children/notices` with `state.wake`) on top of this state.
 */
export { startChildRecords, backoffDelay, ACK_TIMEOUT_MS, STABLE_MS, STREAM_EVENTS } from './driver';
export type { ChildRecordsDriver, ChildRecordsTransport, ChildRecordsClock, RelayCallBody } from './driver';
export { createHostChildRecordsTransport } from './host';
export { callsInFlight, selectChildRecordsNeeds, wantsRead, MAX_CONCURRENT_CALLS } from './needs';
export { childCardId, identityAt, MAX_KEPT_EVENTS } from './records';
export {
  createChildRecordsState,
  reduceChildRecords,
  MAX_BUFFER_BYTES,
  MAX_BUFFER_FRAMES,
  MAX_READ_RETRIES,
} from './reducer';
export { S3_EVENTS, S3_METHODS, childEnd, childState, token } from './wire';
export type * from './types';
