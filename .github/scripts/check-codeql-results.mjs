// Adapted from js-ai-driven-development-pipeline-template, 72a3856, scripts/check-codeql-results.mjs.
import { readFileSync, readdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Quote newlines and escape modern and legacy workflow command delimiters.
const quote = (value) =>
  JSON.stringify(String(value))
    .replaceAll('::', '\\u003a\\u003a')
    .replaceAll('##[', '##\\u005b');

function reportsIn(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = join(directory, entry.name);
    return entry.isDirectory()
      ? reportsIn(file)
      : entry.isFile() && /\.sarif(?:\.json)?$/.test(entry.name)
        ? [file]
        : [];
  });
}

function describeNotification(notification) {
  const descriptor =
    notification?.descriptor?.id ??
    notification?.associatedRule?.id ??
    'unknown diagnostic';
  const locations = Array.isArray(notification?.locations)
    ? notification.locations
        .map((location) => {
          const physical = location?.physicalLocation;
          return `${physical?.artifactLocation?.uri ?? 'unknown location'}:${physical?.region?.startLine ?? '?'}`;
        })
        .join(', ')
    : '';
  return `${descriptor} ${locations}`;
}

function validNotification(notification, message, level) {
  return (
    notification &&
    !Array.isArray(notification) &&
    typeof notification === 'object' &&
    typeof message === 'string' &&
    ['error', 'warning', 'note', 'none'].includes(level)
  );
}

// TypeInferenceConsistencyCounts.ql emits an internal aggregate, without
// a source location. Keep errors and all extraction diagnostics actionable.
function internalCount(key, notification, level, message) {
  return (
    key === 'toolExecutionNotifications' &&
    level === 'warning' &&
    notification.descriptor?.id ===
      'rust/diagnostics/type-inference-consistency-counts' &&
    !notification.locations?.length &&
    message === 'Non-unique certain type information'
  );
}

function checkNotification(notification, key, file, runIndex, failures) {
  if (process.env.CI_SCRIPTS_DEBUG === '1') {
    console.log(quote(JSON.stringify(notification)));
  }
  const level = notification?.level ?? 'warning';
  const message =
    notification?.message?.text ?? notification?.message?.markdown;
  if (!validNotification(notification, message, level)) {
    failures.push(`${file} run ${runIndex}: malformed ${key} notification`);
  } else if (internalCount(key, notification, level, message)) {
    console.log('CodeQL internal Rust type inference count:', quote(message));
  } else if (level === 'error' || level === 'warning') {
    failures.push(
      `${file} run ${runIndex}: ${key} ${describeNotification(notification)} [${level}] ${message}`
    );
  }
}

function invocationDiagnostics(invocation, file, runIndex) {
  const failures = [];
  for (const key of [
    'toolExecutionNotifications',
    'toolConfigurationNotifications',
  ]) {
    const notifications = invocation[key];
    if (notifications === undefined) {
      continue;
    }
    if (!Array.isArray(notifications)) {
      failures.push(`${file} run ${runIndex}: malformed ${key}`);
      continue;
    }
    for (const notification of notifications) {
      checkNotification(notification, key, file, runIndex, failures);
    }
  }
  return failures;
}

// Alert 34 follows the shell's explicit Windows executable lookup, including
// relative paths resolved against cwd. Require every flow to start there.
// Local SARIF can lack the line hashes added during upload.
function at(location, file, line) {
  const physical = location?.physicalLocation;
  return (
    physical?.artifactLocation?.uri === file &&
    physical.region?.startLine === line
  );
}

function intentionalLookup(result) {
  return (
    result?.ruleId === 'js/shell-command-injection-from-environment' &&
    result.locations?.length === 1 &&
    at(result.locations[0], 'js/src/bun-shell/subprocess.mjs', 438) &&
    result.codeFlows?.length &&
    result.codeFlows.every(
      (flow) =>
        flow.threadFlows?.length &&
        flow.threadFlows.every((thread) =>
          at(
            thread.locations?.[0]?.location,
            'js/src/bun-shell/builtin.mjs',
            161
          )
        )
    )
  );
}

function checkFinding(result, context) {
  if (intentionalLookup(result)) {
    console.log('Reviewed Windows executable lookup (CodeQL alert 34)');
    return [];
  }
  const physical = result?.locations?.[0]?.physicalLocation;
  return [
    `${context}: ${result?.ruleId} at ${physical?.artifactLocation?.uri}:${physical?.region?.startLine}`,
  ];
}

function validInvocations(invocations) {
  return (
    Array.isArray(invocations) &&
    invocations.every((invocation) => invocation?.executionSuccessful === true)
  );
}

function checkRun(run, index, file) {
  const { tool, results, invocations = [] } = run ?? {};
  const name = tool?.driver?.name;
  if (
    typeof name !== 'string' ||
    !name.trim() ||
    !Array.isArray(results) ||
    !validInvocations(invocations)
  ) {
    throw new Error(
      `Invalid results/tool or unsuccessful invocation in run ${index}`
    );
  }
  return [
    ...invocations.flatMap((invocation) =>
      invocationDiagnostics(invocation, file, index)
    ),
    ...results.flatMap((finding) =>
      checkFinding(finding, `${file} run ${index}`)
    ),
  ];
}

function checkReport(file) {
  const report = JSON.parse(readFileSync(file, 'utf8'));
  if (
    report?.version !== '2.1.0' ||
    !Array.isArray(report.runs) ||
    !report.runs.length
  ) {
    throw new Error('Invalid SARIF version or missing runs');
  }
  return report.runs.flatMap((run, index) => {
    try {
      return checkRun(run, index, file);
    } catch (error) {
      return [`${file}: ${error.message}`];
    }
  });
}

function checkInterpreter(logs, failures) {
  try {
    const evidenceFiles = readdirSync(logs).filter((name) =>
      name.endsWith('.log')
    );
    if (!evidenceFiles.length) {
      failures.push('Missing CodeQL interpreter logs');
    }
    for (const name of evidenceFiles) {
      const content = readFileSync(join(logs, name), 'utf8');
      if (!content.trim() || /\b(?:ERROR|FATAL)\b/.test(content)) {
        failures.push(`Empty or failed CodeQL interpreter log: ${name}`);
      }
    }
  } catch (error) {
    failures.push(error.message);
  }
}

export function checkCodeqlResults(directory, logs) {
  const files = reportsIn(directory);
  if (!files.length) {
    throw new Error(`Missing CodeQL SARIF reports: ${directory}`);
  }
  const failures = [];
  checkInterpreter(logs, failures);
  for (const file of files) {
    try {
      failures.push(...checkReport(file));
    } catch (error) {
      failures.push(`${file}: ${error.message}`);
    }
  }
  if (failures.length) {
    throw new Error(failures.join('\n'));
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  try {
    checkCodeqlResults(process.argv[2], process.argv[3]);
  } catch (error) {
    console.error(quote(error.message));
    process.exitCode = 1;
  }
}
