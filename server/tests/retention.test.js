import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import fs from 'fs';
import crypto from 'crypto';
process.env.NODE_ENV = 'test';

import { createApp } from '../src/app.js';
import { initDb, closeDb } from '../src/db/db.js';
import { runMigrations } from '../src/db/migrations.js';
import { RetentionService, resolveEffectiveRetention } from '../src/services/retention.service.js';
import { TeamsService } from '../src/modules/projects/teams.service.js';
import { AUDIT_ACTIONS } from '../src/services/audit.service.js';
import {
  startRetentionWorker,
  stopRetentionWorker,
  runRetentionSweepOnce,
  getRetentionWorkerStatus,
} from '../src/jobs/retentionWorker.js';

const TEST_DB_PATH = './data/test_retention.db';

function daysAgoIso(days) {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
}

function insertIncidentWithDates(db, { projectId, message, createdAt, lastSeenAt = createdAt, includeTestRun = false, includeJob = false }) {
  const incidentId = crypto.randomUUID();
  db.prepare(`
    INSERT INTO incidents (
      id, project_id, error_message, error_type, page_url, telemetry_json,
      status, generation_status, created_at, last_seen_at
    ) VALUES (?, ?, ?, 'TypeError', 'https://retention.test/app', '[]', 'OPEN', 'COMPLETED', ?, ?)
  `).run(incidentId, projectId, message, createdAt, lastSeenAt);

  let runId = null;
  if (includeTestRun) {
    runId = crypto.randomUUID();
    db.prepare(`
      INSERT INTO test_runs (id, incident_id, status, exit_code, duration_ms, created_at)
      VALUES (?, ?, 'REPRODUCED', 1, 120, ?)
    `).run(runId, incidentId, createdAt);
  }

  let jobId = null;
  if (includeJob) {
    jobId = crypto.randomUUID();
    db.prepare(`
      INSERT INTO jobs (id, type, payload, status, created_at, updated_at)
      VALUES (?, 'AI_SYNTHESIS', ?, 'COMPLETED', ?, ?)
    `).run(jobId, JSON.stringify({ incidentId, projectId }), createdAt, createdAt);
  }

  return { incidentId, runId, jobId };
}

describe('Automated Telemetry Retention & Purge Worker', () => {
  let app;
  let db;

  let freeOwnerToken, freeOwnerId;
  let proOwnerToken, proOwnerId;
  let teamOwnerToken, teamOwnerId;
  let adminToken, adminId, adminEmail;
  let memberToken, memberId, memberEmail;
  let viewerToken, viewerId, viewerEmail;
  let outsiderToken;

  let freeProjectId;
  let proProjectId;
  let teamProjectId;

  before(async () => {
    if (fs.existsSync(TEST_DB_PATH)) {
      try {
        fs.unlinkSync(TEST_DB_PATH);
      } catch {}
    }

    db = initDb(TEST_DB_PATH);
    runMigrations(db);
    app = createApp();

    const rand = crypto.randomUUID().slice(0, 8);

    // 1. Free tier owner
    const rFree = await request(app)
      .post('/api/v1/auth/register')
      .send({ email: `ret_free_${rand}@bugreplay.dev`, password: 'Password123!' });
    freeOwnerToken = rFree.body.data.token;
    freeOwnerId = rFree.body.data.user.id;

    // 2. Pro tier owner
    const rPro = await request(app)
      .post('/api/v1/auth/register')
      .send({ email: `ret_pro_${rand}@bugreplay.dev`, password: 'Password123!' });
    proOwnerToken = rPro.body.data.token;
    proOwnerId = rPro.body.data.user.id;
    db.prepare("UPDATE users SET plan_tier = 'PRO' WHERE id = ?").run(proOwnerId);

    // 3. Team tier owner
    const rTeam = await request(app)
      .post('/api/v1/auth/register')
      .send({ email: `ret_team_${rand}@bugreplay.dev`, password: 'Password123!' });
    teamOwnerToken = rTeam.body.data.token;
    teamOwnerId = rTeam.body.data.user.id;
    db.prepare("UPDATE users SET plan_tier = 'TEAM' WHERE id = ?").run(teamOwnerId);

    // 4. Team RBAC teammates on freeProjectId
    adminEmail = `ret_admin_${rand}@bugreplay.dev`;
    const rAdmin = await request(app).post('/api/v1/auth/register').send({ email: adminEmail, password: 'Password123!' });
    adminToken = rAdmin.body.data.token;
    adminId = rAdmin.body.data.user.id;

    memberEmail = `ret_member_${rand}@bugreplay.dev`;
    const rMember = await request(app).post('/api/v1/auth/register').send({ email: memberEmail, password: 'Password123!' });
    memberToken = rMember.body.data.token;
    memberId = rMember.body.data.user.id;

    viewerEmail = `ret_viewer_${rand}@bugreplay.dev`;
    const rViewer = await request(app).post('/api/v1/auth/register').send({ email: viewerEmail, password: 'Password123!' });
    viewerToken = rViewer.body.data.token;
    viewerId = rViewer.body.data.user.id;

    const rOut = await request(app)
      .post('/api/v1/auth/register')
      .send({ email: `ret_outsider_${rand}@bugreplay.dev`, password: 'Password123!' });
    outsiderToken = rOut.body.data.token;

    // Create projects
    const pFree = await request(app)
      .post('/api/v1/projects')
      .set('Authorization', `Bearer ${freeOwnerToken}`)
      .send({ name: 'Free Storefront' });
    freeProjectId = pFree.body.data.project.id;

    const pPro = await request(app)
      .post('/api/v1/projects')
      .set('Authorization', `Bearer ${proOwnerToken}`)
      .send({ name: 'Pro SaaS App' });
    proProjectId = pPro.body.data.project.id;

    const pTeam = await request(app)
      .post('/api/v1/projects')
      .set('Authorization', `Bearer ${teamOwnerToken}`)
      .send({ name: 'Team Enterprise App' });
    teamProjectId = pTeam.body.data.project.id;

    // Assign RBAC members on freeProjectId
    await TeamsService.inviteMember(freeOwnerId, freeProjectId, { email: adminEmail, role: 'ADMIN' });
    await TeamsService.inviteMember(freeOwnerId, freeProjectId, { email: memberEmail, role: 'MEMBER' });
    await TeamsService.inviteMember(freeOwnerId, freeProjectId, { email: viewerEmail, role: 'VIEWER' });
  });

  after(() => {
    stopRetentionWorker();
    closeDb();
    if (fs.existsSync(TEST_DB_PATH)) {
      try {
        fs.unlinkSync(TEST_DB_PATH);
      } catch {}
    }
  });

  test('Migration 009 initializes retention columns on projects table', () => {
    const columns = db.prepare("PRAGMA table_info('projects')").all().map((c) => c.name);
    assert.ok(columns.includes('retention_days'), 'Missing retention_days column');
    assert.ok(columns.includes('retention_last_purge_at'), 'Missing retention_last_purge_at column');
  });

  test('resolveEffectiveRetention enforces FREE (7d), PRO (30d), TEAM (90d) defaults and caps custom downgrades', () => {
    const freeDefault = resolveEffectiveRetention('FREE', null);
    assert.equal(freeDefault.effectiveDays, 7);
    assert.equal(freeDefault.planMaxDays, 7);
    assert.equal(freeDefault.isCustom, false);

    const proDefault = resolveEffectiveRetention('PRO', null);
    assert.equal(proDefault.effectiveDays, 30);

    const teamDefault = resolveEffectiveRetention('TEAM', null);
    assert.equal(teamDefault.effectiveDays, 90);

    // Custom shorter limit allowed
    const stricterFree = resolveEffectiveRetention('FREE', 3);
    assert.equal(stricterFree.effectiveDays, 3);
    assert.equal(stricterFree.isCustom, true);

    // If project had 60d while on TEAM, downgrading to FREE clamps effectiveDays to 7
    const downgradedCap = resolveEffectiveRetention('FREE', 60);
    assert.equal(downgradedCap.effectiveDays, 7);
    assert.equal(downgradedCap.planMaxDays, 7);
  });

  test('purgeProject dryRun previews counts without deleting expired rows', () => {
    const expired = insertIncidentWithDates(db, {
      projectId: freeProjectId,
      message: 'Old expired bug (10d ago)',
      createdAt: daysAgoIso(10),
      includeTestRun: true,
      includeJob: true,
    });

    const fresh = insertIncidentWithDates(db, {
      projectId: freeProjectId,
      message: 'Recent active bug (2d ago)',
      createdAt: daysAgoIso(2),
      includeTestRun: true,
    });

    // Recurring bug started 12 days ago, but occurred again 1 day ago (should NOT expire!)
    const activeRecurring = insertIncidentWithDates(db, {
      projectId: freeProjectId,
      message: 'Recurring crash still happening yesterday',
      createdAt: daysAgoIso(12),
      lastSeenAt: daysAgoIso(1),
    });

    const dryRes = RetentionService.purgeProject(freeProjectId, { dryRun: true });
    assert.equal(dryRes.dryRun, true);
    assert.equal(dryRes.incidentsPurged, 1);
    assert.equal(dryRes.testRunsPurged, 1);
    assert.equal(dryRes.jobsPruned, 1);

    // Verify all 3 incidents remain intact after dryRun
    const remaining = db.prepare('SELECT id FROM incidents WHERE project_id = ?').all(freeProjectId).map((r) => r.id);
    assert.ok(remaining.includes(expired.incidentId));
    assert.ok(remaining.includes(fresh.incidentId));
    assert.ok(remaining.includes(activeRecurring.incidentId));
  });

  test('purgeProject deletes expired incidents, cascades test_runs, prunes jobs, preserves active/recurring bugs, and writes audit log', () => {
    const purgeRes = RetentionService.purgeProject(freeProjectId, {
      dryRun: false,
      trigger: 'worker',
    });

    assert.equal(purgeRes.dryRun, false);
    assert.equal(purgeRes.incidentsPurged, 1);
    assert.equal(purgeRes.testRunsPurged, 1);
    assert.equal(purgeRes.jobsPruned, 1);

    // Only the 2 fresh/recurring incidents should remain in freeProjectId
    const rows = db.prepare('SELECT error_message FROM incidents WHERE project_id = ?').all(freeProjectId);
    assert.equal(rows.length, 2);
    assert.ok(rows.some((r) => r.error_message.includes('Recent active bug')));
    assert.ok(rows.some((r) => r.error_message.includes('Recurring crash still happening')));

    // Audit log recorded TELEMETRY_PURGED
    const audit = db
      .prepare('SELECT action, actor_role, details FROM audit_logs WHERE project_id = ? AND action = ? ORDER BY created_at DESC LIMIT 1')
      .get(freeProjectId, AUDIT_ACTIONS.TELEMETRY_PURGED);
    assert.ok(audit, 'Audit log should record TELEMETRY_PURGED');
    assert.equal(audit.actor_role, 'SYSTEM');
    const parsedDetails = JSON.parse(audit.details);
    assert.equal(parsedDetails.incidentsPurged, 1);
  });

  test('runGlobalPurgeSweep enforces different retention tiers (PRO 30d, TEAM 90d) and cleans aged jobs/invitations', () => {
    // PRO project (30d retention): 20d kept, 35d purged
    insertIncidentWithDates(db, { projectId: proProjectId, message: 'Pro fresh 20d', createdAt: daysAgoIso(20) });
    insertIncidentWithDates(db, { projectId: proProjectId, message: 'Pro stale 35d', createdAt: daysAgoIso(35) });

    // TEAM project (90d retention): 60d kept, 95d purged
    insertIncidentWithDates(db, { projectId: teamProjectId, message: 'Team fresh 60d', createdAt: daysAgoIso(60) });
    insertIncidentWithDates(db, { projectId: teamProjectId, message: 'Team stale 95d', createdAt: daysAgoIso(95) });

    // Orphaned >30d old COMPLETED job + expired invitation (>30d expired)
    const oldJobId = crypto.randomUUID();
    db.prepare(`
      INSERT INTO jobs (id, type, payload, status, created_at, updated_at)
      VALUES (?, 'AI_SYNTHESIS', '{"incidentId":"missing"}', 'COMPLETED', ?, ?)
    `).run(oldJobId, daysAgoIso(40), daysAgoIso(40));

    const oldInvId = crypto.randomUUID();
    db.prepare(`
      INSERT INTO project_invitations (id, project_id, email, role, token, invited_by, status, created_at, expires_at)
      VALUES (?, ?, 'expired@bugreplay.dev', 'VIEWER', ?, ?, 'PENDING', ?, ?)
    `).run(oldInvId, teamProjectId, crypto.randomBytes(8).toString('hex'), teamOwnerId, daysAgoIso(50), daysAgoIso(40));

    const sweep = runRetentionSweepOnce();
    assert.ok(sweep);
    assert.equal(sweep.incidentsPurged, 2, 'Should purge 1 PRO (35d) + 1 TEAM (95d)');
    assert.ok(sweep.jobsPruned >= 1);
    assert.equal(sweep.invitationsPruned, 1);

    const proRows = db.prepare('SELECT error_message FROM incidents WHERE project_id = ?').all(proProjectId);
    assert.equal(proRows.length, 1);
    assert.equal(proRows[0].error_message, 'Pro fresh 20d');

    const teamRows = db.prepare('SELECT error_message FROM incidents WHERE project_id = ?').all(teamProjectId);
    assert.equal(teamRows.length, 1);
    assert.equal(teamRows[0].error_message, 'Team fresh 60d');

    assert.equal(db.prepare('SELECT id FROM jobs WHERE id = ?').get(oldJobId), undefined);
    assert.equal(db.prepare('SELECT id FROM project_invitations WHERE id = ?').get(oldInvId), undefined);
  });

  test('Project Retention APIs enforce RBAC & tier limits and execute manual purge', async () => {
    // 1. Viewer can inspect retention policy
    const viewerGet = await request(app)
      .get(`/api/v1/projects/${freeProjectId}/retention`)
      .set('Authorization', `Bearer ${viewerToken}`);
    assert.equal(viewerGet.status, 200);
    assert.equal(viewerGet.body.data.policy.effectiveDays, 7);

    // 2. Outsider gets 404
    const outsiderGet = await request(app)
      .get(`/api/v1/projects/${freeProjectId}/retention`)
      .set('Authorization', `Bearer ${outsiderToken}`);
    assert.equal(outsiderGet.status, 404);

    // 3. Member & Viewer cannot update retention policy (403)
    const memberPatch = await request(app)
      .patch(`/api/v1/projects/${freeProjectId}/retention`)
      .set('Authorization', `Bearer ${memberToken}`)
      .send({ retentionDays: 3 });
    assert.equal(memberPatch.status, 403);

    const viewerPurge = await request(app)
      .post(`/api/v1/projects/${freeProjectId}/retention/purge`)
      .set('Authorization', `Bearer ${viewerToken}`);
    assert.equal(viewerPurge.status, 403);

    // 4. Admin cannot set retention higher than owner plan cap (FREE = 7d)
    const overLimit = await request(app)
      .patch(`/api/v1/projects/${freeProjectId}/retention`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ retentionDays: 30 });
    assert.equal(overLimit.status, 400);
    assert.equal(overLimit.body.error.code, 'RETENTION_EXCEEDS_PLAN_LIMIT');

    // 5. Admin sets custom stricter 1-day retention window -> triggers audit log
    const customSet = await request(app)
      .patch(`/api/v1/projects/${freeProjectId}/retention`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ retentionDays: 1 });
    assert.equal(customSet.status, 200);
    assert.equal(customSet.body.data.policy.effectiveDays, 1);
    assert.equal(customSet.body.data.policy.isCustom, true);

    // Previously preserved 2-day-old incident is now eligible for purge under 1-day custom rule!
    assert.ok(customSet.body.data.policy.expiredIncidentsCount >= 1);

    // 6. Admin runs manual purge
    const manualPurge = await request(app)
      .post(`/api/v1/projects/${freeProjectId}/retention/purge`)
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(manualPurge.status, 200);
    assert.ok(manualPurge.body.data.purge.incidentsPurged >= 1);

    // Verify RETENTION_POLICY_UPDATED was logged in audit_logs
    const policyAudit = db
      .prepare('SELECT action FROM audit_logs WHERE project_id = ? AND action = ?')
      .get(freeProjectId, AUDIT_ACTIONS.RETENTION_POLICY_UPDATED);
    assert.ok(policyAudit);

    // 7. Reset retention to plan default (null)
    const resetRes = await request(app)
      .patch(`/api/v1/projects/${freeProjectId}/retention`)
      .set('Authorization', `Bearer ${freeOwnerToken}`)
      .send({ retentionDays: null });
    assert.equal(resetRes.status, 200);
    assert.equal(resetRes.body.data.policy.effectiveDays, 7);
    assert.equal(resetRes.body.data.policy.isCustom, false);
  });

  test('Billing Retention API summarizes user projects, runs scoped manual purge, and exposes Prometheus/health telemetry', async () => {
    // Seed 1 expired incident in teamProjectId and 1 in proProjectId
    insertIncidentWithDates(db, { projectId: teamProjectId, message: 'Billing test expired 92d', createdAt: daysAgoIso(92) });
    insertIncidentWithDates(db, { projectId: proProjectId, message: 'Other user expired 40d', createdAt: daysAgoIso(40) });

    // Start & stop worker briefly to verify lifecycle state
    startRetentionWorker(3600000, -1);
    const workerStatus = getRetentionWorkerStatus();
    assert.equal(workerStatus.active, true);

    // Team owner fetches summary
    const retRes = await request(app)
      .get('/api/v1/billing/retention')
      .set('Authorization', `Bearer ${teamOwnerToken}`);
    assert.equal(retRes.status, 200);
    assert.equal(retRes.body.data.retention.planTier, 'TEAM');
    assert.equal(retRes.body.data.retention.planMaxDays, 90);
    assert.equal(retRes.body.data.retention.totalExpiredIncidents, 1);
    assert.equal(retRes.body.data.worker.active, true);

    // Team owner triggers account purge -> purges teamProjectId ONLY, does NOT purge proProjectId
    const accountPurge = await request(app)
      .post('/api/v1/billing/retention/purge')
      .set('Authorization', `Bearer ${teamOwnerToken}`);
    assert.equal(accountPurge.status, 200);
    assert.equal(accountPurge.body.data.purge.incidentsPurged, 1);

    const proStillPresent = db
      .prepare("SELECT id FROM incidents WHERE project_id = ? AND error_message = 'Other user expired 40d'")
      .get(proProjectId);
    assert.ok(proStillPresent, "Another user's project must not be purged by teamOwner manual sweep");

    // Check Prometheus metrics & readiness endpoint
    const metricsRes = await request(app).get('/metrics');
    assert.equal(metricsRes.status, 200);
    assert.ok(metricsRes.text.includes('bugreplay_retention_sweeps_total'));
    assert.ok(metricsRes.text.includes('bugreplay_retention_incidents_purged_total'));

    const readyRes = await request(app).get('/health/ready');
    assert.equal(readyRes.status, 200);
    assert.ok(readyRes.body.retentionWorker);
    assert.equal(readyRes.body.retentionWorker.active, true);

    stopRetentionWorker();
    assert.equal(getRetentionWorkerStatus().active, false);
  });
});
