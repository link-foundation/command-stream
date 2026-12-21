import { test, expect } from 'bun:test';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { checkCodeqlResults } from '../../.github/scripts/check-codeql-results.mjs';

test('rejects missing evidence, failed analysis and new findings alongside reviewed lookup', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codeql-'));
  try {
    const check = () => checkCodeqlResults(dir, dir);
    expect(check).toThrow('Missing CodeQL SARIF');
    const original = JSON.parse(
      gunzipSync(
        readFileSync(
          new URL(
            '../../dev/log/issues/270/pulls/271/javascript.sarif.gz',
            import.meta.url
          )
        )
      )
    );
    const findings = original.runs[0].results;
    const run = { tool: { driver: { name: 'CodeQL' } }, results: findings };
    const save = () =>
      writeFileSync(
        join(dir, 'results.sarif'),
        JSON.stringify({ version: '2.1.0', runs: [run] })
      );
    save();
    expect(check).toThrow('Missing CodeQL interpreter');
    writeFileSync(join(dir, 'interpret.log'), 'INFO: done');
    expect(check).toThrow('incomplete-sanitization');
    run.results = findings.filter((item) =>
      item.locations[0].physicalLocation.artifactLocation.uri.endsWith(
        '/subprocess.mjs'
      )
    );
    expect(run.results).toHaveLength(1);
    save();
    check();
    run.results[0].codeFlows[0].threadFlows[0].locations[0].location
      .physicalLocation.region.startLine++;
    save();
    expect(check).toThrow('shell-command-injection');
    run.results = [];
    const notification = {
      descriptor: { id: 'rust/diagnostics/type-inference-consistency-counts' },
      message: { text: 'Non-unique certain type information' },
      level: 'warning',
    };
    run.invocations = [
      { executionSuccessful: true, toolExecutionNotifications: [notification] },
    ];
    save();
    check();
    notification.level = 'error';
    save();
    expect(check).toThrow('type-inference-consistency-counts');
    notification.level = 'warning';
    notification.descriptor.id = 'rust/diagnostics/extraction-warnings';
    save();
    expect(check).toThrow('extraction-warnings');
    run.invocations = [{ executionSuccessful: false }];
    save();
    expect(check).toThrow('unsuccessful invocation');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
