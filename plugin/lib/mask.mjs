import { redact } from '../../bin/infra/secrets.mjs';

const SHORT_SECRET = /\b(password|passwd|secret|token|api[_-]?key)(["']?\s*[:=]\s*["']?)(?!\[redacted\])[^\s"'<>]+/gi;

/** @param {unknown} text */
export const mask = text => redact(String(text ?? '')).replace(SHORT_SECRET, '$1$2[redacted]');
