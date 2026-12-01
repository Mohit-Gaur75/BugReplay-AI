import { getDb } from '../db/db.js';
import { AuditService, AUDIT_ACTIONS } from './audit.service.js';
import { metrics } from './metrics.service.js';
import { getProjectRole, ROLE_RANKS } from '../middleware/rbac.js';
import { sseService } from '../modules/incidents/sse.service.js';

export const PLAN_RETENTION_DAYS = {
  FREE: 7,
  PRO: 30,
  TEAM: 90,
};

const DEFAULT_RETENTION_DAYS = 7;

/**
 * Resolves effective retention window for a project, capped by its owner's subscription tier.
 */
export function resolveEffectiveRetention(ownerPlanTier, customRetentionDays = null) {
  const planKey = (ownerPlanTier || 'FREE').toUpperCase();
  const planMaxDays = PLAN_RETENTION_DAYS[planKey] || DEFAULT_RETENTION_DAYS;

  const parsedCustom =
    customRetentionDays !== null && customRetentionDays !== undefined && customRetentionDays !== ''
      ? parseInt(customRetentionDays, 10)
      : null;

  if (Number.isInteger(parsedCustom) && parsedCustom > 0) {
    return {
      planTier: planKey,
      planMaxDays,
      customDays: parsedCustom,
      effectiveDays: Math.min(parsedCustom, planMaxDays),
      isCustom: true,
    };
  }

  return {
    planTier: planKey,
    planMaxDays,
    customDays: null,
    effectiveDays: planMaxDays,
    isCustom: false,
  };
}

function broadcastToProjectMembers(db, projectId, eventName, payload) {
  try {
    const ownerRow = db.prepare('SELECT user_id FROM projects WHERE id = ?').get(projectId);
    const memberRows = db.prepare('SELECT user_id FROM project_members WHERE project_id = ?').all(projectId);
    const recipientIds = new Set();

    if (ownerRow?.user_id) recipientIds.add(ownerRow.user_id);
    for (const m of memberRows) {
      if (m.user_id) recipientIds.add(m.user_id);
    }

    for (const recipientId of recipientIds) {
      sseService.broadcastToUser(recipientId, eventName, payload);
    }
  } catch {
    // Non-blocking SSE notification
  }
}

export class RetentionService {
  /**
   * Returns current retention policy & expirable count for a project.
   */
  static getProjectPolicy(userId, projectId, now = new Date()) {
    const role = getProjectRole(userId, projectId);
    if (!role) {
      const error = new Error('Project not found or you do not have permission to access it.');
      error.statusCode = 404;
      error.code = 'PROJECT_NOT_FOUND';
      error.isOperational = true;
      throw error;
    }

    const db = getDb();
    const project = db.prepare(`
      SELECT
        p.id,
        p.name,
        p.user_id,
        p.retention_days,
        p.retention_last_purge_at,
        u.plan_tier as owner_plan_tier
      FROM projects p
      JOIN users u ON u.id = p.user_id
      WHERE p.id = ?
    `).get(projectId);

    if (!project) {
      const error = new Error('Project not found.');
      error.statusCode = 404;
      error.code = 'PROJECT_NOT_FOUND';
      error.isOperational = true;
      throw error;
    }

    const policy = resolveEffectiveRetention(project.owner_plan_tier, project.retention_days);
    const refTime = now instanceof Date ? now.getTime() : new Date(now).getTime();
    const cutoffIso = new Date(refTime - policy.effectiveDays * 24 * 60 * 60 * 1000).toISOString();

    const stats = db.prepare(`
      SELECT
        COUNT(*) as total_incidents,
        SUM(CASE WHEN datetime(COALESCE(last_seen_at, created_at)) < datetime(?) THEN 1 ELSE 0 END) as expired_incidents,
        MIN(COALESCE(last_seen_at, created_at)) as oldest_activity_at
      FROM incidents
      WHERE project_id = ?
    `).get(cutoffIso, projectId);

    return {
      projectId: project.id,
      projectName: project.name,
      userRole: role,
      ...policy,
      retentionBasis: 'last_activity',
      cutoffAt: cutoffIso,
      lastPurgeAt: project.retention_last_purge_at || null,
      totalIncidents: stats?.total_incidents || 0,
      expiredIncidentsCount: stats?.expired_incidents || 0,
      oldestActivityAt: stats?.oldest_activity_at || null,
    };
  }

  /**
   * Updates custom retention days for a project (null resets to plan default).
   */
  static updateProjectPolicy(actorUserId, projectId, { retentionDays }, req = null) {
    const role = getProjectRole(actorUserId, projectId);
    if (!role || ROLE_RANKS[role] < ROLE_RANKS.ADMIN) {
      const error = new Error('Only project owners and administrators can update telemetry retention policies.');
      error.statusCode = role ? 403 : 404;
      error.code = role ? 'INSUFFICIENT_PERMISSIONS' : 'PROJECT_NOT_FOUND';
      error.isOperational = true;
      throw error;
    }

    const db = getDb();
    const project = db.prepare(`
      SELECT p.id, p.name, p.retention_days, u.plan_tier as owner_plan_tier
      FROM projects p
      JOIN users u ON u.id = p.user_id
      WHERE p.id = ?
    `).get(projectId);

    if (!project) {
      const error = new Error('Project not found.');
      error.statusCode = 404;
      error.code = 'PROJECT_NOT_FOUND';
      error.isOperational = true;
      throw error;
    }

    const planKey = (project.owner_plan_tier || 'FREE').toUpperCase();
    const planMaxDays = PLAN_RETENTION_DAYS[planKey] || DEFAULT_RETENTION_DAYS;

    let normalizedDays = null;
    if (retentionDays !== null && retentionDays !== undefined && retentionDays !== '') {
      const parsed = Number(retentionDays);
      if (!Number.isInteger(parsed) || parsed < 1) {
        const error = new Error('Retention window must be a whole number of at least 1 day.');
        error.statusCode = 400;
        error.code = 'INVALID_RETENTION_DAYS';
        error.isOperational = true;
        throw error;
      }
      if (parsed > planMaxDays) {
        const error = new Error(
          `Retention window (${parsed} days) exceeds your ${planKey} plan maximum of ${planMaxDays} days. Upgrade your plan to extend telemetry retention.`
        );
        error.statusCode = 400;
        error.code = 'RETENTION_EXCEEDS_PLAN_LIMIT';
        error.isOperational = true;
        throw error;
      }
      normalizedDays = parsed;
    }

    const previousDays = project.retention_days ?? null;
    db.prepare('UPDATE projects SET retention_days = ? WHERE id = ?').run(normalizedDays, projectId);

    AuditService.record({
      projectId,
      actorId: actorUserId,
      action: AUDIT_ACTIONS.RETENTION_POLICY_UPDATED,
      targetType: 'PROJECT',
      targetId: projectId,
      targetName: project.name,
      details: {
        previousRetentionDays: previousDays,
        newRetentionDays: normalizedDays,
        effectiveDays: normalizedDays ?? planMaxDays,
        planMaxDays,
      },
      req,
    });

    return this.getProjectPolicy(actorUserId, projectId);
  }

  /**
   * Purges expired incidents (and cascaded test_runs / related jobs) for a single project.
   */
  static purgeProject(projectId, options = {}) {
    const {
      dryRun = false,
      actorId = null,
      trigger = 'worker',
      now = new Date(),
      req = null,
    } = options;

    const db = getDb();
    const project = db.prepare(`
      SELECT p.id, p.name, p.user_id, p.retention_days, u.plan_tier as owner_plan_tier
      FROM projects p
      JOIN users u ON u.id = p.user_id
      WHERE p.id = ?
    `).get(projectId);

    if (!project) {
      const error = new Error('Project not found.');
      error.statusCode = 404;
      error.code = 'PROJECT_NOT_FOUND';
      error.isOperational = true;
      throw error;
    }

    const policy = resolveEffectiveRetention(project.owner_plan_tier, project.retention_days);
    const refTime = now instanceof Date ? now.getTime() : new Date(now).getTime();
    const cutoffIso = new Date(refTime - policy.effectiveDays * 24 * 60 * 60 * 1000).toISOString();

    const previewCounts = db.prepare(`
      SELECT COUNT(*) as count
      FROM incidents
      WHERE project_id = ?
        AND datetime(COALESCE(last_seen_at, created_at)) IS NOT NULL
        AND datetime(COALESCE(last_seen_at, created_at)) < datetime(?)
    `).get(projectId, cutoffIso);

    const testRunsRow = db.prepare(`
      SELECT COUNT(*) as count
      FROM test_runs
      WHERE incident_id IN (
        SELECT id FROM incidents
        WHERE project_id = ?
          AND datetime(COALESCE(last_seen_at, created_at)) IS NOT NULL
          AND datetime(COALESCE(last_seen_at, created_at)) < datetime(?)
      )
    `).get(projectId, cutoffIso);

    const jobsRow = db.prepare(`
      SELECT COUNT(*) as count
      FROM jobs
      WHERE json_extract(payload, '$.incidentId') IN (
        SELECT id FROM incidents
        WHERE project_id = ?
          AND datetime(COALESCE(last_seen_at, created_at)) IS NOT NULL
          AND datetime(COALESCE(last_seen_at, created_at)) < datetime(?)
      )
    `).get(projectId, cutoffIso);

    const incidentsEligible = previewCounts?.count || 0;
    const testRunsEligible = testRunsRow?.count || 0;
    const jobsEligible = jobsRow?.count || 0;

    if (dryRun) {
      return {
        projectId: project.id,
        projectName: project.name,
        dryRun: true,
        effectiveDays: policy.effectiveDays,
        cutoffAt: cutoffIso,
        incidentsPurged: incidentsEligible,
        testRunsPurged: testRunsEligible,
        jobsPruned: jobsEligible,
      };
    }

    let deletedIncidents = 0;
    let prunedJobs = 0;

    const purgeTx = db.transaction(() => {
      if (incidentsEligible > 0) {
        const jobRes = db.prepare(`
          DELETE FROM jobs
          WHERE json_extract(payload, '$.incidentId') IN (
            SELECT id FROM incidents
            WHERE project_id = ?
              AND datetime(COALESCE(last_seen_at, created_at)) IS NOT NULL
              AND datetime(COALESCE(last_seen_at, created_at)) < datetime(?)
          )
        `).run(projectId, cutoffIso);
        prunedJobs = jobRes.changes || 0;

        // ON DELETE CASCADE automatically deletes child test_runs rows
        const incRes = db.prepare(`
          DELETE FROM incidents
          WHERE project_id = ?
            AND datetime(COALESCE(last_seen_at, created_at)) IS NOT NULL
            AND datetime(COALESCE(last_seen_at, created_at)) < datetime(?)
        `).run(projectId, cutoffIso);
        deletedIncidents = incRes.changes || 0;
      }

      db.prepare('UPDATE projects SET retention_last_purge_at = CURRENT_TIMESTAMP WHERE id = ?').run(projectId);
    });

    purgeTx();

    const testRunsPurged = deletedIncidents > 0 ? testRunsEligible : 0;

    if (deletedIncidents > 0) {
      AuditService.record({
        projectId,
        actorId: trigger === 'manual' ? actorId : null,
        actorEmail: trigger === 'manual' ? null : 'retention-worker@bugreplay.dev',
        actorRole: trigger === 'manual' ? null : 'SYSTEM',
        action: AUDIT_ACTIONS.TELEMETRY_PURGED,
        targetType: 'PROJECT',
        targetId: projectId,
        targetName: project.name,
        details: {
          trigger,
          effectiveDays: policy.effectiveDays,
          cutoffAt: cutoffIso,
          incidentsPurged: deletedIncidents,
          testRunsPurged,
          jobsPruned: prunedJobs,
        },
        req,
      });

      broadcastToProjectMembers(db, projectId, 'retention.purged', {
        projectId,
        incidentsPurged: deletedIncidents,
        effectiveDays: policy.effectiveDays,
        timestamp: new Date().toISOString(),
      });
    }

    return {
      projectId: project.id,
      projectName: project.name,
      dryRun: false,
      effectiveDays: policy.effectiveDays,
      cutoffAt: cutoffIso,
      incidentsPurged: deletedIncidents,
      testRunsPurged,
      jobsPruned: prunedJobs,
    };
  }

  /**
   * Executes a retention purge for a project authorized via user RBAC.
   */
  static manualPurgeForProject(actorUserId, projectId, { dryRun = false, now = new Date(), req = null } = {}) {
    const role = getProjectRole(actorUserId, projectId);
    if (!role || ROLE_RANKS[role] < ROLE_RANKS.ADMIN) {
      const error = new Error('Only project owners and administrators can manually purge project telemetry.');
      error.statusCode = role ? 403 : 404;
      error.code = role ? 'INSUFFICIENT_PERMISSIONS' : 'PROJECT_NOT_FOUND';
      error.isOperational = true;
      throw error;
    }

    const result = this.purgeProject(projectId, {
      dryRun,
      actorId: actorUserId,
      trigger: 'manual',
      now,
      req,
    });

    if (!dryRun) {
      metrics.recordRetentionPurge(result.incidentsPurged, result.jobsPruned);
    }

    return result;
  }

  /**
   * Cleans up expired invitations and aged terminal background jobs globally.
   */
  static cleanupStaleSystemRecords(now = new Date()) {
    const db = getDb();
    const refTime = now instanceof Date ? now.getTime() : new Date(now).getTime();
    const thirtyDaysAgoIso = new Date(refTime - 30 * 24 * 60 * 60 * 1000).toISOString();

    let jobsPruned = 0;
    let invitationsPruned = 0;

    db.transaction(() => {
      const jobDel = db.prepare(`
        DELETE FROM jobs
        WHERE status IN ('COMPLETED', 'FAILED')
          AND datetime(updated_at) IS NOT NULL
          AND datetime(updated_at) < datetime(?)
      `).run(thirtyDaysAgoIso);
      jobsPruned = jobDel.changes || 0;

      const invDel = db.prepare(`
        DELETE FROM project_invitations
        WHERE (status IN ('REVOKED', 'EXPIRED') AND datetime(expires_at) < datetime(?))
           OR (status = 'PENDING' AND datetime(expires_at) < datetime(?))
      `).run(thirtyDaysAgoIso, thirtyDaysAgoIso);
      invitationsPruned = invDel.changes || 0;
    })();

    return { jobsPruned, invitationsPruned };
  }

  /**
   * Sweeps all projects in the database and purges expired telemetry according to each owner's tier.
   */
  static runGlobalPurgeSweep(options = {}) {
    const { now = new Date(), dryRun = false } = options;
    const startMs = Date.now();
    const db = getDb();

    const projects = db.prepare('SELECT id FROM projects').all();
    const perProject = [];
    let totalIncidentsPurged = 0;
    let totalTestRunsPurged = 0;
    let totalJobsPruned = 0;

    for (const proj of projects) {
      try {
        const res = this.purgeProject(proj.id, { dryRun, trigger: 'worker', now });
        perProject.push(res);
        totalIncidentsPurged += res.incidentsPurged;
        totalTestRunsPurged += res.testRunsPurged;
        totalJobsPruned += res.jobsPruned;
      } catch (err) {
        console.error(`[RetentionService] Failed purging project ${proj.id}:`, err.message);
      }
    }

    let systemPruned = { jobsPruned: 0, invitationsPruned: 0 };
    if (!dryRun) {
      systemPruned = this.cleanupStaleSystemRecords(now);
      totalJobsPruned += systemPruned.jobsPruned;
      metrics.recordRetentionPurge(totalIncidentsPurged, totalJobsPruned);
    }

    return {
      dryRun,
      ranAt: new Date(now instanceof Date ? now.getTime() : now).toISOString(),
      durationMs: Date.now() - startMs,
      projectsScanned: projects.length,
      incidentsPurged: totalIncidentsPurged,
      testRunsPurged: totalTestRunsPurged,
      jobsPruned: totalJobsPruned,
      invitationsPruned: systemPruned.invitationsPruned,
      perProject,
    };
  }

  /**
   * Summarizes retention status across all projects where user has access.
   */
  static getUserRetentionSummary(userId, now = new Date()) {
    const db = getDb();
    const user = db.prepare('SELECT id, plan_tier FROM users WHERE id = ?').get(userId);
    const planKey = (user?.plan_tier || 'FREE').toUpperCase();
    const planMaxDays = PLAN_RETENTION_DAYS[planKey] || DEFAULT_RETENTION_DAYS;

    const projectRows = db.prepare(`
      SELECT DISTINCT p.id
      FROM projects p
      LEFT JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = ?
      WHERE p.user_id = ? OR pm.user_id = ?
      ORDER BY p.created_at DESC
    `).all(userId, userId, userId);

    const projects = [];
    let totalIncidents = 0;
    let totalExpiredIncidents = 0;

    for (const row of projectRows) {
      const status = this.getProjectPolicy(userId, row.id, now);
      projects.push(status);
      totalIncidents += status.totalIncidents;
      totalExpiredIncidents += status.expiredIncidentsCount;
    }

    return {
      planTier: planKey,
      planMaxDays,
      totalProjects: projects.length,
      totalIncidents,
      totalExpiredIncidents,
      projects,
    };
  }

  /**
   * Purges expired incidents across all projects where caller is OWNER or ADMIN.
   */
  static purgeUserManagedProjects(userId, { dryRun = false, now = new Date(), req = null } = {}) {
    const db = getDb();
    const candidateRows = db.prepare(`
      SELECT DISTINCT p.id
      FROM projects p
      LEFT JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = ?
      WHERE p.user_id = ? OR pm.role IN ('OWNER', 'ADMIN')
    `).all(userId, userId);

    let incidentsPurged = 0;
    let testRunsPurged = 0;
    let jobsPruned = 0;
    const perProject = [];

    for (const row of candidateRows) {
      const res = this.purgeProject(row.id, {
        dryRun,
        actorId: userId,
        trigger: 'manual',
        now,
        req,
      });
      perProject.push(res);
      incidentsPurged += res.incidentsPurged;
      testRunsPurged += res.testRunsPurged;
      jobsPruned += res.jobsPruned;
    }

    if (!dryRun) {
      metrics.recordRetentionPurge(incidentsPurged, jobsPruned);
    }

    return {
      dryRun,
      projectsScanned: candidateRows.length,
      incidentsPurged,
      testRunsPurged,
      jobsPruned,
      perProject,
    };
  }
}
