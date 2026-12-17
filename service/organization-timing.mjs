export function organizationTimings() {
  return { captureMs: 0, modelSetupMs: 0, inferenceMs: 0, validationMs: 0, executionMs: 0, totalMs: null };
}

// Record settled work, including failed/cancelled stages; repeated calls accumulate.
export async function timeOrganizationStage(timings, key, work) {
  const started = performance.now();
  try {
    return await work();
  } finally {
    timings[key] += Math.max(0, performance.now() - started);
  }
}
