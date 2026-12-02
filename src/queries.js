// Construtores de SQL parametrizado. Puros (sem config/env) para serem testáveis.
// Todo valor do usuário vai em parâmetro ($n); só identificadores de allowlists entram no texto do SQL.

export const OPEN_STATUS = ['New', 'InAttendance', 'Stopped'];
export const BASE_STATUS = ['New', 'InAttendance', 'Stopped', 'Canceled', 'Resolved', 'Closed'];

const TZ = 'America/Sao_Paulo';

/** Escapa %, _ e \ para uso em ILIKE '%…%'. */
export const likeParam = (s) => `%${String(s).trim().replace(/[\\%_]/g, '\\$&')}%`;

export class Where {
  constructor() {
    this.parts = [];
    this.params = [];
  }
  /** `sql` usa `?` como marcador do valor. */
  add(sql, value) {
    this.params.push(value);
    this.parts.push(sql.replaceAll('?', `$${this.params.length}`));
    return this;
  }
  raw(sql) {
    this.parts.push(sql);
    return this;
  }
  /** Cada termo (separado por espaço) precisa aparecer em `column` (AND). */
  terms(column, text, max = 6) {
    for (const t of String(text || '').split(/\s+/).filter(Boolean).slice(0, max)) {
      this.add(`${column} ILIKE ?`, likeParam(t));
    }
    return this;
  }
  get sql() {
    return this.parts.length ? `WHERE ${this.parts.join(' AND ')}` : '';
  }
}

const TICKET_DATE_COL = {
  criado: 'criado_dia',
  resolvido: 'resolvido_dia',
  atualizado: `(ultima_interacao AT TIME ZONE '${TZ}')::date`,
};

const TICKET_ORDER = {
  criado_desc: 'criado_em DESC',
  criado_asc: 'criado_em ASC',
  atualizado_desc: 'ultima_interacao DESC NULLS LAST',
  resolvido_desc: 'resolvido_em DESC NULLS LAST',
};
export const TICKET_ORDER_KEYS = Object.keys(TICKET_ORDER);
export const TICKET_DATE_KEYS = Object.keys(TICKET_DATE_COL);

export const TICKET_LIST_COLUMNS = [
  'ticket_id', 'assunto', 'status_movidesk', 'base_status', 'classificacao', 'equipe', 'responsavel',
  'organizacao', 'servico', 'urgencia', 'criado_em', 'resolvido_em', 'ultima_interacao',
];

/** Filtros comuns de gold_hub.fato_ticket. */
export function ticketWhere(f = {}) {
  const w = new Where();
  const col = TICKET_DATE_COL[f.date_field || 'criado'];
  if (!col) throw new Error(`date_field inválido: ${f.date_field}`);
  if (f.from) w.add(`${col} >= ?::date`, f.from);
  if (f.to) w.add(`${col} <= ?::date`, f.to); // `to` inclusivo
  if (f.ticket_ids?.length) w.add('ticket_id = ANY(?::bigint[])', f.ticket_ids);
  if (f.base_status?.length) w.add('base_status = ANY(?::text[])', f.base_status);
  if (f.only_open === true) w.raw('is_aberto');
  if (f.only_open === false) w.raw('NOT is_aberto');
  if (f.text) w.terms('assunto', f.text);
  if (f.equipe) w.add('equipe ILIKE ?', likeParam(f.equipe));
  if (f.responsavel) w.add('responsavel ILIKE ?', likeParam(f.responsavel));
  if (f.organizacao) w.add('organizacao ILIKE ?', likeParam(f.organizacao));
  if (f.cliente) w.add('cliente_nome ILIKE ?', likeParam(f.cliente));
  if (f.servico) w.add('servico ILIKE ?', likeParam(f.servico));
  if (f.classificacao) w.add('lower(classificacao) = lower(?)', f.classificacao);
  if (f.urgencia) w.add('lower(urgencia) = lower(?)', f.urgencia);
  return w;
}

export function searchTicketsSql(f, { limit, offset, countOnly = false }) {
  const w = ticketWhere(f);
  if (countOnly) {
    return {
      sql: `SELECT count(*)::int AS total,
                   count(*) FILTER (WHERE is_aberto)::int AS ainda_abertos
              FROM gold_hub.fato_ticket ${w.sql}`,
      params: w.params,
    };
  }
  const order = TICKET_ORDER[f.order || 'criado_desc'];
  if (!order) throw new Error(`order inválido: ${f.order}`);
  const p = [...w.params, limit, offset];
  return {
    sql: `SELECT ${TICKET_LIST_COLUMNS.join(', ')}, count(*) OVER ()::int AS _total
            FROM gold_hub.fato_ticket ${w.sql}
           ORDER BY ${order}, ticket_id DESC
           LIMIT $${p.length - 1} OFFSET $${p.length}`,
    params: p,
  };
}

/** Busca em texto de ações (silver.ticket_acao). Exige janela de datas para caber no timeout. */
export function searchActionsSql(f, { limit, offset }) {
  const w = new Where();
  w.add('a.criado_em >= ?::date', f.from);
  w.add("a.criado_em < (?::date + 1)", f.to);
  w.terms('a.descricao', f.text);
  if (f.only_public) w.raw('a.is_public');
  if (f.ticket_id) w.add('a.ticket_id = ?', f.ticket_id);
  const first = String(f.text).trim().split(/\s+/)[0] || '';
  const p = [...w.params, first, limit, offset];
  const n = p.length;
  return {
    sql: `SELECT a.ticket_id, a.acao_id, a.criado_em, a.criado_por_nome, a.is_public,
                 substring(a.descricao FROM greatest(position(lower($${n - 2}) IN lower(a.descricao)) - 80, 1) FOR 260) AS trecho
            FROM silver.ticket_acao a ${w.sql}
           ORDER BY a.criado_em DESC, a.acao_id DESC
           LIMIT $${n - 1} OFFSET $${n}`,
    params: p,
  };
}

export function workloadSql(f, { limit }) {
  const group = { responsavel: 'responsavel', equipe: 'equipe' }[f.group_by || 'responsavel'];
  if (!group) throw new Error(`group_by inválido: ${f.group_by}`);
  const params = [f.from, f.to]; // $1 = from, $2 = to (inclusivos)
  const per = (c) => `${c} BETWEEN $1::date AND $2::date`;
  const conds = [`${group} IS NOT NULL`, `(is_aberto OR ${per('criado_dia')} OR ${per('resolvido_dia')})`];
  for (const k of ['equipe', 'responsavel']) {
    if (f[k]) {
      params.push(likeParam(f[k]));
      conds.push(`${k} ILIKE $${params.length}`);
    }
  }
  params.push(limit);
  return {
    sql: `SELECT ${group} AS grupo,
                 count(*) FILTER (WHERE is_aberto)::int AS abertos,
                 min(criado_em) FILTER (WHERE is_aberto) AS aberto_mais_antigo,
                 count(*) FILTER (WHERE ${per('criado_dia')})::int AS criados_periodo,
                 count(*) FILTER (WHERE ${per('resolvido_dia')})::int AS resolvidos_periodo,
                 round(100.0 * count(*) FILTER (WHERE ${per('resolvido_dia')} AND conta_no_sla AND sla_dentro)
                       / NULLIF(count(*) FILTER (WHERE ${per('resolvido_dia')} AND conta_no_sla AND sla_dentro IS NOT NULL), 0), 1) AS sla_dentro_pct,
                 round(avg(nota_satisfacao) FILTER (WHERE ${per('resolvido_dia')}), 2) AS nota_media
            FROM gold_hub.fato_ticket
           WHERE ${conds.join(' AND ')}
           GROUP BY 1
           ORDER BY abertos DESC, criados_periodo DESC
           LIMIT $${params.length}`,
    params,
  };
}
