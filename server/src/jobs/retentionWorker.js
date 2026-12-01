import { RetentionService } from '../services/retention.service.js';
import { env } from '../config/env.js';

let retentionTimer = null;
let initialStartupTimer = null;
let isSweepRunning = false;

const workerState = {
  active: false,
  intervalMs: env.RETENTION_SWEEP_INTERVAL_MS || 3600000,
  lastSweepAt: null,
  lastSweepDurationMs: null,
  lastPurgedIncidents: 0,
  lastSweepError: null,
  totalSweeps: 0,
};

export function runRetentionSweepOnce(options = {}) {
  if (isSweepRunning) {
    return null;
  }

  isSweepRunning = true;
  try {
    const summary = RetentionService.runGlobalPurgeSweep(options);
    workerState.lastSweepAt = summary.ranAt;
    workerState.lastSweepDurationMs = summary.durationMs;
    workerState.lastPurgedIncidents = summary.incidentsPurged;
    workerState.lastSweepError = null;
    workerState.totalSweeps += 1;

    if (summary.incidentsPurged > 0 || summary.jobsPruned > 0) {
      console.log(
        `🧹 [RetentionWorker] Purged ${summary.incidentsPurged} expired incident(s), ${summary.testRunsPurged} test run(s), and ${summary.jobsPruned} stale job(s) across ${summary.projectsScanned} project(s) in ${summary.durationMs}ms.`
      );
    }

    return summary;
  } catch (err) {
    workerState.lastSweepError = err.message;
    console.error('[RetentionWorker] Sweep failed:', err.message);
    return null;
  } finally {
    isSweepRunning = false;
  }
}

export function startRetentionWorker(
  intervalMs = env.RETENTION_SWEEP_INTERVAL_MS || 3600000,
  initialDelayMs = 15000
) {
  if (retentionTimer || initialStartupTimer) return;

  workerState.active = true;
  workerState.intervalMs = intervalMs;

  if (initialDelayMs >= 0) {
    initialStartupTimer = setTimeout(() => {
      initialStartupTimer = null;
      runRetentionSweepOnce();
    }, initialDelayMs);

    if (typeof initialStartupTimer.unref === 'function') {
      initialStartupTimer.unref();
    }
  }

  retentionTimer = setInterval(() => {
    runRetentionSweepOnce();
  }, intervalMs);

  if (typeof retentionTimer.unref === 'function') {
    retentionTimer.unref();
  }

  console.log(
    `✓ Automated Telemetry Retention & Purge Worker active (Sweep Interval: ${Math.round(intervalMs / 60000)}m)`
  );
}

export function stopRetentionWorker() {
  if (initialStartupTimer) {
    clearTimeout(initialStartupTimer);
    initialStartupTimer = null;
  }
  if (retentionTimer) {
    clearInterval(retentionTimer);
    retentionTimer = null;
  }
  workerState.active = false;
}

export function getRetentionWorkerStatus() {
  return {
    ...workerState,
    isSweepRunning,
  };
}
