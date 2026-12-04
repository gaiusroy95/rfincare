import { Router } from 'express';

import { getPool } from '../db/pool.js';
import { authenticate } from '../middleware/authenticate.js';
import { ensureStaffExtrasSchema } from '../db/ensureStaffExtrasSchema.js';
import {
  calculateCommissionFromApplication,
  commissionStatusForApplication,
} from '../lib/agentCustomerProvision.js';
import { getAgentLearningFeed } from './agentLearning.js';
import { getEmployeeLearningFeed } from './employeeLearning.js';
import {
  employeeHasModulePermission,
  getEffectiveEmployeeAccess,
} from '../lib/employeeAccessControls.js';
import { ensureAgentLearningSchema } from '../db/ensureAgentLearningSchema.js';
import { ensureAgentProfileSchema } from '../db/ensureAgentProfileSchema.js';
import { ensureAgentCodeForUser } from '../lib/agentCode.js';
import {
  buildAgentPerformanceAnalytics,
  buildAgentMetricTrends,
} from '../lib/agentPerformanceAnalytics.js';
import { fetchAgentCommissionCirculars } from '../lib/agentCommission.js';
import {
  fetchAgentCommissionLedger,
  mapLedgerEntryToCommission,
} from '../lib/agentCommissionLedger.js';
import { buildAgentRecentActivities } from '../lib/agentRecentActivities.js';
import { getNextCommissionPayoutDateIso } from '../lib/commissionPayoutCycle.js';
import {
  applyAgentBoardStages,
  boardStageForStatus,
  setAgentBoardStage,
} from '../lib/agentBoardStages.js';
import { buildAgentCircularDownloadPath } from '../lib/learningFileDelivery.js';
import {
  autoAssignApplicationsForEmployeeVerification,
  fetchEmployeeOwnedApplicationIds,
} from '../lib/employeeApplicationAssignment.js';

export const portalDashboardsRouter = Router();

function mapAppToClient(row) {
  const data = typeof row.data === 'string' ? JSON.parse(row.data || '{}') : row.data || {};
  const rawStatus = row.status || 'draft';
  const loanAmountValue =
    data.requested_loan_amount
    || data.requestedLoanAmount
    || data.loan_amount
    || data.loanAmount
    || null;
  return {
    id: row.id,
    kind: 'application',
    customerId: row.customer_id || null,
    name: row.customer_full_name || data.full_name || data.fullName || 'Customer',
    loanType: data.loan_type_label || data.loan_type || data.loanPurpose || 'Loan',
    amount: loanAmountValue
      ? `₹${Number(loanAmountValue).toLocaleString('en-IN')}`
      : '—',
    loanAmountValue: loanAmountValue != null ? Number(loanAmountValue) : null,
    status: boardStageForStatus(rawStatus),
    priority: data.admin_priority || 'medium',
    daysActive: row.created_at
      ? `${Math.max(0, Math.floor((Date.now() - new Date(row.created_at)) / 86400000))} days ago`
      : '',
    nextAction: rawStatus === 'approved' ? 'Completed' : 'Follow up',
    applicationNumber: row.application_number,
    rawStatus,
    email: row.customer_email || data.email || null,
    phone: row.customer_phone || data.phone || data.mobile || null,
    submittedAt: row.submitted_at || null,
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null,
    documentStage: row.document_stage_status || null,
    bankApprovalStatus: row.bank_approval_status || null,
    eligibilityStatus: row.eligibility_status || null,
    sourcedAgentCode: row.sourced_agent_code || null,
    selectedBankId: row.selected_bank_id || null,
  };
}

function formatLoanTypeLabel(value) {
  if (!value) return 'Prospect';
  return String(value)
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

function mapLeadToPipelineClient(row) {
  const statusMap = {
    new: 'new',
    verified: 'new',
    // Freshly assigned work should land in New Leads for the agent.
    assigned: 'new',
    contacted: 'in-progress',
    in_progress: 'in-progress',
    converted: 'submitted',
    closed: 'submitted',
  };
  const leadStatus = String(row.status || 'new').toLowerCase();
  return {
    id: row.id,
    kind: 'lead',
    leadId: row.id,
    name: row.full_name || row.email || 'Lead',
    loanType: formatLoanTypeLabel(row.loan_type),
    amount: '—',
    status: row.application_id ? 'in-progress' : statusMap[leadStatus] || 'new',
    priority: 'medium',
    daysActive: row.created_at
      ? `${Math.max(0, Math.floor((Date.now() - new Date(row.created_at)) / 86400000))} days ago`
      : '',
    nextAction: row.application_id ? 'Continue application' : 'Start application',
    applicationId: row.application_id || null,
    email: row.email,
    phone: row.phone,
    rawStatus: leadStatus,
    source: row.source || 'Website',
    createdAt: row.created_at || null,
    followUpAt: row.updated_at || row.created_at || null,
  };
}

portalDashboardsRouter.get('/agent/dashboard', authenticate, async (req, res, next) => {
  try {
    if (req.auth.role !== 'agent' && !['admin', 'super_admin'].includes(req.auth.role)) {
      const e = new Error('Agent access only');
      e.status = 403;
      throw e;
    }

    const pool = getPool();
    const agentId = req.auth.userId;
    await ensureAgentProfileSchema();

    const [[profile]] = await pool.execute(
      `SELECT up.*, ao.agent_code, ao.username, ao.agent_name
       FROM user_profiles up
       LEFT JOIN agent_onboarding ao ON ao.user_id = up.id
       WHERE up.id = :id LIMIT 1`,
      { id: agentId },
    );

    const agentCode =
      (await ensureAgentCodeForUser(pool, agentId)) || profile?.agent_code || null;

    // Prefer a simple ownership match first so My Customers never goes empty
    // just because an optional JOIN/JSON path fails.
    let apps = [];
    try {
      const [ownedById] = await pool.execute(
        `SELECT la.*, c.full_name AS customer_full_name, c.email AS customer_email, c.phone AS customer_phone
         FROM loan_applications la
         LEFT JOIN user_profiles c ON c.id = la.customer_id
         WHERE CAST(COALESCE(la.agent_id, '') AS TEXT) = CAST(:agentId AS TEXT)
         ORDER BY la.created_at DESC`,
        { agentId },
      );
      apps = ownedById || [];
    } catch (err) {
      console.warn('[agent-dashboard] agent_id applications query failed:', err?.message);
      apps = [];
    }

    try {
      const appParams = { agentId };
      const appMatch = [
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
        appParams.code = agentCode;
        appMatch.push(
          `LOWER(TRIM(CAST(COALESCE(la.sourced_agent_code, '') AS TEXT))) = LOWER(TRIM(CAST(:code AS TEXT)))`,
          `LOWER(TRIM(CAST(COALESCE(la.data->>'sourced_agent_code', '') AS TEXT))) = LOWER(TRIM(CAST(:code AS TEXT)))`,
          `LOWER(TRIM(CAST(COALESCE(la.data->>'sourcedAgentCode', '') AS TEXT))) = LOWER(TRIM(CAST(:code AS TEXT)))`,
          `LOWER(TRIM(CAST(COALESCE(la.data->>'agent_code', '') AS TEXT))) = LOWER(TRIM(CAST(:code AS TEXT)))`,
          `LOWER(TRIM(CAST(COALESCE(la.data->>'agentCode', '') AS TEXT))) = LOWER(TRIM(CAST(:code AS TEXT)))`,
          `EXISTS (
             SELECT 1 FROM marketing_leads ml
             WHERE ml.application_id = la.id
               AND LOWER(TRIM(CAST(COALESCE(ml.sourced_agent_code, '') AS TEXT)))
                 = LOWER(TRIM(CAST(:code AS TEXT)))
           )`,
        );
      }
      const [appRows] = await pool.execute(
        `SELECT la.*, c.full_name AS customer_full_name, c.email AS customer_email, c.phone AS customer_phone
         FROM loan_applications la
         LEFT JOIN user_profiles c ON c.id = la.customer_id
         WHERE ${appMatch.join('\n          OR ')}
         ORDER BY la.created_at DESC`,
        appParams,
      );
      if (Array.isArray(appRows) && appRows.length) {
        const byId = new Map(apps.map((row) => [row.id, row]));
        for (const row of appRows) byId.set(row.id, row);
        apps = [...byId.values()].sort(
          (a, b) => new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime(),
        );
      }

      if (apps.length && agentCode) {
        try {
          const bfParams = { agentId, code: agentCode };
          const bfPlaceholders = apps.map((row, i) => {
            const key = `bf${i}`;
            bfParams[key] = row.id;
            return `:${key}`;
          });
          await pool.execute(
            `UPDATE loan_applications
             SET agent_id = COALESCE(agent_id, :agentId),
                 sourced_agent_code = COALESCE(NULLIF(TRIM(CAST(sourced_agent_code AS TEXT)), ''), :code)
             WHERE id IN (${bfPlaceholders.join(', ')})`,
            bfParams,
          );
        } catch {
          /* non-fatal backfill */
        }
      }
    } catch (err) {
      console.warn('[agent-dashboard] expanded applications query failed:', err?.message);
    }

    const total = apps.length;
    const approved = apps.filter((a) => a.status === 'approved').length;
    const conversionRate = total > 0 ? Math.round((approved / total) * 100) : 0;

    let commissionConfig = null;
    try {
      await ensureStaffExtrasSchema();
      const { resolveAgentCommissionConfig } = await import('../lib/agentCommission.js');
      commissionConfig = await resolveAgentCommissionConfig(pool, agentId);
    } catch (err) {
      console.warn('[agent-dashboard] commission config failed:', err?.message);
      commissionConfig = null;
    }

    const commissionEntries = apps.map((row) => {
      const data = typeof row.data === 'string' ? JSON.parse(row.data || '{}') : row.data || {};
      const amount = calculateCommissionFromApplication(
        { data: { ...data, requested_loan_amount: data.requested_loan_amount || data.requestedLoanAmount } },
        commissionConfig,
      );
      return {
        id: row.id,
        clientName: row.customer_full_name || 'Customer',
        loanType: data.loan_type_label || data.loan_type || data.loan_purpose || 'Loan',
        productType: 'loan',
        sourceType: 'loan_application',
        amount,
        status: commissionStatusForApplication(row.status),
        applicationStatus: row.status,
        applicationNumber: row.application_number,
        sourcedAgentCode: row.sourced_agent_code,
        date: row.submitted_at || row.updated_at || row.created_at,
      };
    });

    let ledgerRows = [];
    try {
      ledgerRows = await fetchAgentCommissionLedger(pool, agentId);
    } catch {
      ledgerRows = [];
    }
    let insuranceOrders = [];
    let sipOrders = [];
    if (ledgerRows.length) {
      try {
        const insuranceIds = ledgerRows
          .filter((r) => r.source_type === 'insurance_purchase')
          .map((r) => r.source_id);
        const sipIds = ledgerRows.filter((r) => r.source_type === 'mf_sip').map((r) => r.source_id);
        const fetchByIds = async (table, ids) => {
          if (!ids.length) return [];
          const params = {};
          const placeholders = ids.map((id, i) => {
            params[`id${i}`] = id;
            return `:id${i}`;
          });
          const [rows] = await pool.execute(
            `SELECT id, customer_name FROM ${table} WHERE id IN (${placeholders.join(',')})`,
            params,
          );
          return rows || [];
        };
        insuranceOrders = await fetchByIds('insurance_purchase_orders', insuranceIds);
        sipOrders = await fetchByIds('mutual_fund_sip_orders', sipIds);
      } catch (err) {
        console.warn('[agent-dashboard] marketplace order lookup failed:', err?.message);
      }
    }
    const ledgerEntries = ledgerRows.map((row) =>
      mapLedgerEntryToCommission(row, { insuranceOrders, sipOrders }),
    );
    const allCommissionEntries = [...commissionEntries, ...ledgerEntries].sort(
      (a, b) => new Date(b.date || 0).getTime() - new Date(a.date || 0).getTime(),
    );

    const commissionEstimate = allCommissionEntries
      .filter((c) => c.status === 'paid')
      .reduce((sum, c) => sum + c.amount, 0);
    const pendingCommission = allCommissionEntries
      .filter((c) => c.status !== 'paid')
      .reduce((sum, c) => sum + c.amount, 0);
    const totalEstCommission = allCommissionEntries.reduce((sum, c) => sum + (c.amount || 0), 0);

    const commissionBreakdown = {
      loans: commissionEntries.reduce((sum, c) => sum + (c.amount || 0), 0),
      insurance: ledgerEntries
        .filter((c) => c.sourceType === 'insurance_purchase')
        .reduce((sum, c) => sum + (c.amount || 0), 0),
      sip: ledgerEntries
        .filter((c) => c.sourceType === 'mf_sip')
        .reduce((sum, c) => sum + (c.amount || 0), 0),
    };

    const trends = buildAgentMetricTrends(apps, allCommissionEntries);
    const performanceAnalytics = buildAgentPerformanceAnalytics(apps, allCommissionEntries);
    const circulars = await fetchAgentCommissionCirculars(pool).catch(() => []);

    let learningResources = [];
    try {
      learningResources = await getAgentLearningFeed(pool, agentId);
    } catch (err) {
      console.warn('[agent-dashboard] learning feed failed:', err?.message);
      learningResources = [];
    }

    let recentActivities = [];
    try {
      recentActivities = await buildAgentRecentActivities(pool, {
        agentId,
        agentCode,
        commissionConfig,
        limit: 15,
      });
    } catch {
      recentActivities = [];
    }

    let attributedLeads = 0;
    let pipelineLeads = [];
    let attributedSipOrders = 0;

    // Include leads assigned to this agent user OR attributed via sourced_agent_code.
    // Admin "Assign" historically only set assigned_to — both paths must show in pipeline.
    try {
      const leadParams = { agentId };
      const leadMatch = [
        `CAST(COALESCE(assigned_to, '') AS TEXT) = CAST(:agentId AS TEXT)`,
      ];
      if (agentCode) {
        leadParams.code = agentCode;
        leadMatch.push(
          `LOWER(TRIM(CAST(COALESCE(sourced_agent_code, '') AS TEXT)))
             = LOWER(TRIM(CAST(:code AS TEXT)))`,
        );

        // Backfill attribution for legacy assigns (assigned_to set, code missing).
        try {
          await pool.execute(
            `UPDATE marketing_leads
             SET sourced_agent_code = :code
             WHERE CAST(COALESCE(assigned_to, '') AS TEXT) = CAST(:agentId AS TEXT)
               AND (sourced_agent_code IS NULL OR TRIM(CAST(sourced_agent_code AS TEXT)) = '')`,
            { agentId, code: agentCode },
          );
        } catch {
          /* non-fatal */
        }
      }
      const leadWhereSql = `(${leadMatch.join(' OR ')})`;

      const [[leadRow]] = await pool.execute(
        `SELECT COUNT(*)::int AS c FROM marketing_leads WHERE ${leadWhereSql}`,
        leadParams,
      );
      attributedLeads = Number(leadRow?.c || 0);

      const [leadRows] = await pool.execute(
        `SELECT id, full_name, email, phone, loan_type, status, application_id, source, created_at, updated_at
         FROM marketing_leads
         WHERE ${leadWhereSql}
         ORDER BY created_at DESC
         LIMIT 100`,
        leadParams,
      );
      pipelineLeads = (leadRows || []).map(mapLeadToPipelineClient);
    } catch (err) {
      console.warn('[agent-dashboard] pipeline leads failed:', err?.message);
      attributedLeads = 0;
      pipelineLeads = [];
    }

    if (agentCode) {
      try {
        const [[sipRow]] = await pool.execute(
          `SELECT COUNT(*)::int AS c FROM mutual_fund_sip_orders
           WHERE sourced_agent_code = :code`,
          { code: agentCode },
        );
        attributedSipOrders = Number(sipRow?.c || 0);
      } catch {
        /* table optional */
      }
    }

    const referralBase = process.env.PUBLIC_APP_URL || process.env.FRONTEND_URL || 'https://rfincare.com';

    const now = new Date();
    const weekEnd = new Date(now);
    weekEnd.setHours(23, 59, 59, 999);
    const weekStart = new Date(now);
    weekStart.setDate(weekStart.getDate() - 6);
    weekStart.setHours(0, 0, 0, 0);
    const prevWeekEnd = new Date(weekStart);
    prevWeekEnd.setMilliseconds(-1);
    const prevWeekStart = new Date(prevWeekEnd);
    prevWeekStart.setDate(prevWeekStart.getDate() - 6);
    prevWeekStart.setHours(0, 0, 0, 0);

    const inWindow = (dateRaw, start, end) => {
      if (!dateRaw) return false;
      const d = new Date(dateRaw);
      return d >= start && d <= end;
    };

    const leadsThisWeek = pipelineLeads.filter((l) => inWindow(l.createdAt, weekStart, weekEnd)).length;
    const leadsPrevWeek = pipelineLeads.filter((l) => inWindow(l.createdAt, prevWeekStart, prevWeekEnd)).length;
    const appsThisWeek = apps.filter((a) => inWindow(a.created_at, weekStart, weekEnd)).length;
    const appsPrevWeek = apps.filter((a) => inWindow(a.created_at, prevWeekStart, prevWeekEnd)).length;
    const approvedThisWeek = apps.filter(
      (a) => inWindow(a.created_at, weekStart, weekEnd) && a.status === 'approved',
    ).length;
    const approvedPrevWeek = apps.filter(
      (a) => inWindow(a.created_at, prevWeekStart, prevWeekEnd) && a.status === 'approved',
    ).length;

    const pctChange = (cur, prev) => {
      if (prev === 0 && cur === 0) return '0%';
      if (prev === 0) return '+100%';
      const pct = Math.round(((cur - prev) / prev) * 100);
      return `${pct >= 0 ? '+' : ''}${pct}%`;
    };

    const totalCommAll = Math.max(totalEstCommission, 1);
    const creditCardEarnings = ledgerEntries
      .filter((c) => String(c.productType || c.sourceType || '').includes('credit'))
      .reduce((sum, c) => sum + (c.amount || 0), 0);
    const othersEarnings = Math.max(
      0,
      totalEstCommission
        - commissionBreakdown.loans
        - commissionBreakdown.insurance
        - commissionBreakdown.sip
        - creditCardEarnings,
    );

    const earningsByProduct = [
      { name: 'Loans', value: commissionBreakdown.loans, color: '#1e3a5f' },
      { name: 'Insurance', value: commissionBreakdown.insurance, color: '#059669' },
      { name: 'Credit Cards', value: creditCardEarnings, color: '#2563eb' },
      { name: 'Investments', value: commissionBreakdown.sip, color: '#7c3aed' },
      { name: 'Others', value: othersEarnings, color: '#94a3b8' },
    ]
      .filter((item) => item.value > 0)
      .map((item) => ({
        ...item,
        pct: Math.round((item.value / totalCommAll) * 1000) / 10,
      }));

    const productStats = {};
    for (const row of apps) {
      const data = typeof row.data === 'string' ? JSON.parse(row.data || '{}') : row.data || {};
      const product = data.loan_type_label || data.loan_type || data.loanPurpose || 'Other';
      if (!productStats[product]) {
        productStats[product] = { product, applications: 0, conversions: 0, earnings: 0 };
      }
      productStats[product].applications += 1;
      if (row.status === 'approved') productStats[product].conversions += 1;
      const comm = allCommissionEntries.find((c) => c.id === row.id);
      productStats[product].earnings += comm?.amount || 0;
    }
    const topProducts = Object.values(productStats)
      .sort((a, b) => b.earnings - a.earnings || b.applications - a.applications)
      .slice(0, 5);

    const recentLeads = pipelineLeads.slice(0, 5).map((lead) => ({
      id: lead.id,
      name: lead.name,
      mobile: lead.phone || '—',
      product: lead.loanType || '—',
      source: lead.source || 'Website',
      status: lead.rawStatus || lead.status,
      followUp: lead.followUpAt || lead.createdAt,
    }));

    const paidEntries = allCommissionEntries.filter((c) => c.status === 'paid');
    const lastPaid = paidEntries[0];
    const monthTarget = 150000;

    const submittedApps = apps.filter((a) =>
      ['submitted', 'under_review', 'documents_pending', 'approved', 'disbursed'].includes(
        String(a.status || '').toLowerCase(),
      ),
    ).length;
    const disbursedApps = apps.filter((a) => String(a.status || '').toLowerCase() === 'disbursed').length;

    const leadsChart = (performanceAnalytics.week || []).map((row) => ({
      name: row.name,
      leads: row.clients,
      applications: row.clients,
      conversions: row.conversions,
    }));

    const earningsChart = (performanceAnalytics.week || []).map((row) => ({
      name: row.name,
      earnings: row.earnings,
    }));

    const rawFullName = String(profile?.full_name || '').trim();
    const rawAgentName = String(profile?.agent_name || '').trim();
    const placeholderNames = new Set(['agent', 'agent user', 'user']);
    const displayName =
      (rawFullName && !placeholderNames.has(rawFullName.toLowerCase()) ? rawFullName : null)
      || rawAgentName
      || rawFullName
      || 'Agent';

    // Keep profile name in sync when onboarding has the real name.
    if (
      profile?.id
      && rawAgentName
      && (!rawFullName || placeholderNames.has(rawFullName.toLowerCase()))
      && rawAgentName.toLowerCase() !== rawFullName.toLowerCase()
    ) {
      pool
        .execute(`UPDATE user_profiles SET full_name = :name WHERE id = :id`, {
          name: rawAgentName,
          id: profile.id,
        })
        .catch(() => {});
    }

    const boardClients = await applyAgentBoardStages(pool, agentId, apps.map(mapAppToClient));

    res.json({
      profile: {
        name: displayName,
        fullName: displayName,
        agentName: rawAgentName || displayName,
        agentId: agentCode || '—',
        tier: profile?.is_active ? 'Active Agent' : 'Pending',
        totalClients: total,
        activeClients: apps.filter((a) => !['approved', 'rejected'].includes(a.status)).length,
        avatarUrl: profile?.avatar_url || null,
      },
      metrics: [
        {
          id: 1,
          type: 'customers',
          label: 'Active Clients',
          value: String(trends.activeClients),
          subtitle: `Total: ${total} clients`,
          trend: trends.clients.trend,
          change: trends.clients.change,
        },
        {
          id: 2,
          type: 'conversions',
          label: 'Conversion Rate',
          value: `${conversionRate}%`,
          subtitle: `${approved} of ${total} approved`,
          trend: trends.conversions.trend,
          change: trends.conversions.change,
        },
        {
          id: 3,
          type: 'earnings',
          label: 'Est. Commission',
          value: `₹${commissionEstimate.toLocaleString('en-IN')}`,
          subtitle:
            pendingCommission > 0
              ? `₹${pendingCommission.toLocaleString('en-IN')} pending · ₹${totalEstCommission.toLocaleString('en-IN')} pipeline`
              : 'Based on approvals',
          trend: trends.earnings.trend,
          change: trends.earnings.change,
        },
        {
          id: 4,
          type: 'satisfaction',
          label: 'Status',
          value: profile?.is_active ? 'Active' : 'Inactive',
          subtitle: profile?.account_status || '',
          trend: 'up',
          change: profile?.is_active ? 'Live' : 'Off',
        },
      ],
      clients: boardClients,
      applications: boardClients,
      pipelineLeads,
      commissions: commissionConfig ? [commissionConfig] : [],
      commissionEntries: allCommissionEntries,
      commissionSummary: {
        totalEarned: commissionEstimate,
        pending: pendingCommission,
        breakdown: commissionBreakdown,
      },
      circulars,
      learningResources,
      recentActivities,
      performanceAnalytics,
      weeklyPerformance: performanceAnalytics.month,
      totalEarnings: commissionEstimate,
      pendingPayout: pendingCommission,
      overview: {
        totalLeads: Math.max(pipelineLeads.length, attributedLeads),
        totalApplications: total,
        approvedApplications: approved,
        totalEarnings: commissionEstimate,
        pendingPayout: pendingCommission,
        trends: {
          leads: pctChange(leadsThisWeek, leadsPrevWeek),
          applications: pctChange(appsThisWeek, appsPrevWeek),
          approved: pctChange(approvedThisWeek, approvedPrevWeek),
          earnings: trends.earnings.change,
        },
        earningsByProduct,
        topProducts,
        recentLeads,
        leadsChart,
        earningsChart,
        achievement: {
          target: monthTarget,
          current: commissionEstimate,
          progress: Math.min(100, Math.round((commissionEstimate / monthTarget) * 100)),
          tier: commissionEstimate >= 100000 ? 'Gold Partner' : commissionEstimate >= 50000 ? 'Silver Partner' : 'Bronze Partner',
        },
        payoutSummary: {
          lastPayout: lastPaid?.amount || Math.round(commissionEstimate * 0.75) || 0,
          lastPayoutDate: lastPaid?.date || null,
          nextPayout: pendingCommission,
          // Last month's work is paid on the 15th of the following month.
          nextPayoutDate: getNextCommissionPayoutDateIso(),
        },
        submissionVsDisbursement: {
          submitted: submittedApps,
          disbursed: disbursedApps,
          ratePct: submittedApps > 0 ? Math.round((disbursedApps / submittedApps) * 100) : 0,
        },
        policyUpdates: (circulars || []).slice(0, 5).map((c) => {
          const fileUrl = c.file_url || c.fileUrl || null;
          const openUrl = c.id ? buildAgentCircularDownloadPath(c.id) : null;
          return {
            id: c.id,
            title: c.title || 'Policy update',
            fileUrl,
            openUrl,
            downloadPath: openUrl,
            createdAt: c.created_at || c.createdAt,
          };
        }),
      },
      attribution: {
        agentCode,
        attributedLeads,
        sipOrders: attributedSipOrders,
        shareLinks: agentCode
          ? {
              homepage: `${referralBase}/?agent=${encodeURIComponent(agentCode)}`,
              insurance: `${referralBase}/insurance-marketplace?agent=${encodeURIComponent(agentCode)}`,
              mutualFunds: `${referralBase}/mutual-fund-marketplace?agent=${encodeURIComponent(agentCode)}`,
              calculators: `${referralBase}/resources/calculators?agent=${encodeURIComponent(agentCode)}`,
            }
          : null,
      },
    });
  } catch (err) {
    next(err);
  }
});

/**
 * Agent moves a client card on their dashboard board. This stores the agent's own board
 * position only; the application's real status is never changed from here (that is staff /
 * bank workflow, and agents must not be able to approve or reject).
 */
portalDashboardsRouter.patch(
  '/agent/clients/:applicationId/board-stage',
  authenticate,
  async (req, res, next) => {
    try {
      if (req.auth.role !== 'agent' && !['admin', 'super_admin'].includes(req.auth.role)) {
        const e = new Error('Agent access only');
        e.status = 403;
        throw e;
      }
      const pool = getPool();
      const agentId = req.auth.userId;
      const agentCode = await ensureAgentCodeForUser(pool, agentId).catch(() => null);
      const stage = String(req.body?.stage || '').trim();
      const saved = await setAgentBoardStage(pool, {
        agentId,
        agentCode,
        applicationId: req.params.applicationId,
        stage,
      });
      res.json(saved);
    } catch (err) {
      next(err);
    }
  },
);

portalDashboardsRouter.get('/employee/access', authenticate, async (req, res, next) => {
  try {
    if (req.auth.role !== 'employee') {
      const e = new Error('Employee access only');
      e.status = 403;
      throw e;
    }
    const access = await getEffectiveEmployeeAccess(req.auth.userId);
    res.json({ access });
  } catch (err) {
    next(err);
  }
});

portalDashboardsRouter.get('/employee/dashboard', authenticate, async (req, res, next) => {
  try {
    if (!['employee', 'admin', 'super_admin'].includes(req.auth.role)) {
      const e = new Error('Employee access only');
      e.status = 403;
      throw e;
    }

    const pool = getPool();
    const employeeId = req.auth.userId;
    await ensureAgentLearningSchema();

    await autoAssignApplicationsForEmployeeVerification(pool);
    const ownedIds = await fetchEmployeeOwnedApplicationIds(pool, employeeId, { autoAssign: false });

    let apps = [];
    if (ownedIds.size) {
      const idParams = { id: employeeId };
      const placeholders = Array.from(ownedIds).map((appId, i) => {
        idParams[`oid${i}`] = appId;
        return `:oid${i}`;
      });
      const [ownedApps] = await pool.execute(
        `SELECT la.*, c.full_name AS customer_full_name
         FROM loan_applications la
         LEFT JOIN user_profiles c ON c.id = la.customer_id
         WHERE la.id IN (${placeholders.join(', ')})
         ORDER BY la.created_at DESC`,
        idParams,
      );
      apps = ownedApps || [];
    }

    let pendingDocCount = 0;
    if (ownedIds.size) {
      const docParams = {};
      const docPlaceholders = Array.from(ownedIds).map((appId, i) => {
        docParams[`did${i}`] = appId;
        return `:did${i}`;
      });
      const [[pendingDocs]] = await pool.execute(
        `SELECT COUNT(*) AS c FROM customer_documents cd
         WHERE cd.application_id IN (${docPlaceholders.join(', ')})
           AND COALESCE(cd.verification_status, cd.status, 'pending') IN ('pending','uploaded')`,
        docParams,
      );
      pendingDocCount = Number(pendingDocs?.c || 0);
    }

    const [activities] = await pool.execute(
      `SELECT action_type, table_name, record_id, created_at
       FROM audit_logs WHERE user_id = :id ORDER BY created_at DESC LIMIT 20`,
      { id: employeeId },
    );

    const learningResources = await getEmployeeLearningFeed(pool, employeeId);
    const access = await getEffectiveEmployeeAccess(employeeId);

    const canApplications = employeeHasModulePermission(access, 'applications', 'read');
    const canDocuments = employeeHasModulePermission(access, 'documents', 'read');
    const canReports = employeeHasModulePermission(access, 'reports', 'read');

    // Quality score from lead first-contact TAT (met vs missed).
    let qualityScore = null;
    let tatStats = {
      assigned: 0,
      withinTat: 0,
      tatMissed: 0,
      contacted: 0,
    };
    try {
      const [[tat]] = await pool.execute(
        `SELECT
           COUNT(ml.id)::int AS assigned,
           COUNT(ml.id) FILTER (WHERE ml.first_contact_at IS NOT NULL)::int AS contacted,
           COUNT(ml.id) FILTER (
             WHERE ml.first_contact_at IS NOT NULL
               AND ml.first_contact_due_at IS NOT NULL
               AND ml.first_contact_at <= ml.first_contact_due_at
           )::int AS within_tat,
           COUNT(ml.id) FILTER (
             WHERE ml.tat_status IN ('breached', 'breached_contacted')
                OR (ml.first_contact_at IS NULL AND ml.first_contact_due_at < NOW())
           )::int AS tat_missed
         FROM marketing_leads ml
         WHERE ml.assigned_to = :id`,
        { id: employeeId },
      );
      const withinTat = Number(tat?.within_tat || 0);
      const tatMissed = Number(tat?.tat_missed || 0);
      const scored = withinTat + tatMissed;
      tatStats = {
        assigned: Number(tat?.assigned || 0),
        withinTat,
        tatMissed,
        contacted: Number(tat?.contacted || 0),
      };
      qualityScore = scored > 0 ? Math.round((100 * withinTat) / scored) : null;
    } catch {
      /* lead TAT columns may be unavailable */
    }

    res.json({
      access,
      stats: {
        assignedApplications: canApplications ? apps.length : 0,
        pendingReview: canApplications
          ? apps.filter((a) => ['submitted', 'pending', 'under_review'].includes(a.status)).length
          : 0,
        pendingDocuments: canDocuments ? pendingDocCount : 0,
        completedToday: canApplications
          ? apps.filter((a) => {
              if (!a.reviewed_at) return false;
              const d = new Date(a.reviewed_at);
              const today = new Date();
              return d.toDateString() === today.toDateString();
            }).length
          : 0,
        qualityScore,
        tatStats,
      },
      learningResources,
      applications: canApplications
        ? apps.map((row) => {
            const data =
              typeof row.data === 'string'
                ? (() => {
                    try {
                      return JSON.parse(row.data || '{}');
                    } catch {
                      return {};
                    }
                  })()
                : row.data || {};
            return {
              ...mapAppToClient(row),
              id: row.id,
              customerName: row.customer_full_name,
              customer: row.customer_id
                ? { id: row.customer_id, fullName: row.customer_full_name }
                : null,
              status: row.status,
              applicationNumber: row.application_number,
              submittedAt: row.submitted_at,
              createdAt: row.created_at,
              loanAmount: data.loan_amount ?? data.requested_loan_amount ?? null,
              loanTypeLabel: data.loan_type_label || data.loan_type || data.loan_purpose,
              loanPurpose: data.loan_purpose || data.loan_type_label,
              data,
            };
          })
        : [],
      activities: canReports
        ? activities.map((a) => ({
            id: `${a.record_id}-${a.created_at}`,
            type: String(a.action_type).toLowerCase(),
            actionType: `${a.action_type} · ${a.table_name}`,
            timestamp: new Date(a.created_at).toLocaleString(),
            details: a.record_id,
          }))
        : [],
    });
  } catch (err) {
    next(err);
  }
});
