/** @type {[string, RegExp][]} */
export const SECRET_PATTERNS = [
  ['aws key', /\bAKIA[0-9A-Z]{16}\b/], ['github token', /\b(gh[pousr]_[A-Za-z0-9]{36,}|github_pat_\w{20,})/],
  ['api key sk-', /\bsk-[A-Za-z0-9_-]{20,}/], ['slack token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/], ['jwt', /\beyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{10,}/],
  ['gcp api key', /\bAIza[\w-]{35}/], ['stripe key', /\b[sr]k_live_[A-Za-z0-9]{20,}/], ['npm token', /\bnpm_[A-Za-z0-9]{36}\b/],
  ['url credentials', /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@<>${}]*:[^\s@/<>${}]{3,}@/i], ['bearer token', /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/],
  ['assignment', /\b(api[_-]?key|secret|password|passwd|token)\b["']?\s*[:=]\s*["']?(?![$<{]|process\.env)(?![^\s"'<>]*[()])(?![A-Za-z_$]+\??(?:\.[A-Za-z_$]+)+(?![\w$]))[^\s"'<>]{12,}/i],
  ['env assignment', /\b[A-Z0-9_]*(PASSWORD|SECRET|TOKEN|KEY)=["']?(?![$<{]|process\.env|\d+(?![^\s"'<>]))(?![^\s"'<>]*[()])(?![A-Za-z_$]+\??(?:\.[A-Za-z_$]+)+(?![\w$]))[^\s"'<>]{4,}/],
];

/** @param {string} rel */
export const scanExempt = rel => /\.html$/i.test(rel) && /^(work\/[^/]+\/)?docs\//.test(rel);

/**
 * Every (line, pattern) match, line-major in pattern order.
 * @param {string} text
 * @returns {{ line: number, name: string }[]}
 */
export const secretHits = text => text.split('\n').flatMap((l, i) => SECRET_PATTERNS.filter(([, re]) => re.test(l)).map(([name]) => ({ line: i + 1, name })));

/** @param {string} t */
export const redact = t => SECRET_PATTERNS.reduce((x, [, re]) => x.replace(new RegExp(re.source, re.flags.replace('g', '') + 'g'), '[redacted]'), t);
