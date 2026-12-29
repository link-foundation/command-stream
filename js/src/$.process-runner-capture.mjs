import { StringDecoder } from 'node:string_decoder';
import { trace } from './$.trace.mjs';

export class CaptureError extends Error {
  constructor(stream, cause) {
    super(cause.message, { cause });
    this.name = 'CaptureError';
    this.code = cause.code;
    this.stream = stream;
  }
}

export function validateCaptureLimit(limit) {
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0)) {
    throw new RangeError('captureLimit must be a non-negative safe integer');
  }
}

// Capture is independent of live delivery. Keep only a prefix per descriptor,
// and copy partial chunks so a short prefix cannot pin a huge backing buffer.
export class Capture {
  constructor({ capture, captureLimit }) {
    validateCaptureLimit(captureLimit);
    this.enabled = capture;
    this.limit = captureLimit;
    this.stdout = capture ? [] : null;
    this.stderr = capture ? [] : null;
    this.stdin = [];
    this.bytes = { stdout: 0, stderr: 0, stdin: 0 };
    this.status = { stdout: 'complete', stderr: 'complete', stdin: 'complete' };
  }

  append(stream, data, status) {
    if (!this.enabled) {
      return;
    }
    if (status && status !== 'complete') {
      this.status[stream] = status;
    }
    if (!data?.length) {
      return;
    }
    const remaining = (this.limit ?? Infinity) - this.bytes[stream];
    let chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (chunk.length > remaining) {
      this.status[stream] = 'truncated';
      if (!remaining) {
        return;
      }
      chunk = Buffer.from(chunk.subarray(0, remaining));
    }
    this[stream].push(chunk);
    this.bytes[stream] += chunk.length;
  }

  // Finalize each stream separately, after exit. One failed decode must not
  // erase another stream or be mistaken for a failed process launch.
  result(runner, fields) {
    const result = { ...fields };
    for (const stream of Object.keys(this.status)) {
      result[stream] = undefined;
      if (!this.enabled) {
        continue;
      }
      try {
        if (!this[stream].length) {
          result[stream] = '';
          continue;
        }
        const bytes = Buffer.concat(this[stream]);
        // Do not flush a partial trailing UTF-8 character at a byte boundary.
        result[stream] =
          this.status[stream] === 'truncated'
            ? new StringDecoder('utf8').write(bytes)
            : bytes.toString('utf8');
      } catch (cause) {
        this.status[stream] = 'failed';
        runner._captureError ??= new CaptureError(stream, cause);
        trace(
          'ProcessRunner',
          () => `Capture failed for ${stream}: ${cause.message}`
        );
      }
    }
    if (
      this.enabled &&
      (this.limit !== undefined ||
        Object.values(this.status).some((s) => s !== 'complete'))
    ) {
      result.captureStatus = this.status;
    }
    return result;
  }
}

export function resetCapture(runner) {
  const capture = new Capture(runner.options);
  runner._capture = capture;
  runner.outChunks = capture.stdout;
  runner.errChunks = capture.stderr;
  runner.inChunks = capture.stdin;
}
