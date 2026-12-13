/**
 * TypeScript declarations for `command-stream/process-runner`.
 */

export { ProcessRunner } from './index.js';
export type {
  CommandResult,
  CommandSpec,
  ProcessExitStatus,
  ProcessOptions,
  ProcessRunnerEvents,
  StartOptions,
  StreamChunk,
  StreamResult,
} from './index.js';

export {
  CommandBuilder,
  command,
  StreamPipeline,
  stream,
  merge,
} from './index.js';
