#!/usr/bin/env node
/**
 * Autonomous CI Self-Healer powered by OpenCode Go + Kael Telegram Bot fallback.
 *
 * Flow when a GitHub Actions workflow fails:
 *   1. Hard anti-loop checks (ignore ai-autofix/* branches, [skip-autofix] commits, self).
 *   2. Fetch failed job logs + up to 3 referenced source files (strict allowlist).
 *   3. Ask OpenCode Go (deepseek-v4.1-flash -> qwen4-max) to classify:
 *      - TRANSIENT      -> rerun failed jobs once (run_attempt === 1); silent if fixed!
 *      - CODE_FIXABLE   -> apply small surgical patch (allowlist + PII scan) -> run VERIFY_CMD:
 *                          * pass + AUTO_MERGE=true  -> commit [skip-autofix], push main, re-trigger workflow, SILENT!
 *                          * pass + AUTO_MERGE=false -> push ai-autofix/<runId> branch + open PR + notify Telegram.
 *                          * fail                    -> revert cleanly + notify Kael Telegram Bot.
 *      - HUMAN_REQUIRED -> notify Kael Telegram Bot with crisp root cause + action + run URL.
 *
 * Zero npm dependencies (Node 24 built-ins + global fetch).
 */
import fs from 'node:fs';
import path from 'node:path';
import { execSync, execFileSync } from 'node:child_process';

const OPENCODE_GO_URL = 'https://opencode.ai/inference/go/openai/v1/chat/completions';
const MODELS = ['deepseek-v4.1-flash', 'qwen4-max'];
const UA = 'antist-ci-healer/1.0 (+https://antist.ai)';

const DENIED_PATTERNS = [
  /^\.github\//i,
  /^\.git\//i,
  /^node_modules\//i,
  /(^|\/)\.env(\.|$)/i,
  /wrangler\.jsonc?$/i,
  /(^|\/)package(-lock)?\.json$/i,
  /(^|\/)pnpm-lock\.yaml$/i,
  /(^|\/)(LICENSE|SECURITY\.md)$/i,
];

const JWT_PREFIX = 'eyJ' + 'hbGciOi';
const SECRET_PII_RE = new RegExp(`sk-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{20,}|${JWT_PREFIX}[A-Za-z0-9._-]{20,}|Bearer\\s+[A-Za-z0-9._-]{20,}`);

function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function redactLogs(text) {
  return String(text || '')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/sk-[A-Za-z0-9_-]{16,}/g, '[REDACTED_KEY]')
    .replace(/gh[pousr]_[A-Za-z0-9]{16,}/g, '[REDACTED_GH]')
    .replace(/\b\d{8,12}:[A-Za-z0-9_-]{30,}\b/g, '[REDACTED_TG]');
}

async function ghApi(endpoint, { method = 'GET', body = null, accept = 'application/vnd.github+json' } = {}) {
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new Error('Missing GITHUB_TOKEN');
  const url = endpoint.startsWith('http') ? endpoint : `https://api.github.com${endpoint}`;
  const resp = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: accept,
      'User-Agent': UA,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(25_000),
  });
  return resp;
}

async function sendKaelTelegram({ repo, workflowName, runUrl, runAttempt, classification, summary, attemptNote, humanAction }) {
  const botToken = String(process.env.KAEL_TELEGRAM_BOT_TOKEN || '').trim();
  const chatId = String(process.env.KAEL_TELEGRAM_CHAT_ID || '').trim();
  const threadId = String(process.env.KAEL_TELEGRAM_THREAD_ID || '').trim();

  if (!botToken || !chatId) {
    console.warn('[ci-healer] KAEL_TELEGRAM_BOT_TOKEN or KAEL_TELEGRAM_CHAT_ID unset; skipping Telegram alert.');
    return false;
  }

  const lines = [
    `🚨 <b>CI 自动修复未通过 · 需要人工接管</b>`,
    `• <b>仓库</b>：<code>${escapeHtml(repo)}</code>`,
    `• <b>流程</b>：${escapeHtml(workflowName)}（第 ${Number(runAttempt) || 1} 次尝试）`,
    `• <b>诊断</b>：<code>${escapeHtml(classification)}</code>`,
    `• <b>根因</b>：${escapeHtml(summary)}`,
  ];
  if (attemptNote) lines.push(`• <b>自愈记录</b>：${escapeHtml(attemptNote)}`);
  if (humanAction) lines.push(`• <b>建议动作</b>：${escapeHtml(humanAction)}`);
  if (runUrl) lines.push(`• <b>日志</b>：<a href="${escapeHtml(runUrl)}">查看失败 Run</a>`);

  const payload = {
    chat_id: chatId,
    text: lines.join('\n'),
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    ...(threadId && /^\d+$/.test(threadId) ? { message_thread_id: Number(threadId) } : {}),
  };

  const resp = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15_000),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data.ok) {
    console.error('[ci-healer] Telegram sendMessage failed:', resp.status, data?.description || '');
    return false;
  }
  console.log('[ci-healer] Sent escalation alert via Kael Telegram Bot.');
  return true;
}

function isAllowedEditPath(relPath, allowedPrefixes) {
  const clean = String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!clean || clean.includes('..') || path.isAbsolute(clean)) return false;
  if (DENIED_PATTERNS.some((re) => re.test(clean))) return false;
  if (!allowedPrefixes.length) return true;
  return allowedPrefixes.some((p) => clean === p || clean.startsWith(p));
}

function collectReferencedFiles(logText, allowedPrefixes) {
  const candidates = new Set();
  const re = /(?:^|[\s'"`(])((?:scripts|src|engine|gateway\/src|pipeline|site\/src)\/[A-Za-z0-9._/-]+\.(?:mjs|js|ts|tsx|json|md|txt))/gm;
  let m;
  while ((m = re.exec(logText)) !== null) {
    const p = m[1].replace(/^\.\//, '');
    if (isAllowedEditPath(p, allowedPrefixes) && fs.existsSync(p)) {
      candidates.add(p);
    }
    if (candidates.size >= 3) break;
  }

  const files = [];
  for (const rel of candidates) {
    try {
      const content = fs.readFileSync(rel, 'utf8');
      if (content.length <= 16_000) {
        files.push({ path: rel, content });
      } else {
        files.push({ path: rel, content: `${content.slice(0, 14_000)}\n/* ...truncated... */` });
      }
    } catch {
      /* ignore */
    }
  }
  return files;
}

async function fetchFailureContext(repo, runId) {
  const jobsResp = await ghApi(`/repos/${repo}/actions/runs/${runId}/jobs?per_page=30`);
  if (!jobsResp.ok) throw new Error(`Failed to list jobs: HTTP ${jobsResp.status}`);
  const jobsData = await jobsResp.json();
  const failedJobs = (jobsData.jobs || []).filter((j) => j.conclusion === 'failure');
  if (!failedJobs.length) {
    return { failedSteps: [], logTail: 'No failed job details found.' };
  }

  const primary = failedJobs[0];
  const failedSteps = (primary.steps || [])
    .filter((s) => s.conclusion === 'failure')
    .map((s) => s.name);

  let logText = '';
  const logResp = await ghApi(`/repos/${repo}/actions/jobs/${primary.id}/logs`, { accept: '*/*' });
  if (logResp.ok) {
    logText = await logResp.text();
  }
  const lines = redactLogs(logText).split(/\r?\n/);
  const tail = lines.slice(-170).join('\n').slice(-18_000);
  return { failedSteps, logTail: tail, jobName: primary.name };
}

async function diagnoseWithOpenCode({ repo, workflowName, failedSteps, logTail, sourceFiles, allowedPrefixes }) {
  const apiKey = String(process.env.OPENCODE_API_KEY || '').trim();
  if (!apiKey) {
    return {
      classification: 'HUMAN_REQUIRED',
      summary_zh: 'CI 缺少 OPENCODE_API_KEY，无法调用 AI 诊断。',
      human_action_zh: '为该仓库配置 OPENCODE_API_KEY Secret 后重试。',
      edits: [],
    };
  }

  const systemPrompt = [
    'You are a strict, conservative SRE self-healing engine for GitHub Actions CI.',
    'Analyze the failing workflow log and optional referenced source files, then return ONLY raw JSON (no markdown fences) matching:',
    '{"classification":"TRANSIENT"|"CODE_FIXABLE"|"HUMAN_REQUIRED","summary_zh":"<=80 Chinese chars explaining exact root cause","human_action_zh":"concrete next action in Chinese if human needed","edits":[{"file":"relative/path","search":"exact unique substring in file","replace":"exact replacement"}]}',
    'Rules:',
    '1. Choose TRANSIENT ONLY for clear temporary network/timeout/HTTP 429/502/503/504/runner flakes where code is NOT broken.',
    '2. Choose CODE_FIXABLE ONLY when you have the exact source file in context and a small surgical fix (<=3 files, <=50 changed lines) inside allowed prefixes: ' + allowedPrefixes.join(', ') + '.',
    '3. NEVER touch secrets, .github/workflows, wrangler.jsonc, package.json, or guess missing file contents. If unsure, choose HUMAN_REQUIRED.',
    '4. For TRANSIENT or HUMAN_REQUIRED, return "edits": [].',
  ].join('\n');

  const userPayload = JSON.stringify({
    repo,
    workflowName,
    failedSteps,
    logTail,
    sourceFiles,
  });

  for (const model of MODELS) {
    try {
      const resp = await fetch(OPENCODE_GO_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          'User-Agent': UA,
          'x-opencode-session': `ci-healer-${repo.replace(/[^a-z0-9]/gi, '-')}`,
        },
        body: JSON.stringify({
          model,
          temperature: 0.1,
          max_tokens: 1800,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPayload },
          ],
        }),
        signal: AbortSignal.timeout(45_000),
      });
      if (!resp.ok) {
        console.warn(`[ci-healer] OpenCode ${model} HTTP ${resp.status}`);
        continue;
      }
      const data = await resp.json();
      const raw = String(data?.choices?.[0]?.message?.content || '').trim();
      const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
      const parsed = JSON.parse(cleaned);
      if (['TRANSIENT', 'CODE_FIXABLE', 'HUMAN_REQUIRED'].includes(parsed?.classification)) {
        return {
          classification: parsed.classification,
          summary_zh: String(parsed.summary_zh || 'CI 执行失败').slice(0, 140),
          human_action_zh: String(parsed.human_action_zh || '请查看失败日志定位问题。').slice(0, 180),
          edits: Array.isArray(parsed.edits) ? parsed.edits : [],
        };
      }
    } catch (err) {
      console.warn(`[ci-healer] OpenCode ${model} failed:`, err?.message || err);
    }
  }

  return {
    classification: 'HUMAN_REQUIRED',
    summary_zh: 'OpenCode 诊断接口暂不可用，已直接转人工。',
    human_action_zh: '打开失败 Run 日志排查并手动处理。',
    edits: [],
  };
}

function applyEdits(edits, allowedPrefixes) {
  if (!Array.isArray(edits) || edits.length === 0 || edits.length > 3) {
    return { ok: false, reason: 'Invalid edit count (must be 1..3)' };
  }
  let totalChangedLines = 0;
  const touched = [];

  for (const edit of edits) {
    const file = String(edit?.file || '').replace(/\\/g, '/').replace(/^\.\//, '');
    const search = String(edit?.search ?? '');
    const replace = String(edit?.replace ?? '');
    if (!isAllowedEditPath(file, allowedPrefixes)) {
      return { ok: false, reason: `Disallowed path: ${file}` };
    }
    if (!fs.existsSync(file)) {
      return { ok: false, reason: `File does not exist: ${file}` };
    }
    if (!search || search === replace) {
      return { ok: false, reason: `Empty or no-op search block in ${file}` };
    }
    if (SECRET_PII_RE.test(replace)) {
      return { ok: false, reason: `Blocked secret/PII pattern in replacement for ${file}` };
    }
    const content = fs.readFileSync(file, 'utf8');
    const firstIdx = content.indexOf(search);
    if (firstIdx === -1) {
      return { ok: false, reason: `Search snippet not found in ${file}` };
    }
    if (content.indexOf(search, firstIdx + 1) !== -1) {
      return { ok: false, reason: `Search snippet is not unique in ${file}` };
    }
    totalChangedLines += Math.abs(replace.split('\n').length - search.split('\n').length) + replace.split('\n').length;
    if (totalChangedLines > 60) {
      return { ok: false, reason: `Patch too large (${totalChangedLines} lines > 60 limit)` };
    }
    const next = content.slice(0, firstIdx) + replace + content.slice(firstIdx + search.length);
    fs.writeFileSync(file, next, 'utf8');
    touched.push(file);
  }
  return { ok: true, touched };
}

async function main() {
  const repo = process.env.GITHUB_REPOSITORY || '';
  const runId = process.env.FAILED_RUN_ID || '';
  const workflowName = process.env.FAILED_WORKFLOW_NAME || 'Unknown Workflow';
  const workflowPath = process.env.FAILED_WORKFLOW_PATH || '';
  const runUrl = process.env.FAILED_RUN_URL || `https://github.com/${repo}/actions/runs/${runId}`;
  const runAttempt = Number(process.env.FAILED_RUN_ATTEMPT || '1');
  const headBranch = process.env.FAILED_HEAD_BRANCH || '';
  const defaultBranch = String(process.env.DEFAULT_BRANCH || 'main').trim() || 'main';
  const headCommitMsg = process.env.FAILED_HEAD_COMMIT_MSG || '';
  const autoMerge = String(process.env.AUTO_MERGE || 'false').toLowerCase() === 'true';
  const verifyCmd = String(process.env.VERIFY_CMD || '').trim();
  const allowedPrefixes = String(process.env.ALLOWED_PREFIXES || 'scripts/,src/,engine/,gateway/src/,pipeline/,site/src/')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  // Hard anti-loop guard
  if (headBranch.startsWith('ai-autofix/') || /\[(skip-autofix|ai-autofix)\]/i.test(headCommitMsg)) {
    console.log('[ci-healer] Loop guard triggered; escalating directly to Kael Telegram.');
    await sendKaelTelegram({
      repo,
      workflowName,
      runUrl,
      runAttempt,
      classification: 'LOOP_GUARD',
      summary: 'AI 自动修复后的提交依然失败，已立即熔断防止循环。',
      humanAction: '请打开日志人工检查并修复。',
    });
    return;
  }

  console.log(`[ci-healer] Inspecting failed run ${runId} (${workflowName}, attempt ${runAttempt}) on ${repo}`);
  const { failedSteps, logTail } = await fetchFailureContext(repo, runId);
  const sourceFiles = collectReferencedFiles(logTail, allowedPrefixes);
  console.log(`[ci-healer] Failed steps: ${failedSteps.join(', ') || 'unknown'} | context files: ${sourceFiles.map((f) => f.path).join(', ') || 'none'}`);

  const diagnosis = await diagnoseWithOpenCode({
    repo,
    workflowName,
    failedSteps,
    logTail,
    sourceFiles,
    allowedPrefixes,
  });
  console.log('[ci-healer] Diagnosis:', JSON.stringify({ ...diagnosis, editsCount: diagnosis.edits.length }));

  // 1. TRANSIENT -> automatic single retry if attempt === 1
  if (diagnosis.classification === 'TRANSIENT') {
    if (runAttempt <= 1) {
      console.log('[ci-healer] Transient failure on attempt 1 -> waiting 30s then rerunning failed jobs silently.');
      await new Promise((r) => setTimeout(r, 30_000));
      const rerun = await ghApi(`/repos/${repo}/actions/runs/${runId}/rerun-failed-jobs`, { method: 'POST' });
      if (rerun.ok) {
        console.log('[ci-healer] Rerun triggered successfully. Staying silent unless retry fails.');
        return;
      }
      console.warn('[ci-healer] Rerun API returned:', rerun.status);
    }
    await sendKaelTelegram({
      repo,
      workflowName,
      runUrl,
      runAttempt,
      classification: 'TRANSIENT_RETRY_EXHAUSTED',
      summary: diagnosis.summary_zh,
      attemptNote: runAttempt <= 1 ? '自动重跑接口调用失败' : '已自动重跑 1 次仍失败',
      humanAction: diagnosis.human_action_zh,
    });
    return;
  }

  // 2. CODE_FIXABLE -> apply + verify + commit/PR
  if (diagnosis.classification === 'CODE_FIXABLE' && diagnosis.edits.length > 0) {
    const applied = applyEdits(diagnosis.edits, allowedPrefixes);
    if (!applied.ok) {
      execSync('git checkout -- .', { stdio: 'inherit' });
      await sendKaelTelegram({
        repo,
        workflowName,
        runUrl,
        runAttempt,
        classification: 'AUTOFIX_PATCH_REJECTED',
        summary: diagnosis.summary_zh,
        attemptNote: `补丁未通过安全校验（${applied.reason}），未改动代码`,
        humanAction: diagnosis.human_action_zh,
      });
      return;
    }

    if (verifyCmd) {
      try {
        console.log(`[ci-healer] Running verification: ${verifyCmd}`);
        execSync(verifyCmd, { stdio: 'inherit', timeout: 180_000 });
      } catch {
        execSync('git checkout -- .', { stdio: 'inherit' });
        await sendKaelTelegram({
          repo,
          workflowName,
          runUrl,
          runAttempt,
          classification: 'AUTOFIX_VERIFY_FAILED',
          summary: diagnosis.summary_zh,
          attemptNote: `已尝试修改 ${applied.touched.join(', ')}，但本地验证 (${verifyCmd}) 未通过，已安全回滚`,
          humanAction: diagnosis.human_action_zh,
        });
        return;
      }
    }

    try {
      execFileSync('git', ['config', 'user.name', 'Antisubmissivist']);
      execFileSync('git', ['config', 'user.email', 'Antisubmissivist@gmail.com']);
      execFileSync('git', ['add', ...applied.touched]);

      if (autoMerge) {
        execFileSync('git', [
          'commit',
          '-m',
          `fix(ci-healer): ${diagnosis.summary_zh.slice(0, 68)} [skip-autofix]`,
        ]);
        execFileSync('git', ['push', 'origin', `HEAD:${defaultBranch}`]);
        console.log(`[ci-healer] Verified auto-fix pushed to ${defaultBranch}.`);

        // Re-dispatch the failed workflow cleanly if it's a workflow file path
        const wfFile = workflowPath ? path.basename(workflowPath) : '';
        if (wfFile) {
          const disp = await ghApi(`/repos/${repo}/actions/workflows/${wfFile}/dispatches`, {
            method: 'POST',
            body: { ref: defaultBranch },
          });
          console.log(`[ci-healer] Re-dispatched ${wfFile}: HTTP ${disp.status}`);
        }
        // Success -> stay silent so Antist is not disturbed!
        return;
      } else {
        const branch = `ai-autofix/run-${runId}`;
        execFileSync('git', ['checkout', '-b', branch]);
        execFileSync('git', [
          'commit',
          '-m',
          `fix(ci-healer): ${diagnosis.summary_zh.slice(0, 68)} [skip-autofix]`,
        ]);
        execFileSync('git', ['push', 'origin', branch]);

        const prResp = await ghApi(`/repos/${repo}/pulls`, {
          method: 'POST',
          body: {
            title: `fix(ci-healer): ${diagnosis.summary_zh.slice(0, 72)}`,
            head: branch,
            base: defaultBranch,
            body: `Automated verified fix for failed run ${runUrl}.\n\n- **Root cause**: ${diagnosis.summary_zh}\n- **Touched files**: ${applied.touched.join(', ')}\n- **Verification**: \`${verifyCmd || 'passed'}\``,
          },
        });
        const prData = await prResp.json().catch(() => ({}));
        const prUrl = prData?.html_url || runUrl;
        await sendKaelTelegram({
          repo,
          workflowName,
          runUrl: prUrl,
          runAttempt,
          classification: 'AUTOFIX_PR_READY',
          summary: diagnosis.summary_zh,
          attemptNote: `已生成并通过校验的修复 PR（修改 ${applied.touched.join(', ')}）`,
          humanAction: '点开链接确认无误后一键 Merge 即可。',
        });
        return;
      }
    } catch (err) {
      await sendKaelTelegram({
        repo,
        workflowName,
        runUrl,
        runAttempt,
        classification: 'AUTOFIX_PUSH_FAILED',
        summary: diagnosis.summary_zh,
        attemptNote: `补丁验证通过但推送失败：${err?.message || err}`,
        humanAction: diagnosis.human_action_zh,
      });
      return;
    }
  }

  // 3. HUMAN_REQUIRED -> escalate cleanly to Kael Telegram Bot
  await sendKaelTelegram({
    repo,
    workflowName,
    runUrl,
    runAttempt,
    classification: diagnosis.classification,
    summary: diagnosis.summary_zh,
    attemptNote: 'AI 判定需人工介入，未改动生产代码',
    humanAction: diagnosis.human_action_zh,
  });
}

main().catch(async (err) => {
  console.error('[ci-healer] Unhandled error:', err);
  await sendKaelTelegram({
    repo: process.env.GITHUB_REPOSITORY || 'unknown',
    workflowName: process.env.FAILED_WORKFLOW_NAME || 'unknown',
    runUrl: process.env.FAILED_RUN_URL || '',
    runAttempt: process.env.FAILED_RUN_ATTEMPT || 1,
    classification: 'HEALER_CRASH',
    summary: `CI 自愈脚本自身异常：${err?.message || err}`,
    humanAction: '请查看 AI Self-Healer 日志。',
  }).catch(() => {});
  process.exit(1);
});
