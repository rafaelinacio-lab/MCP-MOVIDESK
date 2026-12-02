// Utilitários puros (sem config/env) para formatar respostas.

/** Remove HTML das descrições de ação e normaliza espaços. */
export function stripHtml(s) {
  if (s == null) return s;
  return String(s)
    .replace(/<(br|\/p|\/div|\/li|\/tr)\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Mascara credenciais em texto livre (analistas costumam colar senhas nas ações).
 *  a) palavra-chave + separador (":", "=", "é"):  "senha: X", "pw = X", "senha é X"
 *  b) "senha X" quando X parece senha (tem dígito ou símbolo): evita mascarar "senha no primeiro acesso"
 */
const SECRET_KEY = '(senha|password|passwd|pwd|pw|token|secret|segredo)';
const RE_SEP = new RegExp(`\\b${SECRET_KEY}\\b(\\s*(?:(?:é|eh)\\s*[:=]?|[:=])\\s*)([^\\s,;]+)`, 'gi');
const RE_LOOKS = new RegExp(`\\b${SECRET_KEY}\\b(\\s+)([^\\s,;]*[0-9@#$%&*!][^\\s,;]*)`, 'gi');
export function maskSecrets(s) {
  if (s == null) return s;
  return String(s).replace(RE_SEP, '$1$2[***]').replace(RE_LOOKS, '$1$2[***]');
}

export function clip(s, max) {
  if (s == null || !max || String(s).length <= max) return s;
  return `${String(s).slice(0, max)}… [+${String(s).length - max} chars]`;
}

const csvCell = (v) => {
  if (v == null) return '';
  const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** CSV compacto (≈3x menos tokens que JSON em listas grandes). */
export function toCsv(rows, columns) {
  const cols = columns || (rows[0] ? Object.keys(rows[0]) : []);
  return [cols.join(','), ...rows.map((r) => cols.map((c) => csvCell(r[c])).join(','))].join('\n');
}

/**
 * Envelope padrão de listas paginadas.
 * @param {object[]} rows linhas já limitadas a `limit`
 * @param {number|null} total total real (quando conhecido)
 */
export function paged({ rows, total = null, offset = 0, limit, format = 'json', columns }) {
  const end = offset + rows.length;
  const hasMore = total != null ? end < total : rows.length === limit;
  const out = {
    total,
    returned: rows.length,
    offset,
    next_offset: hasMore ? end : null,
  };
  if (format === 'csv') out.csv = toCsv(rows, columns);
  else out.rows = rows;
  return out;
}
