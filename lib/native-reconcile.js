// Pure reconciliation rules for a visible native DSH session that the user
// continued manually after Team Pulse marked the member ERROR. Inspecting is
// read-only (NativeDsh.inspectSession); these functions only translate the
// observation into role state, and never queue or steer a native prompt.

function reportStatus(text) {
  const found = [...String(text || '').matchAll(/TEAM_STATUS:\s*(DONE|WAITING|WORKING|BLOCKED)\b/gi)]
  const last = found.length ? found[found.length - 1][1].toUpperCase() : ''
  return last || 'DONE'
}

/**
 * Decide from one read-only native probe what Team Pulse may safely adopt.
 * `busy` means the user (or a previous turn) is still using the session:
 * Team Pulse only reflects activity, it never submits a second prompt.
 */
export function decideNativeReconciliation(role, inspection) {
  if (!role || !inspection) return { action: 'none', reason: 'no-inspection' }
  const baseline = Math.max(0, Number(role.nativeCursor) || 0)
  const maxSeq = Math.max(Number(inspection.maxSeq) || 0, Number(inspection.stateCursor) || 0)
  const report = String(inspection.report || '').trim()
  if (inspection.running === true || inspection.idle === false) {
    const advanced = maxSeq > baseline
    return {
      action: 'busy', baseline, maxSeq, advanced, report: advanced ? report : '',
      subagentRuns: Number(inspection.subagentRuns) || 0,
      subagentEvidence: String(inspection.subagentEvidence || ''),
    }
  }
  if (maxSeq <= baseline) return { action: 'none', reason: 'no-new-events', baseline, maxSeq }
  const end = inspection.endEvent && Number(inspection.endEvent.seq) > baseline ? inspection.endEvent : null
  if (!report) {
    // A completed manual turn with no assistant text is not a usable report;
    // keep the existing error and advance nothing.
    if (end) return { action: 'failed', baseline, maxSeq, reason: String(end.reason || 'completed-without-report'), error: String(inspection.error || '') }
    return { action: 'pending', baseline, maxSeq, reason: 'report-not-yet-visible' }
  }
  if (end && end.reason && !['completed', 'complete', 'success', 'succeeded'].includes(String(end.reason).toLowerCase())) {
    return { action: 'failed', baseline, maxSeq, reason: String(end.reason), error: String(inspection.error || '') }
  }
  return {
    action: 'adopt', baseline, maxSeq, report,
    endSeq: end ? Number(end.seq) : 0,
    status: reportStatus(report),
    subagentRuns: Number(inspection.subagentRuns) || 0,
    subagentEvidence: String(inspection.subagentEvidence || ''),
  }
}

/** Apply a decision to a role; returns true when user-visible state changed. */
export function applyNativeReconciliation(role, decision) {
  if (!role || !decision) return false
  if (decision.action === 'busy') {
    const changed = role.status !== 'running' || role.lastStatus === 'ERROR' || !!role.error
    const oldError = role.error || ''
    role.status = 'running'
    role.lastStatus = 'WORKING'
    role.retrying = false; role.nextRetryAt = 0; role.retryReason = ''; role.retryPhase = ''
    role.error = ''
    if (oldError) role.recoveredError = oldError
    if (Number(decision.subagentRuns) > 0) role.subagentEvidence = decision.subagentEvidence
    if (decision.advanced && decision.report) role.lastOutput = decision.report.slice(0, 5000)
    role.updatedAt = Date.now()
    return changed
  }
  if (decision.action === 'adopt') {
    const oldError = role.error || ''
    role.status = decision.status === 'DONE' ? 'done' : 'idle'
    role.lastStatus = decision.status
    role.lastOutput = decision.report.slice(0, 5000)
    role.error = ''
    role.originalError = ''
    role.retrying = false; role.retryAttempt = 0; role.attempt = 0; role.maxAttempts = 0
    role.nextRetryAt = 0; role.retryReason = ''; role.retryPhase = ''; role.retryExhausted = false
    role.nativeCursor = Math.max(Number(role.nativeCursor) || 0, Number(decision.maxSeq) || 0)
    if (decision.subagentRuns > 0) {
      role.subagentRuns = Math.max(Number(role.subagentRuns) || 0, decision.subagentRuns)
      role.subagentEvidence = decision.subagentEvidence || role.subagentEvidence
    }
    if (oldError) role.recoveredError = oldError
    role.recoveredAt = Date.now()
    role.updatedAt = Date.now()
    return true
  }
  return false
}
