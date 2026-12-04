import { getPool } from '../db/pool.js';
import { isIgnorableEnsureError } from '../db/schemaErrors.js';

/** Columns of the agent dashboard client board (web + mobile). */
export const AGENT_BOARD_STAGES = ['new', 'in-progress', 'documents', 'submitted'];

/** Where an application sits on the board from its real (bank workflow) status. */
const STATUS_TO_STAGE = {
  draft: 'new',
  submitted: 'in-progress',
  pending: 'in-progress',
  under_review: 'in-progress',
  approved: 'submitted',
  rejected: 'submitted',
};

export function boardStageForStatus(rawStatus) {
  return STATUS_TO_STAGE[String(rawStatus || 'draft')] || 'in-progress';
}

let ensured = false;

/**
 * Agent-private board positions. Moving a card NEVER changes the application's real status
 * (that belongs to staff / the bank); it only records where this agent keeps the card.
 */
export async function ensureAgentBoardStageSchema(db = getPool()) {
  if (ensured) return;
  try {
    await db.execute(`
      CREATE TABLE IF NOT EXISTS agent_board_stages (
        agent_user_id TEXT NOT NULL,
        application_id TEXT NOT NULL,
        stage VARCHAR(32) NOT NULL,
        base_status VARCHAR(64) NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (agent_user_id, application_id)
      )
    `);
  } catch (err) {
    if (!isIgnorableEnsureError(err)) throw err;
  }
  ensured = true;
}

/**
 * Apply the agent's own board positions. A saved position only holds while the application's
 * real status is unchanged since it was saved; once staff/bank move it on, the card follows
 * the real status again.
 */
export async function applyAgentBoardStages(pool, agentId, clients) {
  if (!agentId || !Array.isArray(clients) || !clients.length) return clients;
  try {
    await ensureAgentBoardStageSchema(pool);
    const [rows] = await pool.execute(
      `SELECT application_id, stage, base_status FROM agent_board_stages WHERE agent_user_id = :agentId`,
      { agentId: String(agentId) },
    );
    if (!rows?.length) return clients;
    const byApp = new Map(rows.map((r) => [String(r.application_id), r]));
    return clients.map((client) => {
      const saved = byApp.get(String(client.id));
      if (!saved || !AGENT_BOARD_STAGES.includes(saved.stage)) return client;
      if (String(saved.base_status || '') !== String(client.rawStatus || '')) return client;
      // Separate field: `status` stays the real-status column for every other consumer.
      return { ...client, boardStatus: saved.stage };
    });
  } catch (err) {
    console.warn('[agent-board-stages] apply failed:', err?.message || err);
    return clients;
  }
}

/** Load an application only if it belongs to this agent (same rules as the agent dashboard). */
async function findOwnedApplication(pool, { agentId, agentCode, applicationId }) {
  const params = { id: String(applicationId), agentId: String(agentId) };
  const match = [
    `CAST(COALESCE(la.agent_id, '') AS TEXT) = CAST(:agentId AS TEXT)`,
    `CAST(COALESCE(la.data->>'agent_id', '') AS TEXT) = CAST(:agentId AS TEXT)`,
    `CAST(COALESCE(la.data->>'agentId', '') AS TEXT) = CAST(:agentId AS TEXT)`,
    `EXISTS (
       SELECT 1 FROM marketing_leads ml
       WHERE ml.application_id = la.id
         AND CAST(COALESCE(ml.assigned_to, '') AS TEXT) = CAST(:agentId AS TEXT)
     )`,
  ];
  if (agentCode) {
    params.code = String(agentCode);
    match.push(
      `LOWER(TRIM(CAST(COALESCE(la.sourced_agent_code, '') AS TEXT))) = LOWER(TRIM(CAST(:code AS TEXT)))`,
      `LOWER(TRIM(CAST(COALESCE(la.data->>'sourced_agent_code', '') AS TEXT))) = LOWER(TRIM(CAST(:code AS TEXT)))`,
    );
  }
  const [[row]] = await pool.execute(
    `SELECT la.id, la.status FROM loan_applications la
     WHERE CAST(la.id AS TEXT) = CAST(:id AS TEXT) AND (${match.join(' OR ')})
     LIMIT 1`,
    params,
  );
  return row || null;
}

export async function setAgentBoardStage(pool, { agentId, agentCode, applicationId, stage }) {
  if (!AGENT_BOARD_STAGES.includes(stage)) {
    const e = new Error(`stage must be one of: ${AGENT_BOARD_STAGES.join(', ')}`);
    e.status = 400;
    throw e;
  }
  await ensureAgentBoardStageSchema(pool);
  const app = await findOwnedApplication(pool, { agentId, agentCode, applicationId });
  if (!app) {
    const e = new Error('Application not found in your clients');
    e.status = 404;
    throw e;
  }
  const baseStatus = String(app.status || 'draft');
  if (stage === boardStageForStatus(baseStatus)) {
    // Back on its natural column: drop the override so the real status drives it again.
    await pool.execute(
      `DELETE FROM agent_board_stages WHERE agent_user_id = :agentId AND application_id = :appId`,
      { agentId: String(agentId), appId: String(app.id) },
    );
  } else {
    await pool.execute(
      `INSERT INTO agent_board_stages (agent_user_id, application_id, stage, base_status, updated_at)
       VALUES (:agentId, :appId, :stage, :baseStatus, NOW())
       ON CONFLICT (agent_user_id, application_id)
       DO UPDATE SET stage = EXCLUDED.stage, base_status = EXCLUDED.base_status, updated_at = NOW()`,
      { agentId: String(agentId), appId: String(app.id), stage, baseStatus },
    );
  }
  return { applicationId: app.id, stage, applicationStatus: baseStatus };
}
