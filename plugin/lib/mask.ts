import { redact } from '../../bin/infra/secrets.ts';

const SHORT_SECRET = /\b(password|passwd|secret|token|api[_-]?key)(["']?\s*[:=]\s*["']?)(?!\[redacted\])[^\s"'<>]+/gi;

export const mask = (text: unknown): string => redact(String(text ?? '')).replace(SHORT_SECRET, '$1$2[redacted]');
