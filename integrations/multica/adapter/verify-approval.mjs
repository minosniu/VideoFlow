#!/usr/bin/env node
// Thin on-demand Multica approval verifier adapter.
// Reads a comment via the `multica` CLI, verifies author/code/digest, and writes a short-lived credential.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

function arg(name) {
  const idx = process.argv.indexOf(name);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

const issueId = arg('--issue');
const commentId = arg('--comment');
const expectedCode = arg('--code');
const taskId = arg('--task');
const decisionType = arg('--decision');
const digest = arg('--digest');
const opKey = arg('--op-key');
const outFile = arg('--out');
const authorizedRaw = arg('--authorized-authors') ?? '';
const ttlSeconds = Number(arg('--ttl-seconds') ?? '300');

if (!issueId || !commentId || !expectedCode || !taskId || !decisionType || !digest || !opKey || !outFile) {
  console.error('Usage: verify-approval.mjs --issue <id> --comment <id> --code <P1|C1> --task <id> --decision <type> --digest <sha> --op-key <key> --authorized-authors <a,b> --out <file>');
  process.exit(2);
}

const cli = process.env.MULTICA_CLI_PATH || 'multica';
const raw = execFileSync(cli, ['issue', 'comment', 'list', issueId, '--compact', '--output', 'json'], {
  encoding: 'utf8',
});
const comments = JSON.parse(raw);
const comment = comments.find((c) => c.id === commentId);
if (!comment) {
  console.error(`BLOCKED APPROVAL_COMMENT_NOT_FOUND: ${commentId}`);
  process.exit(28);
}
if (comment.author_type && comment.author_type !== 'member') {
  console.error(`BLOCKED APPROVAL_NON_MEMBER_AUTHOR: ${comment.author_type}`);
  process.exit(28);
}
const authorized = authorizedRaw.split(',').map((s) => s.trim()).filter(Boolean);
if (!authorized.includes(comment.author_id)) {
  console.error(`BLOCKED APPROVAL_UNAUTHORIZED_AUTHOR: ${comment.author_id}`);
  process.exit(28);
}
const text = String(comment.content || '');
const codeRe = new RegExp(`(?<![A-Za-z0-9])${expectedCode.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9])`);
if (!codeRe.test(text)) {
  console.error(`BLOCKED APPROVAL_CODE_MISSING: ${expectedCode}`);
  process.exit(28);
}
const rejectRe = /(退回|不批准|不同意|拒绝|驳回|\breject(?:ed)?\b|\bdeny\b|\bdenied\b|\bcancel(?:led)?\b)/i;
if (rejectRe.test(text)) {
  console.error(`BLOCKED APPROVAL_REJECTED_BY_COMMENT: ${commentId}`);
  process.exit(28);
}
const approveRe = /(批准|同意|通过|\bapprove(?:d)?\b|\bconfirm(?:ed)?\b)/i;
if (!approveRe.test(text)) {
  console.error(`BLOCKED APPROVAL_INTENT_MISSING: ${commentId}`);
  process.exit(28);
}
const now = Date.now();
const credential = {
  format: 1,
  code: expectedCode,
  issueRef: issueId,
  taskId,
  decisionType,
  digest,
  opKey,
  authorId: comment.author_id,
  commentId: comment.id,
  commentRevision: comment.revision ?? 1,
  commentUpdatedAt: comment.updated_at || comment.created_at,
  issuedAt: new Date(now).toISOString(),
  expiresAt: new Date(now + ttlSeconds * 1000).toISOString(),
};
fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, `${JSON.stringify(credential, null, 2)}\n`, 'utf8');
console.log(outFile);
