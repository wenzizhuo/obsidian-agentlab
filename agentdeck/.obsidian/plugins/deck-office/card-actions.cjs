'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const statusContract = require('../../../.agentdeck/status-contract.json');
const i18n = require('../../../.agentdeck/core/src/core/i18n.json');

const TASK_STATUSES = Array.isArray(statusContract?.card?.statuses)
  ? [...statusContract.card.statuses]
  : ['open', 'in_progress', 'async', 'deferred', 'blocked', 'completed', 'closed', 'cancelled'];

const SUB_HUB_STATUSES = Array.isArray(statusContract?.cardKinds?.subHubStatuses)
  ? [...statusContract.cardKinds.subHubStatuses]
  : ['active', 'archived'];

const CARD_ALIASES = statusContract?.card?.aliases || {};

function normalizeLang(lang) {
  return String(lang || '').trim().toLowerCase() === 'en' ? 'en' : 'zh';
}

function stripLeadingSymbol(label) {
  return String(label || '').replace(/^[^\p{L}\p{N}]+\s*/u, '').trim() || String(label || '').trim();
}

function statusOptionsForCard(adType = 'task', lang = 'zh') {
  const effectiveLang = normalizeLang(lang);
  const kind = String(adType || 'task').trim().toLowerCase() || 'task';
  if (kind === 'project_hub') return [];
  if (kind === 'sub_hub') {
    const activeLabel = effectiveLang === 'en' ? 'Active' : '活跃';
    const archivedLabel = effectiveLang === 'en' ? 'Archived' : '已归档';
    return [
      { value: 'active', label: activeLabel, shortLabel: activeLabel },
      { value: 'archived', label: archivedLabel, shortLabel: archivedLabel },
    ];
  }
  const labels = i18n[effectiveLang]?.statusLabels || i18n.zh.statusLabels || {};
  const fallbackLabels = statusContract?.card?.labels || {};
  return TASK_STATUSES.map((value) => {
    const rawLabel = labels[value] || fallbackLabels[value] || value;
    return {
      value,
      label: rawLabel,
      shortLabel: stripLeadingSymbol(rawLabel),
    };
  });
}

function statusLabelFor(adType, status, lang = 'zh') {
  const opt = statusOptionsForCard(adType, lang).find((item) => item.value === status);
  if (opt) return opt;
  return { value: status, label: status, shortLabel: status };
}

function normalizeStatus(raw, adType) {
  const clean = String(raw || '').trim().toLowerCase();
  if (adType === 'sub_hub') {
    return SUB_HUB_STATUSES.includes(clean) ? clean : (clean || 'active');
  }
  if (!clean) return 'open';
  return String(CARD_ALIASES[clean] || clean).toLowerCase();
}

function formatLocalTimestamp(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function formatMetaStamp(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function unquoteYamlScalar(raw) {
  const trimmed = String(raw || '').trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

function parseFrontmatter(normalized) {
  const match = /^(\uFEFF?)---\n([\s\S]*?)\n---(?:\n|$)/.exec(normalized);
  if (!match) return null;
  const bom = match[1] || '';
  const fmText = match[2];
  const lines = fmText.split('\n');
  const fields = Object.create(null);
  for (const line of lines) {
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;
    fields[kv[1]] = unquoteYamlScalar(kv[2]);
  }
  const fullHeaderLen = match[0].length;
  const hasTrailingNewline = match[0].endsWith('\n');
  const separatorAfter = hasTrailingNewline ? '\n' : '';
  return {
    bom,
    lines,
    fields,
    body: normalized.slice(fullHeaderLen),
    separatorAfter,
  };
}

function upsertFrontmatterField(lines, key, formattedValue) {
  const prefix = new RegExp(`^${key}\\s*:`);
  const idx = lines.findIndex((line) => prefix.test(line));
  const nextLine = `${key}: ${formattedValue}`;
  if (idx >= 0) {
    lines[idx] = nextLine;
  } else {
    lines.push(nextLine);
  }
}

function removeFrontmatterField(lines, key) {
  const prefix = new RegExp(`^${key}\\s*:`);
  return lines.filter((line) => !prefix.test(line));
}

function escapeHtml(text) {
  return String(text || '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function updateMetaBlock(body, targetStatus, shortLabel, metaStamp, lang) {
  const statusKey = lang === 'en' ? 'Status' : '状态';
  const updatedKey = lang === 'en' ? 'Updated' : '更新';

  const patchDiv = (divHtml) => {
    let next = divHtml;
    if (/\sdata-status="[^"]*"/.test(next)) {
      next = next.replace(/\sdata-status="[^"]*"/, ` data-status="${escapeHtml(targetStatus)}"`);
    } else {
      next = next.replace(/<div\s+class="ad-meta"/, `<div class="ad-meta" data-status="${escapeHtml(targetStatus)}"`);
    }

    const statusSpanRe = /<span([^>]*)><b>(?:状态|Status)<\/b>[\s\S]*?<\/span>/;
    const newStatusSpan = `<span$1><b>${statusKey}</b> ${escapeHtml(shortLabel)}</span>`;
    if (statusSpanRe.test(next)) {
      next = next.replace(statusSpanRe, newStatusSpan);
    } else {
      next = next.replace(/<\/div>$/, `<span title=""><b>${statusKey}</b> ${escapeHtml(shortLabel)}</span></div>`);
    }

    const updatedSpanRe = /<span([^>]*)><b>(?:更新|Updated)<\/b>[\s\S]*?<\/span>/;
    const newUpdatedSpan = `<span$1><b>${updatedKey}</b> ${escapeHtml(metaStamp)}</span>`;
    if (updatedSpanRe.test(next)) {
      next = next.replace(updatedSpanRe, newUpdatedSpan);
    } else {
      next = next.replace(/<\/div>$/, `<span title=""><b>${updatedKey}</b> ${escapeHtml(metaStamp)}</span></div>`);
    }
    return next;
  };

  const markerRe = /(<!-- ad:meta -->\n)([\s\S]*?)(\n<!-- \/ad:meta -->)/;
  if (markerRe.test(body)) {
    return body.replace(markerRe, (_, start, inner, end) => `${start}${patchDiv(inner)}${end}`);
  }
  const bareDivRe = /<div\b[^>]*class="[^"]*\bad-meta\b[^"]*"[^>]*>[\s\S]*?<\/div>/;
  if (bareDivRe.test(body)) {
    return body.replace(bareDivRe, (matched) => patchDiv(matched));
  }
  return body;
}

function updateContextBlock(body, { targetStatus, agent, workspace } = {}) {
  const re = /(<!-- ad:context -->\n)([\s\S]*?)(\n<!-- \/ad:context -->)/;
  if (!re.test(body)) return body;
  return body.replace(re, (_, start, inner, end) => {
    let next = inner;
    if (targetStatus) {
      next = next.replace(/((?:状态|Status)\s*`)[^`]*(`)/g, (_m, p1, p2) => `${p1}${targetStatus}${p2}`);
    }
    const cleanAgent = String(agent || '').trim();
    if (cleanAgent) {
      next = next.replace(/((?:端|Agent)\s*`)[^`]*(`)/g, (_m, p1, p2) => `${p1}${cleanAgent}${p2}`);
    }
    const cleanWorkspace = String(workspace || '').trim().replaceAll('\\', '/');
    if (cleanWorkspace) {
      next = next.replace(/((?:工作区|Workspace)\s*`)[^`]*(`)/g, (_m, p1, p2) => `${p1}${cleanWorkspace}${p2}`);
    }
    return `${start}${next}${end}`;
  });
}

function appendLifecycleEntry(body, { oldStatus, newStatus, oldReview, newReview, actor, localStamp, reason }) {
  const actorLabel = !actor || actor === 'human' ? 'human' : String(actor);
  const cleanReason = String(reason || '').trim();
  const suffix = cleanReason ? ` (${actorLabel}: ${cleanReason})` : ` (${actorLabel})`;
  const line = `> - Lifecycle ${oldStatus}/${oldReview} → ${newStatus}/${newReview}${suffix} · ${localStamp}`;
  const lifecycleRe = /(<!-- ad:lifecycle -->\n)([\s\S]*?)(<!-- \/ad:lifecycle -->)/;
  if (lifecycleRe.test(body)) {
    return body.replace(lifecycleRe, (_, start, inner, end) => {
      const trimmedInner = inner.replace(/\n+$/, '');
      const content = trimmedInner
        ? (trimmedInner.includes('[!ad-trace]') ? `${trimmedInner}\n${line}` : `> [!ad-trace]- Lifecycle\n${trimmedInner}\n${line}`)
        : `> [!ad-trace]- Lifecycle\n${line}`;
      return `${start}${content}\n${end}`;
    });
  }
  const block = `<!-- ad:lifecycle -->\n> [!ad-trace]- Lifecycle\n${line}\n<!-- /ad:lifecycle -->`;
  const trimmed = body.replace(/\n+$/, '');
  return trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`;
}

function buildAuditEntry({ localStamp, oldStatus, targetStatus, oldShort, newShort, actor, lang, reason }) {
  const cleanReason = String(reason || '').trim();
  const isHuman = !actor || actor === 'human';
  if (lang === 'en') {
    const actorLabel = isHuman ? 'Human' : String(actor);
    const prefix = isHuman ? 'Manual status change' : `Status change (${actorLabel})`;
    const reasonSuffix = cleanReason ? `; reason: ${cleanReason}` : '';
    return [
      `## ${localStamp}`,
      '',
      `- ${prefix}: \`${oldStatus}\` → \`${targetStatus}\` (${oldShort} → ${newShort})${reasonSuffix}`,
      '',
      '> [!ad-model] model',
      `> \`${actorLabel}\``,
    ].join('\n');
  }
  const actorLabel = isHuman ? '人工' : String(actor);
  const prefix = isHuman ? '人工状态变更' : `状态变更（${actorLabel}）`;
  const reasonSuffix = cleanReason ? `；原因：${cleanReason}` : '';
  return [
    `## ${localStamp}`,
    '',
    `- ${prefix}：\`${oldStatus}\` → \`${targetStatus}\`（${oldShort} → ${newShort}）${reasonSuffix}`,
    '',
    '> [!ad-model] model',
    `> \`${actorLabel}\``,
  ].join('\n');
}

function prependTaskAuditEntry(body, entry, lang) {
  const marker = '<!-- ad:interactions -->';
  const markerIdx = body.indexOf(marker);
  if (markerIdx >= 0) {
    let insertAt = markerIdx + marker.length;
    const afterMarker = body.slice(insertAt);
    const volumeMatch = /^([ \t]*\n(?:[ \t]*\n)?<!-- ad:volume:\d+ -->)/.exec(afterMarker);
    if (volumeMatch) {
      insertAt += volumeMatch[1].length;
    }
    const before = body.slice(0, insertAt).replace(/\n+$/, '');
    const rest = body.slice(insertAt).replace(/^\n+/, '');
    if (!rest.trim()) {
      return `${before}\n\n${entry}\n`;
    }
    const detailsHeadingMatch = /^(?:# +(?:补充细节|Details)(?:[\s（(：:]|$))/m.exec(rest);
    if (detailsHeadingMatch && detailsHeadingMatch.index === 0) {
      return `${before}\n\n${entry}\n\n${rest}`;
    }
    const sep = rest.startsWith('---') ? '\n\n' : '\n\n---\n\n';
    return `${before}\n\n${entry}${sep}${rest}`;
  }

  const headingMatch = /^# +(?:进展与执行记录|Progress and Execution History|Progress & Interactions)\b.*$/m.exec(body);
  if (headingMatch) {
    const endOfHeading = headingMatch.index + headingMatch[0].length;
    const before = body.slice(0, endOfHeading).replace(/\n+$/, '');
    const rest = body.slice(endOfHeading).replace(/^\n+/, '');
    if (!rest.trim()) {
      return `${before}\n\n${marker}\n\n${entry}\n`;
    }
    const detailsStart = /^(?:# +(?:补充细节|Details)(?:[\s（(：:]|$))/m.exec(rest);
    if (detailsStart && detailsStart.index === 0) {
      return `${before}\n\n${marker}\n\n${entry}\n\n${rest}`;
    }
    const sep = rest.startsWith('---') ? '\n\n' : '\n\n---\n\n';
    return `${before}\n\n${marker}\n\n${entry}${sep}${rest}`;
  }

  const sectionHeading = lang === 'en' ? '# Progress and Execution History' : '# 进展与执行记录';
  const block = `${sectionHeading}\n\n${marker}\n\n${entry}`;
  const detailsMatch = /^# +(?:补充细节|Details)(?:[\s（(：:]|$)/m.exec(body);
  if (detailsMatch) {
    const before = body.slice(0, detailsMatch.index).replace(/\n+$/, '');
    const after = body.slice(detailsMatch.index).replace(/^\n+/, '');
    return `${before}\n\n${block}\n\n---\n\n${after}`;
  }
  const trimmed = body.replace(/\n+$/, '');
  return trimmed ? `${trimmed}\n\n---\n\n${block}\n` : `${block}\n`;
}

function appendSubHubAuditEntry(body, { localStamp, oldStatus, targetStatus, oldLabel, newLabel, actor, lang, reason }) {
  const cleanReason = String(reason || '').trim();
  const isHuman = !actor || actor === 'human';
  const bullet = lang === 'en'
    ? `- \`${localStamp}\` · ${isHuman ? 'Manual status change' : `Status change (${actor})`}: \`${oldStatus}\` → \`${targetStatus}\` (${oldLabel} → ${newLabel})${cleanReason ? `; reason: ${cleanReason}` : ''}`
    : `- \`${localStamp}\` · ${isHuman ? '人工状态变更' : `状态变更（${actor}）`}：\`${oldStatus}\` → \`${targetStatus}\`（${oldLabel} → ${newLabel}）${cleanReason ? `；原因：${cleanReason}` : ''}`;

  const startMarker = '<!-- ad:hub-notes -->';
  const endMarker = '<!-- /ad:hub-notes -->';
  const startIdx = body.indexOf(startMarker);
  const endIdx = body.indexOf(endMarker, startIdx >= 0 ? startIdx : 0);

  if (startIdx >= 0 && endIdx > startIdx) {
    let inner = body.slice(startIdx + startMarker.length, endIdx);
    inner = inner.replace(
      /(<span\s+class="[^"]*?\bad-hub-notes-heading)\s+ad-hub-notes-empty([^"]*">)/g,
      '$1$2',
    );
    const trimmedInner = inner.replace(/\n+$/, '');
    const nextInner = trimmedInner ? `${trimmedInner}\n${bullet}\n` : `\n${bullet}\n`;
    return `${body.slice(0, startIdx + startMarker.length)}${nextInner}${body.slice(endIdx)}`;
  }

  const heading = lang === 'en' ? 'Conclusions & Notes' : '结论与沉淀';
  const notesBlock = [
    startMarker,
    `## <span class="ad-hub-notes-heading">${heading}</span>`,
    '',
    bullet,
    endMarker,
  ].join('\n');
  const trimmed = body.replace(/\n+$/, '');
  return trimmed ? `${trimmed}\n\n${notesBlock}\n` : `${notesBlock}\n`;
}

function applyCardStatusChange(markdown, options = {}) {
  const {
    targetStatus,
    adType: explicitAdType,
    actor = 'human',
    lang: explicitLang = 'zh',
    now = new Date(),
    reason = '',
  } = options;

  const isCrlf = /\r\n/.test(String(markdown || ''));
  const normalized = String(markdown || '').replaceAll('\r\n', '\n');
  const parsed = parseFrontmatter(normalized);
  if (!parsed) {
    throw new Error('Card markdown is missing valid YAML frontmatter.');
  }

  const adType = String(explicitAdType || parsed.fields.ad_type || 'task').trim().toLowerCase() || 'task';
  if (adType === 'project_hub') {
    throw new Error('project_hub status cannot be changed directly.');
  }
  if (adType !== 'sub_hub' && adType !== 'task') {
    throw new Error(`Unsupported card type "${adType}".`);
  }

  const target = String(targetStatus || '').trim().toLowerCase();
  const validSet = adType === 'sub_hub' ? SUB_HUB_STATUSES : TASK_STATUSES;
  if (!validSet.includes(target)) {
    throw new Error(`Invalid status "${targetStatus}" for ${adType}. Allowed: ${validSet.join(', ')}`);
  }

  const lang = normalizeLang(explicitLang);
  const nowDate = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(nowDate.getTime())) {
    throw new Error('Invalid date provided for status transition.');
  }

  const oldStatus = normalizeStatus(parsed.fields.status, adType);
  const rawOldStatus = String(parsed.fields.status || '').trim().toLowerCase();
  const hasTransientFlags = Boolean(
    parsed.fields.blocked || parsed.fields.async || parsed.fields.orphaned || parsed.fields.needs_reassignment,
  );
  const taskId = parsed.fields.task_id || '';
  const code = parsed.fields.code || '';
  const workspace = parsed.fields.workspace || '';
  const existingUpdatedAt = parsed.fields.updated_at || '';
  const updatedAtIso = nowDate.toISOString();

  if (oldStatus === target && (adType === 'sub_hub' || (rawOldStatus === target && !hasTransientFlags))) {
    return {
      changed: false,
      markdown: String(markdown || ''),
      oldStatus,
      newStatus: target,
      adType,
      updatedAt: existingUpdatedAt,
      updatedAtIso,
      taskId,
      code,
      workspace,
    };
  }

  const localStamp = formatLocalTimestamp(nowDate);
  const metaStamp = formatMetaStamp(nowDate);
  const useIsoUpdatedAt = /^\d{4}-\d{2}-\d{2}T/.test(existingUpdatedAt);
  const updatedAt = useIsoUpdatedAt ? updatedAtIso : localStamp;
  const serializedUpdatedAt = useIsoUpdatedAt ? updatedAtIso : JSON.stringify(localStamp);
  const updatedBy = actor === 'human' ? 'human' : String(actor || 'human');

  const oldReview = String(parsed.fields.review_status || 'pending').trim().toLowerCase() || 'pending';
  let newReview = oldReview;
  let fmLines = [...parsed.lines];
  upsertFrontmatterField(fmLines, 'status', JSON.stringify(target));
  upsertFrontmatterField(fmLines, 'updated_at', serializedUpdatedAt);
  upsertFrontmatterField(fmLines, 'updated_by', JSON.stringify(updatedBy));
  if (adType === 'task') {
    if (target === 'closed') {
      newReview = 'passed';
      upsertFrontmatterField(fmLines, 'review_status', JSON.stringify('passed'));
    } else if (oldStatus === 'closed' && oldReview === 'passed') {
      newReview = 'pending';
      upsertFrontmatterField(fmLines, 'review_status', JSON.stringify('pending'));
    }
    for (const transientKey of ['blocked', 'async', 'orphaned', 'needs_reassignment', 'needs_decision', 'external_state']) {
      fmLines = removeFrontmatterField(fmLines, transientKey);
    }
    if (target === 'closed' || target === 'cancelled') {
      fmLines = removeFrontmatterField(fmLines, 'handoff_pending');
    }
  }

  let nextBody = parsed.body;
  const oldInfo = statusLabelFor(adType, oldStatus, lang);
  const newInfo = statusLabelFor(adType, target, lang);

  if (adType === 'sub_hub') {
    nextBody = appendSubHubAuditEntry(nextBody, {
      localStamp,
      oldStatus,
      targetStatus: target,
      oldLabel: oldInfo.label,
      newLabel: newInfo.label,
      actor,
      lang,
      reason,
    });
  } else {
    nextBody = updateMetaBlock(nextBody, target, newInfo.shortLabel, metaStamp, lang);
    const entry = buildAuditEntry({
      localStamp,
      oldStatus,
      targetStatus: target,
      oldShort: oldInfo.shortLabel,
      newShort: newInfo.shortLabel,
      actor,
      lang,
      reason,
    });
    nextBody = prependTaskAuditEntry(nextBody, entry, lang);
    nextBody = updateContextBlock(nextBody, {
      targetStatus: target,
      agent: parsed.fields.agent || '',
      workspace,
    });
    nextBody = appendLifecycleEntry(nextBody, {
      oldStatus,
      newStatus: target,
      oldReview,
      newReview,
      actor,
      localStamp,
      reason,
    });
  }

  const rebuilt = `${parsed.bom}---\n${fmLines.join('\n')}\n---${parsed.separatorAfter}${nextBody}`;
  const finalMarkdown = isCrlf ? rebuilt.replaceAll('\n', '\r\n') : rebuilt;

  return {
    changed: true,
    markdown: finalMarkdown,
    oldStatus,
    newStatus: target,
    adType,
    updatedAt,
    updatedAtIso,
    taskId,
    code,
    workspace,
  };
}

function mapCardStatusToTaskRow(targetStatus) {
  const status = String(targetStatus || '').trim().toLowerCase();
  if (status === 'open') return 'queued';
  if (status === 'in_progress') return 'running';
  return status;
}

function syncStatusToSqlite(vaultRoot, { taskId, targetStatus, updatedAtIso, actor = 'human' } = {}) {
  if (!vaultRoot || !taskId) {
    return { synced: false, rowUpdated: false };
  }
  const dbPath = path.join(vaultRoot, '.agentdeck', 'state', 'agentdeck.db');
  if (!fs.existsSync(dbPath)) {
    return { synced: false, rowUpdated: false };
  }

  let db;
  try {
    const { DatabaseSync } = require('node:sqlite');
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec('BEGIN IMMEDIATE;');
    try {
      const hasTable = (name) => Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name),
      );
      if (!hasTable('tasks')) {
        db.exec('COMMIT;');
        return { synced: true, rowUpdated: false };
      }

      const taskCols = new Set(db.prepare('PRAGMA table_info(tasks)').all().map((col) => col.name));
      const mappedStatus = mapCardStatusToTaskRow(targetStatus);
      const stamp = updatedAtIso || new Date().toISOString();
      const updatedBy = actor === 'human' ? 'human' : String(actor || 'human');

      let rowUpdated = false;
      if (taskCols.has('updated_by')) {
        const res = db
          .prepare('UPDATE tasks SET status = ?, updated_at = ?, updated_by = ? WHERE id = ?')
          .run(mappedStatus, stamp, updatedBy, taskId);
        rowUpdated = (res?.changes || 0) > 0;
      } else {
        const res = db
          .prepare('UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?')
          .run(mappedStatus, stamp, taskId);
        rowUpdated = (res?.changes || 0) > 0;
      }

      const normTarget = String(targetStatus || '').trim().toLowerCase();
      if (rowUpdated && ['closed', 'cancelled', 'completed'].includes(normTarget)) {
        if (hasTable('task_runs')) {
          const runCols = new Set(db.prepare('PRAGMA table_info(task_runs)').all().map((col) => col.name));
          if (runCols.has('finished_at') && runCols.has('last_activity_at')) {
            db.prepare(
              `UPDATE task_runs
               SET status = 'completed',
                   finished_at = COALESCE(finished_at, ?),
                   last_activity_at = COALESCE(last_activity_at, ?)
               WHERE task_id = ? AND status = 'running'`,
            ).run(stamp, stamp, taskId);
          } else {
            db.prepare(
              "UPDATE task_runs SET status = 'completed' WHERE task_id = ? AND status = 'running'",
            ).run(taskId);
          }
        }
        if (hasTable('notices')) {
          db.prepare(
            "UPDATE notices SET delivered_at = COALESCE(delivered_at, ?) WHERE task_id = ? AND kind = 'web_handoff' AND delivered_at IS NULL",
          ).run(stamp, taskId);
        }
        if (taskCols.has('no_card') && taskCols.has('parent_id') && taskCols.has('dismissed_at')) {
          db.prepare(
            'UPDATE tasks SET dismissed_at = COALESCE(dismissed_at, ?) WHERE parent_id = ? AND no_card = 1',
          ).run(stamp, taskId);
        }
        if (['closed', 'cancelled'].includes(normTarget) && hasTable('staged_commands')) {
          db.prepare(
            `UPDATE staged_commands
             SET status = 'cancelled',
                 result_summary = COALESCE(result_summary, 'Auto-cancelled on card closure'),
                 updated_at = ?,
                 revision = revision + 1
             WHERE task_id = ? AND status = 'staged'`,
          ).run(stamp, taskId);
        }
      }

      db.exec('COMMIT;');
      return { synced: true, rowUpdated };
    } catch (innerError) {
      try { db.exec('ROLLBACK;'); } catch {}
      return { synced: false, rowUpdated: false, error: innerError?.message || String(innerError) };
    }
  } catch (error) {
    return { synced: false, rowUpdated: false, error: error?.message || String(error) };
  } finally {
    try { db?.close(); } catch {}
  }
}

function globToRegExp(pattern) {
  let norm = String(pattern || '').replaceAll('\\', '/').replace(/^\.\//, '');
  let regex = '^';
  let i = 0;
  while (i < norm.length) {
    const ch = norm[i];
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        if (norm[i + 2] === '/') {
          regex += '(?:.*/)?';
          i += 3;
        } else {
          regex += '.*';
          i += 2;
        }
      } else {
        regex += '[^/]*';
        i += 1;
      }
    } else if (ch === '?') {
      regex += '[^/]';
      i += 1;
    } else {
      regex += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      i += 1;
    }
  }
  regex += '$';
  return new RegExp(regex);
}

function walkWorkspaceFiles(rootDir, currentDir = rootDir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(currentDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      walkWorkspaceFiles(rootDir, full, out);
    } else if (entry.isFile()) {
      out.push(path.relative(rootDir, full).replaceAll('\\', '/'));
    }
  }
  return out;
}

function computeFilesHash(projectRoot, relFiles) {
  const sorted = [...relFiles].sort((a, b) => a.localeCompare(b));
  const hash = crypto.createHash('sha256');
  for (const rel of sorted) {
    hash.update(rel);
    hash.update('\0');
    try {
      hash.update(fs.readFileSync(path.join(projectRoot, rel)));
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        hash.update('<missing>');
      } else {
        throw error;
      }
    }
    hash.update('\0');
  }
  return hash.digest('hex');
}

function extractFilePathsFromText(text) {
  const candidates = new Set();
  if (!text) return candidates;
  const backtickRe = /`([^`\r\n]+)`/g;
  for (const match of text.matchAll(backtickRe)) {
    const val = match[1].trim().replaceAll('\\', '/').replace(/^\.\//, '');
    if (/[./]/.test(val) && !/\s/.test(val)) candidates.add(val);
  }
  const pathTokenRe = /(?:^|[\s,，;；(（])([A-Za-z0-9_.\-/@]+(?:\/[A-Za-z0-9_.\-@]+)+(?:\.[A-Za-z0-9]+)?|[A-Za-z0-9_.-]+\.(?:[cm]?[jt]sx?|py|json|md|css|ya?ml|sql))/g;
  for (const match of text.matchAll(pathTokenRe)) {
    const val = match[1].trim().replaceAll('\\', '/').replace(/^\.\//, '');
    if (val) candidates.add(val);
  }
  return candidates;
}

function collectCandidateChangedFiles(vaultRoot, cardMarkdown, taskId) {
  const changed = new Set();
  const dbPath = vaultRoot ? path.join(vaultRoot, '.agentdeck', 'state', 'agentdeck.db') : '';
  if (dbPath && taskId && fs.existsSync(dbPath)) {
    let db;
    try {
      const { DatabaseSync } = require('node:sqlite');
      db = new DatabaseSync(dbPath);
      const cols = new Set(db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name));
      if (cols.has('changed_files_json')) {
        const row = db.prepare('SELECT changed_files_json FROM tasks WHERE id = ?').get(taskId);
        if (row?.changed_files_json) {
          const parsed = JSON.parse(row.changed_files_json);
          if (Array.isArray(parsed)) {
            for (const item of parsed) {
              const norm = String(item || '').trim().replaceAll('\\', '/').replace(/^\.\//, '');
              if (norm) changed.add(norm);
            }
          }
        }
      }
    } catch {
      // Ignore DB inspection errors when checking stale context hints.
    } finally {
      try { db?.close(); } catch {}
    }
  }

  const normalized = String(cardMarkdown || '').replaceAll('\r\n', '\n');
  const doneMatch = /<!-- ad:done -->([\s\S]*?)<!-- \/ad:done -->/.exec(normalized);
  if (doneMatch) {
    for (const p of extractFilePathsFromText(doneMatch[1])) changed.add(p);
  }
  const contextMatch = /<!-- ad:context -->([\s\S]*?)<!-- \/ad:context -->/.exec(normalized);
  if (contextMatch) {
    for (const line of contextMatch[1].split('\n')) {
      if (/最近改动|Recent changes|Changed files/i.test(line)) {
        for (const p of extractFilePathsFromText(line)) changed.add(p);
      }
    }
  }

  return [...changed];
}

function parseChunkMetadata(filePath, content) {
  const normalized = String(content || '').replaceAll('\r\n', '\n');
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(normalized);
  if (!match) return null;
  const fields = Object.create(null);
  for (const line of match[1].split('\n')) {
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    fields[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  let coversFiles = [];
  if (fields['covers-files']) {
    try {
      const parsed = JSON.parse(fields['covers-files']);
      if (Array.isArray(parsed)) {
        coversFiles = parsed.filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim());
      }
    } catch {
      coversFiles = [];
    }
  }
  return {
    id: path.basename(filePath, '.md'),
    title: unquoteYamlScalar(fields.title || path.basename(filePath, '.md')),
    coversFiles,
    updatedAt: fields['updated-at'] || '',
    sourceHash: fields['source-hash'] || '',
  };
}

function findStaleContextChunks(vaultRoot, { workspace, cardMarkdown, taskId } = {}) {
  const roots = [];
  const seenContextDirs = new Set();

  const tryAddRoot = (candidateRoot) => {
    if (!candidateRoot || typeof candidateRoot !== 'string') return;
    const contextDir = path.join(candidateRoot, '.agentdeck', 'state', 'context');
    if (!fs.existsSync(contextDir)) return;
    let real;
    try {
      real = fs.realpathSync(contextDir);
    } catch {
      real = path.resolve(contextDir);
    }
    const key = process.platform === 'win32' ? real.toLowerCase() : real;
    if (seenContextDirs.has(key)) return;
    seenContextDirs.add(key);
    roots.push({ projectRoot: path.resolve(candidateRoot), contextDir });
  };

  tryAddRoot(workspace);
  tryAddRoot(vaultRoot);
  if (roots.length === 0) return [];

  const candidateChangedFiles = collectCandidateChangedFiles(vaultRoot, cardMarkdown, taskId);
  const results = [];

  for (const { projectRoot, contextDir } of roots) {
    let entries;
    try {
      entries = fs.readdirSync(contextDir, { withFileTypes: true });
    } catch {
      continue;
    }

    let cachedWorkspaceFiles = null;
    const getWorkspaceFiles = () => {
      if (!cachedWorkspaceFiles) cachedWorkspaceFiles = walkWorkspaceFiles(projectRoot);
      return cachedWorkspaceFiles;
    };

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.md') || entry.name === 'MAP.md') continue;
      const chunkPath = path.join(contextDir, entry.name);
      let raw;
      try {
        raw = fs.readFileSync(chunkPath, 'utf8');
      } catch {
        continue;
      }
      const meta = parseChunkMetadata(chunkPath, raw);
      if (!meta || meta.coversFiles.length === 0) continue;

      const regexes = meta.coversFiles.map(globToRegExp);
      const matchedFiles = [];
      for (const file of candidateChangedFiles) {
        const rel = path.isAbsolute(file)
          ? path.relative(projectRoot, file).replaceAll('\\', '/')
          : file.replaceAll('\\', '/').replace(/^\.\//, '');
        if (!rel || rel.startsWith('..')) continue;
        if (regexes.some((re) => re.test(rel))) {
          matchedFiles.push(rel);
        }
      }

      let hashStale = false;
      if (meta.sourceHash) {
        const coveredOnDisk = getWorkspaceFiles().filter((rel) => regexes.some((re) => re.test(rel)));
        const currentHash = computeFilesHash(projectRoot, coveredOnDisk);
        if (currentHash !== meta.sourceHash) {
          hashStale = true;
        }
      }

      if (matchedFiles.length > 0 || hashStale) {
        results.push({
          id: meta.id,
          title: meta.title,
          filePath: chunkPath,
          reason: matchedFiles.length > 0 && hashStale
            ? 'changed_files+source_hash'
            : (matchedFiles.length > 0 ? 'changed_files' : 'source_hash'),
          matchedFiles,
        });
      }
    }
  }

  return results;
}

function atomicWriteFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tempPath, content, { encoding: 'utf8', flag: 'wx' });
    fs.renameSync(tempPath, filePath);
  } finally {
    fs.rmSync(tempPath, { force: true });
  }
}

async function transitionCardFile({
  vaultRoot,
  relativePath,
  targetStatus,
  actor = 'human',
  reason = '',
  lang = 'zh',
  now = new Date(),
  readText,
  writeText,
}) {
  if (!vaultRoot) throw new Error('vaultRoot is required.');
  if (!relativePath) throw new Error('relativePath is required.');

  const fullPath = path.join(vaultRoot, relativePath);
  const currentMarkdown = typeof readText === 'function'
    ? await readText()
    : fs.readFileSync(fullPath, 'utf8');

  const change = applyCardStatusChange(currentMarkdown, {
    targetStatus,
    actor,
    lang,
    now,
    reason,
  });

  if (!change.changed) {
    return {
      ...change,
      sqliteSync: { synced: false, rowUpdated: false },
      staleChunks: [],
    };
  }

  if (typeof writeText === 'function') {
    await writeText(change.markdown);
  } else {
    atomicWriteFile(fullPath, change.markdown);
  }

  const sqliteSync = syncStatusToSqlite(vaultRoot, {
    taskId: change.taskId,
    targetStatus: change.newStatus,
    updatedAtIso: change.updatedAtIso,
    actor,
  });

  const staleChunks = change.adType === 'task' && change.newStatus === 'closed'
    ? findStaleContextChunks(vaultRoot, {
        workspace: change.workspace,
        cardMarkdown: change.markdown,
        taskId: change.taskId,
      })
    : [];

  return {
    ...change,
    sqliteSync,
    staleChunks,
  };
}

function createSelfWriteGuard(windowMs = 1500) {
  const inFlight = new Set();
  const suppressedUntil = new Map();
  const norm = (relPath) => String(relPath || '').replaceAll('\\', '/');

  return {
    begin(relPath) {
      const key = norm(relPath);
      if (key) inFlight.add(key);
    },
    end(relPath) {
      const key = norm(relPath);
      if (!key) return;
      inFlight.delete(key);
      suppressedUntil.set(key, Date.now() + windowMs);
    },
    isInFlight(relPath) {
      return inFlight.has(norm(relPath));
    },
    isSuppressed(relPath) {
      const key = norm(relPath);
      if (!key) return false;
      if (inFlight.has(key)) return true;
      const expiry = suppressedUntil.get(key);
      if (expiry === undefined) return false;
      if (Date.now() <= expiry) return true;
      suppressedUntil.delete(key);
      return false;
    },
  };
}

module.exports = {
  TASK_STATUSES,
  SUB_HUB_STATUSES,
  statusOptionsForCard,
  applyCardStatusChange,
  syncStatusToSqlite,
  findStaleContextChunks,
  transitionCardFile,
  createSelfWriteGuard,
};
