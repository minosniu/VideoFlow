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
const raw = execFileSync(cli, ['issue', 'comment', 'list', issueId, '--full', '--compact', '--output', 'json'], {
  encoding: 'utf8',
});
const comments = JSON.parse(raw);
const comment = comments.find((c) => c.id === commentId);
if (!comment) {
  console.error(`BLOCKED APPROVAL_COMMENT_NOT_FOUND: ${commentId}`);
  process.exit(28);
}
if (comment.deleted_at) {
  console.error(`BLOCKED APPROVAL_COMMENT_DELETED: ${commentId}`);
  process.exit(28);
}
if (typeof comment.revision === 'number' && comment.revision > 1) {
  console.error(`BLOCKED APPROVAL_COMMENT_EDITED: ${commentId} revision=${comment.revision}`);
  process.exit(28);
}
if (comment.author_type !== 'member') {
  console.error(`BLOCKED APPROVAL_NON_MEMBER_AUTHOR: ${String(comment.author_type)}`);
  process.exit(28);
}
const authorized = authorizedRaw.split(',').map((s) => s.trim()).filter(Boolean);
if (!authorized.includes(comment.author_id)) {
  console.error(`BLOCKED APPROVAL_UNAUTHORIZED_AUTHOR: ${comment.author_id}`);
  process.exit(28);
}
const canonicalOpKey = `${taskId}:${decisionType}:${digest}`;
if (opKey !== canonicalOpKey) {
  console.error(`BLOCKED APPROVAL_OP_KEY_MISMATCH: expected ${canonicalOpKey}, got ${opKey}`);
  process.exit(28);
}
const text = String(comment.content || '').replace(/&nbsp;/gi, ' ').trim();
const escaped = expectedCode.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const exactApproveRe = new RegExp(
  `^(?:(?:\\[@[^\\]]+\\]\\(mention:\\/\\/[^)]+\\)\\s*)|(?:@(?:Mika|VF Archivist|Planner|Auditor|程序猿)\\s+))*(?:批准|同意|通过|approve|approved|confirm)\\s*${escaped}[。!！.]?$`,
  'i',
);
if (!exactApproveRe.test(text)) {
  console.error(`BLOCKED APPROVAL_EXACT_MATCH_REQUIRED: comment must be exact approval for ${expectedCode}`);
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
