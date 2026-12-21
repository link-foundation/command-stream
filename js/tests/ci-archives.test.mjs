import { expect, test } from 'bun:test';
import { gzipSync } from 'node:zlib';
import {
  archiveScanner,
  scanCompressed,
} from '../../.github/scripts/check-archives.mjs';

test('nested evidence reaches the scanner without extraction', () => {
  const batches = [];
  const scanner = archiveScanner((bytes) => batches.push(bytes.toString()));
  const compressed = gzipSync(gzipSync('probe'));
  scanCompressed('job.txt.gz.gz', compressed, scanner.add);
  scanner.flush();
  expect(batches).toEqual(['\njob.txt\nprobe']);
  expect(() =>
    scanCompressed('job.gz', compressed, scanner.add, { remaining: 2 })
  ).toThrow();
  expect(() =>
    scanCompressed('job.tar.gz', gzipSync('truncated'), scanner.add)
  ).toThrow();
});
