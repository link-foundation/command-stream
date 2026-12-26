import { CdnProbeError } from './deno-cdn-retry.mjs';

async function queueTimedOut(request, url) {
  try {
    const response = await request(url, { signal: AbortSignal.timeout(45000) });
    return (
      response.status === 408 &&
      (await response.text()).trim() ===
        'timeout, the module is not built yet, please try refreshing the page.'
    );
  } catch {
    return false;
  }
}

// After the three hosted attempts, require the same queue diagnostic
// on both the immutable head and the independent base revision.
async function confirmQueueOutage(request, url, baseRevision) {
  const baseUrl = url.replace(/@[a-f0-9]{40}\//, `@${baseRevision}/`);
  return (
    /^[a-f0-9]{40}$/.test(baseRevision) &&
    baseUrl !== url &&
    (await queueTimedOut(request, url)) &&
    (await queueTimedOut(request, baseUrl))
  );
}

// The checkout HTTP probe must pass before this hosted-only probe is called.
// A public CDN outage cannot be repaired by a pull request. Confirm the
// exact outage independently; never suppress a compiler or execution failure.
export async function probeHostedCdn(
  url,
  { probe, eventName, baseRevision, fetch: request = fetch, log = console.log }
) {
  try {
    await probe(url);
    return;
  } catch (error) {
    const diagnostic =
      error instanceof CdnProbeError
        ? error.stderr.replace(/\u001b\[[\d;]*m/g, '')
        : '';
    const failure = diagnostic.match(
      /TypeError: Import '([^']+)' failed: (500 Internal Server Error|408 Request Timeout)/
    );
    if (failure?.[1] !== url || !url.startsWith('https://esm.sh/gh/')) {
      throw error;
    }

    if (failure[2] === '408 Request Timeout') {
      const recovery =
        'Check the esm.sh GitHub build queue and rerun the Deno CDN job when it recovers.';
      if (eventName !== 'pull_request') {
        throw new Error(recovery, { cause: error });
      }
      if (!(await confirmQueueOutage(request, url, baseRevision))) {
        throw error;
      }
      log(
        `::warning::Skipping only esm.sh GitHub compilation: both head and base returned build queue timeouts. The checkout HTTP probe passed. ${recovery}`
      );
      return;
    }

    let storageOutage = false;
    try {
      const response = await request(url, {
        signal: AbortSignal.timeout(15000),
      });
      storageOutage =
        response.status === 500 &&
        /^mkdir \/esm\/npm\/\.install-\d+: no space left on device$/.test(
          (await response.text()).trim()
        );
    } catch {
      // A failed diagnostic request is not proof of the storage outage.
    }
    if (!storageOutage) {
      throw error;
    }

    const recovery =
      'Ask the esm.sh operator to free storage under /esm/npm, then rerun the Deno CDN job.';
    if (eventName !== 'pull_request') {
      throw new Error(
        `esm.sh GitHub compilation is out of disk space. ${recovery}`,
        {
          cause: error,
        }
      );
    }
    const reason = [
      'Skipping only esm.sh GitHub compilation: confirmed upstream storage outage (no space left on device).',
      'The checkout HTTP probe with real esm.sh dependencies already passed.',
      recovery,
    ].join(' ');
    log(`::warning::${reason}`);
  }
}
