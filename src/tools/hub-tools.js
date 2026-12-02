import { z } from 'zod';
import { config } from '../config.js';
import { readOnly } from '../datalake.js';
import { Where, likeParam, searchTicketsSql, searchActionsSql, workloadSql, BASE_STATUS, TICKET_ORDER_KEYS, TICKET_DATE_KEYS } from '../queries.js';
import { paged, stripHtml, clip, maskSecrets } from '../lib/format.js';
import { wrap, READ_ONLY } from './util.js';

const MAX = config.datalake.maxRows;
const has = (schema) => config.datalake.schemas.includes(schema);

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use AAAA-MM-DD');
const limitSchema = (def = 50) => z.number().int().min(1).max(MAX).default(def);
const offsetSchema = z.number().int().min(0).default(0).describe('Linhas a pular; use next_offset da resposta anterior');
const formatSchema = z.enum(['json', 'csv']).default('json').describe('csv = ~3x menos texto em listas grandes');

const rows = async (sql, params = []) => (await readOnly(sql, params)).rows;
const todayBr = () => new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);
const daysAgoBr = (n) => new Date(Date.now() - 3 * 3600e3 - n * 86400e3).toISOString().slice(0, 10);

/** Link para abrir o ticket no Movidesk, se MOVIDESK_TICKET_URL estiver configurado ({id} é substituído). */
const withLink = (r) =>
  config.movidesk.ticketUrl && r.ticket_id != null ? { ...r, link: config.movidesk.ticketUrl.replace('{id}', r.ticket_id) } : r;

const ticketFilters = {
  from: day.optional().describe('Data inicial (inclusiva), AAAA-MM-DD, aplicada ao campo date_field'),
  to: day.optional().describe('Data final (inclusiva), AAAA-MM-DD'),
  date_field: z.enum(TICKET_DATE_KEYS).default('criado').describe('Qual data filtrar: criado | resolvido | atualizado (última interação)'),
  only_open: z.boolean().optional().describe('true = só abertos (New, InAttendance, Stopped); false = só encerrados'),
  base_status: z.array(z.enum(BASE_STATUS)).optional().describe('Filtra por baseStatus'),
  text: z.string().max(200).optional().describe('Palavras que devem aparecer no assunto (todas)'),
  equipe: z.string().max(100).optional().describe('Trecho do nome da equipe'),
  responsavel: z.string().max(100).optional().describe('Trecho do nome do responsável'),
  organizacao: z.string().max(100).optional().describe('Trecho do nome da organização/cliente-empresa'),
  cliente: z.string().max(100).optional().describe('Trecho do nome do solicitante'),
  servico: z.string().max(100).optional().describe('Trecho do serviço'),
  classificacao: z.string().max(100).optional().describe('Classificação do ticket (campo "Classificação de Ticket"), nome exato, ex: "Suporte Técnico"'),
  urgencia: z.string().max(50).optional(),
  ticket_ids: z.array(z.number().int().positive()).max(200).optional(),
};

export function registerHubTools(server) {
  // ---------------------------------------------------------------- tickets (gold_hub)
  if (has('gold_hub')) {
    server.registerTool(
      'datalake_search_tickets',
      {
        title: 'Data Lake: buscar tickets (filtros prontos, paginado)',
        description:
          'Lista tickets do Hub 360 (gold_hub.fato_ticket) com filtros e paginação, sempre com o TOTAL. ' +
          'Use para "tickets abertos/criados em <período>", "tickets da equipe X", "tickets do cliente Y". ' +
          'Datas em horário de Brasília. "Aberto" = baseStatus New/InAttendance/Stopped (only_open=true). ' +
          '"Abertos em novembro" = criados em novembro (from/to com date_field=criado); some only_open=true para os ainda pendentes. ' +
          'count_only=true devolve só total e ainda_abertos. Para listas grandes use format=csv e siga next_offset. ' +
          'Dados vêm do ETL (veja datalake_status), não são tempo real; para um ticket específico em tempo real use movidesk_get_ticket.',
        inputSchema: {
          ...ticketFilters,
          order: z.enum(TICKET_ORDER_KEYS).default('criado_desc'),
          limit: limitSchema(50),
          offset: offsetSchema,
          count_only: z.boolean().default(false),
          format: formatSchema,
        },
        annotations: READ_ONLY,
      },
      wrap(async (args) => {
        const { limit, offset, count_only, format } = args;
        if (count_only) {
          const { sql, params } = searchTicketsSql(args, { countOnly: true });
          return (await rows(sql, params))[0];
        }
        const { sql, params } = searchTicketsSql(args, { limit, offset });
        const list = await rows(sql, params);
        const total = list.length ? list[0]._total : offset === 0 ? 0 : null;
        const clean = list.map(({ _total, ...r }) => withLink(r));
        return paged({ rows: clean, total, offset, limit, format });
      }),
    );

    server.registerTool(
      'datalake_workload',
      {
        title: 'Data Lake: carga por responsável ou equipe',
        description:
          'Resumo por responsável (ou por equipe): tickets abertos agora, o aberto mais antigo, criados e resolvidos no período, ' +
          '% de SLA dentro (só tickets que contam no SLA; vem null em equipes internas que não contam) e nota média de satisfação. from/to obrigatórios (inclusivos).',
        inputSchema: {
          from: day,
          to: day,
          group_by: z.enum(['responsavel', 'equipe']).default('responsavel'),
          equipe: z.string().max(100).optional().describe('Restringe a uma equipe (trecho do nome)'),
          responsavel: z.string().max(100).optional().describe('Restringe a um responsável (trecho do nome)'),
          limit: limitSchema(50),
        },
        annotations: READ_ONLY,
      },
      wrap(async (args) => {
        const { sql, params } = workloadSql(args, { limit: args.limit });
        return { periodo: { from: args.from, to: args.to }, rows: await rows(sql, params) };
      }),
    );

    if (has('gold_hub')) {
      server.registerTool(
        'datalake_ouvidoria',
        {
          title: 'Data Lake: manifestações da Ouvidoria',
          description:
            'Lista manifestações da Ouvidoria (gold_hub.fato_ouvidoria) com filtros e paginação. ' +
            'Datas (from/to) aplicam-se à criação, em horário de Brasília.',
          inputSchema: {
            from: day.optional(),
            to: day.optional(),
            tipo: z.string().max(100).optional().describe('Tipo de manifesto (trecho)'),
            procedente: z.string().max(50).optional().describe('Manifesto procedente (ex: Sim/Não)'),
            direcionado_a: z.string().max(100).optional(),
            organizacao: z.string().max(100).optional(),
            text: z.string().max(200).optional().describe('Palavras do assunto da ouvidoria'),
            only_open: z.boolean().optional(),
            limit: limitSchema(50),
            offset: offsetSchema,
            format: formatSchema,
          },
          annotations: READ_ONLY,
        },
        wrap(async ({ from, to, tipo, procedente, direcionado_a, organizacao, text, only_open, limit, offset, format }) => {
          const w = new Where();
          if (from) w.add("(criado_em AT TIME ZONE 'America/Sao_Paulo')::date >= ?::date", from);
          if (to) w.add("(criado_em AT TIME ZONE 'America/Sao_Paulo')::date <= ?::date", to);
          if (tipo) w.add('tipo ILIKE ?', likeParam(tipo));
          if (procedente) w.add('manifesto_procedente ILIKE ?', likeParam(procedente));
          if (direcionado_a) w.add('manifesto_direcionado_a ILIKE ?', likeParam(direcionado_a));
          if (organizacao) w.add('organizacao ILIKE ?', likeParam(organizacao));
          if (text) w.terms('assunto_ouvidoria', text);
          if (only_open === true) w.add('base_status = ANY(?::text[])', ['New', 'InAttendance', 'Stopped']);
          if (only_open === false) w.add('NOT (base_status = ANY(?::text[]))', ['New', 'InAttendance', 'Stopped']);
          const p = [...w.params, limit, offset];
          const list = await rows(
            `SELECT ticket_id, organizacao, assunto_ouvidoria, tipo, manifesto_procedente, manifesto_direcionado_a,
                    criado_em, status_movidesk, base_status, resolvido_em, responsavel, servico, equipe, sla_solucao,
                    count(*) OVER ()::int AS _total
               FROM gold_hub.fato_ouvidoria ${w.sql}
              ORDER BY criado_em DESC, ticket_id DESC
              LIMIT $${p.length - 1} OFFSET $${p.length}`,
            p,
          );
          const total = list.length ? list[0]._total : offset === 0 ? 0 : null;
          return paged({ rows: list.map(({ _total, ...r }) => withLink(r)), total, offset, limit, format });
        }),
      );
    }
  }

  // ---------------------------------------------------------------- histórico e ações (silver)
  if (has('silver')) {
    server.registerTool(
      'datalake_ticket_actions',
      {
        title: 'Data Lake: ações (texto) de um ticket',
        description:
          'Texto das ações de um ticket (silver.ticket_acao), em ordem cronológica, paginado. HTML é removido e cada ação é cortada em max_chars. ' +
          'Credenciais coladas no texto (senha/pw/token) são mascaradas como [***]. only_public=true mostra só o que o cliente vê. Dados do ETL; para o estado em tempo real use movidesk_get_ticket.',
        inputSchema: {
          ticket_id: z.number().int().positive(),
          only_public: z.boolean().default(false),
          order: z.enum(['asc', 'desc']).default('asc'),
          max_chars: z.number().int().min(100).max(20000).default(1500).describe('Máximo de caracteres por ação'),
          limit: limitSchema(30),
          offset: offsetSchema,
        },
        annotations: READ_ONLY,
      },
      wrap(async ({ ticket_id, only_public, order, max_chars, limit, offset }) => {
        const dir = order === 'desc' ? 'DESC' : 'ASC';
        const list = await rows(
          `SELECT acao_id, tipo, origem, status, descricao, criado_em, criado_por_nome, criado_por_profile_type, is_public,
                  count(*) OVER ()::int AS _total
             FROM silver.ticket_acao
            WHERE ticket_id = $1 AND ($2::boolean IS NOT TRUE OR is_public)
            ORDER BY criado_em ${dir}, acao_id ${dir}
            LIMIT $3 OFFSET $4`,
          [ticket_id, only_public, limit, offset],
        );
        const total = list.length ? list[0]._total : offset === 0 ? 0 : null;
        const acoes = list.map(({ _total, descricao, ...r }) => ({ ...r, descricao: clip(maskSecrets(stripHtml(descricao)), max_chars) }));
        return { ticket_id, ...paged({ rows: acoes, total, offset, limit }) };
      }),
    );

    server.registerTool(
      'datalake_ticket_timeline',
      {
        title: 'Data Lake: linha do tempo de um ticket',
        description:
          'Eventos de um ticket em ordem cronológica: mudanças de status (com justificativa e tempo de permanência), ' +
          'trocas de equipe (de → para) e passagens por equipe dona (tempo útil em horas). Use para "por onde esse ticket passou" e "quanto ficou parado".',
        inputSchema: { ticket_id: z.number().int().positive() },
        annotations: READ_ONLY,
      },
      wrap(async ({ ticket_id }) => {
        const eventos = await rows(
          `SELECT em, tipo, de, para, detalhe, por, permanencia_h FROM (
             SELECT alterado_em AS em, 'status'::text AS tipo, NULL::text AS de, status AS para,
                    justificativa AS detalhe, alterado_por AS por,
                    round(permanencia_segundos / 3600.0, 2) AS permanencia_h
               FROM silver.ticket_status_historico WHERE ticket_id = $1
             UNION ALL
             SELECT trocado_em, 'equipe', de_equipe, para_equipe, NULL, NULL, NULL::numeric
               FROM silver.ticket_equipe_historico WHERE ticket_id = $1
             UNION ALL
             SELECT alterado_em, 'equipe_dona', NULL, owner_team, NULL, NULL,
                    round(permanencia_tempo_util_segundos / 3600.0, 2)
               FROM silver.ticket_owner_historico WHERE ticket_id = $1
           ) e ORDER BY em, tipo`,
          [ticket_id],
        );
        if (!eventos.length) throw new Error(`Sem histórico para o ticket ${ticket_id} no Data Lake.`);
        const resumo = has('gold_hub')
          ? (
              await rows(
                `SELECT assunto, status_movidesk, base_status, classificacao, equipe, responsavel, organizacao, urgencia,
                        criado_em, resolvido_em, fechado_em, reaberto_em, sla_solucao, sla_dentro, acoes_total, nota_satisfacao
                   FROM gold_hub.fato_ticket WHERE ticket_id = $1`,
                [ticket_id],
              )
            )[0] ?? null
          : null;
        return { ticket_id, resumo: resumo && withLink({ ticket_id, ...resumo }), total_eventos: eventos.length, eventos };
      }),
    );

    server.registerTool(
      'datalake_search_text',
      {
        title: 'Data Lake: busca de texto (assunto ou ações)',
        description:
          'Busca palavras (todas devem aparecer) no ASSUNTO dos tickets (scope=assunto, usa os mesmos filtros de datalake_search_tickets) ' +
          'ou no TEXTO DAS AÇÕES (scope=acoes), devolvendo um trecho em volta da primeira palavra. ' +
          'Em scope=acoes a janela from/to é obrigatória (padrão: últimos 30 dias) para caber no timeout; janelas grandes podem estourar 15s, então reduza o período. ' +
          'Use para "já tivemos chamado parecido?" e "quem falou de X".',
        inputSchema: {
          text: z.string().min(3).max(200),
          scope: z.enum(['assunto', 'acoes']).default('assunto'),
          from: day.optional(),
          to: day.optional(),
          only_public: z.boolean().default(false).describe('scope=acoes: só ações públicas'),
          ticket_id: z.number().int().positive().optional().describe('scope=acoes: restringe a um ticket'),
          limit: limitSchema(30),
          offset: offsetSchema,
          format: formatSchema,
        },
        annotations: READ_ONLY,
      },
      wrap(async ({ text, scope, from, to, only_public, ticket_id, limit, offset, format }) => {
        if (scope === 'assunto') {
          if (!has('gold_hub')) throw new Error('scope=assunto requer o schema gold_hub.');
          const { sql, params } = searchTicketsSql({ text, from, to }, { limit, offset });
          const list = await rows(sql, params);
          const total = list.length ? list[0]._total : offset === 0 ? 0 : null;
          return paged({ rows: list.map(({ _total, ...r }) => withLink(r)), total, offset, limit, format });
        }
        const f = { text, from: from || daysAgoBr(30), to: to || todayBr(), only_public, ticket_id };
        const { sql, params } = searchActionsSql(f, { limit, offset });
        const list = await rows(sql, params);
        const seguros = list.map((r) => withLink({ ...r, trecho: maskSecrets(stripHtml(r.trecho)) }));
        return { janela: { from: f.from, to: f.to }, ...paged({ rows: seguros, total: null, offset, limit, format }) };
      }),
    );

    server.registerTool(
      'datalake_custom_fields',
      {
        title: 'Data Lake: dicionário de campos personalizados',
        description:
          'Lista os campos personalizados do Movidesk conhecidos pelo Data Lake (nome de negócio → id e coluna SQL). ' +
          'Use para traduzir colunas cf_* e achar o campo certo antes de consultar. sensivel=true marca campos com dado pessoal.',
        inputSchema: {
          name_like: z.string().max(60).optional().describe('Trecho do nome do campo'),
          include_inactive: z.boolean().default(false),
          limit: limitSchema(100),
        },
        annotations: READ_ONLY,
      },
      wrap(async ({ name_like, include_inactive, limit }) => {
        const w = new Where();
        if (!include_inactive) w.raw('ativo');
        if (name_like) w.add('nome_campo ILIKE ?', likeParam(name_like));
        const p = [...w.params, limit];
        return rows(
          `SELECT custom_field_id, nome_campo, coluna_sql, tipo_valor, multivalorado, sensivel, ativo, ultimo_visto_em
             FROM silver.dim_campo_customizado ${w.sql} ORDER BY nome_campo LIMIT $${p.length}`,
          p,
        );
      }),
    );
  }

  // ---------------------------------------------------------------- Jira
  if (has('jira_gold')) {
    server.registerTool(
      'datalake_jira_issues',
      {
        title: 'Data Lake: issues do Jira (e vínculo com tickets)',
        description:
          'Consulta issues do Jira (jira_gold.fato_issue). ticket_id devolve as issues ligadas àquele ticket do Movidesk; ' +
          'chave devolve uma issue (inclui o ticket_movidesk de origem). Também filtra por projeto, status, squad, responsável e texto do resumo.',
        inputSchema: {
          ticket_id: z.number().int().positive().optional().describe('Número do ticket no Movidesk'),
          chave: z.string().regex(/^[A-Za-z][A-Za-z0-9]+-\d+$/).optional().describe('Chave da issue, ex: SIL-518'),
          projeto: z.string().max(50).optional(),
          status: z.string().max(100).optional().describe('Trecho do status'),
          status_categoria: z.string().max(50).optional().describe('Categoria do status (ex: To Do, In Progress, Done)'),
          squad: z.string().max(100).optional(),
          responsavel: z.string().max(100).optional(),
          text: z.string().max(200).optional().describe('Palavras do resumo'),
          limit: limitSchema(30),
          offset: offsetSchema,
          format: formatSchema,
        },
        annotations: READ_ONLY,
      },
      wrap(async ({ ticket_id, chave, projeto, status, status_categoria, squad, responsavel, text, limit, offset, format }) => {
        const w = new Where();
        if (ticket_id) w.add("ticket_movidesk ~ ('(^|[^0-9])' || ? || '([^0-9]|$)')", String(ticket_id));
        if (chave) w.add('upper(chave) = upper(?)', chave);
        if (projeto) w.add('upper(projeto) = upper(?)', projeto);
        if (status) w.add('status ILIKE ?', likeParam(status));
        if (status_categoria) w.add('lower(status_categoria) = lower(?)', status_categoria);
        if (squad) w.add('squad ILIKE ?', likeParam(squad));
        if (responsavel) w.add('responsavel ILIKE ?', likeParam(responsavel));
        if (text) w.terms('resumo', text);
        const p = [...w.params, limit, offset];
        const list = await rows(
          `SELECT chave, projeto, tipo, status, status_categoria, prioridade, resumo, responsavel, squad, produto, modulo,
                  sprint_atual, criado_em, resolvido_em, prazo_entrega, previsao_liberacao, data_entrega, versao_entrega,
                  ticket_movidesk, pai_chave, count(*) OVER ()::int AS _total
             FROM jira_gold.fato_issue ${w.sql}
            ORDER BY criado_em DESC NULLS LAST, chave DESC
            LIMIT $${p.length - 1} OFFSET $${p.length}`,
          p,
        );
        const total = list.length ? list[0]._total : offset === 0 ? 0 : null;
        return paged({ rows: list.map(({ _total, ...r }) => r), total, offset, limit, format });
      }),
    );
  }

  // ---------------------------------------------------------------- incidentes e GMUD (public)
  if (has('public')) {
    server.registerTool(
      'datalake_incidents',
      {
        title: 'Data Lake: incidentes',
        description:
          'Lista incidentes (public.incidente) com filtros; com id devolve o detalhe completo (descrição, causa, contorno, resolução, problema). ' +
          'prioridade/impacto/urgência são números (menor = mais crítico, conforme a escala do cadastro).',
        inputSchema: {
          id: z.number().int().positive().optional().describe('Se informado, devolve só este incidente, completo'),
          status: z.string().max(50).optional(),
          grave: z.boolean().optional(),
          from: day.optional().describe('Aberto a partir de'),
          to: day.optional().describe('Aberto até'),
          text: z.string().max(200).optional().describe('Palavras do título'),
          limit: limitSchema(30),
          offset: offsetSchema,
        },
        annotations: READ_ONLY,
      },
      wrap(async ({ id, status, grave, from, to, text, limit, offset }) => {
        if (id) {
          const r = (await rows('SELECT * FROM public.incidente WHERE id = $1', [id]))[0];
          if (!r) throw new Error(`Incidente ${id} não encontrado.`);
          return r;
        }
        const w = new Where();
        if (status) w.add('lower(status) = lower(?)', status);
        if (grave !== undefined) w.add('grave = ?', grave);
        if (from) w.add("(aberto_em AT TIME ZONE 'America/Sao_Paulo')::date >= ?::date", from);
        if (to) w.add("(aberto_em AT TIME ZONE 'America/Sao_Paulo')::date <= ?::date", to);
        if (text) w.terms('titulo', text);
        const p = [...w.params, limit, offset];
        const list = await rows(
          `SELECT id, titulo, servico, status, grave, impacto, urgencia, prioridade, aberto_em, reconhecido_em,
                  mitigado_em, resolvido_em, fechado_em, problema_ref, count(*) OVER ()::int AS _total
             FROM public.incidente ${w.sql}
            ORDER BY aberto_em DESC, id DESC LIMIT $${p.length - 1} OFFSET $${p.length}`,
          p,
        );
        const total = list.length ? list[0]._total : offset === 0 ? 0 : null;
        return paged({ rows: list.map(({ _total, ...r }) => r), total, offset, limit });
      }),
    );

    server.registerTool(
      'datalake_gmuds',
      {
        title: 'Data Lake: GMUD (gestão de mudanças)',
        description:
          'Lista GMUDs (public.gmud) com filtros; com id devolve o detalhe completo (descrição, motivo, planos de implantação, testes e rollback, vínculos).',
        inputSchema: {
          id: z.number().int().positive().optional().describe('Se informado, devolve só esta GMUD, completa'),
          status: z.string().max(50).optional(),
          tipo: z.string().max(50).optional(),
          risco: z.string().max(50).optional(),
          from: day.optional().describe('Janela de implantação a partir de'),
          to: day.optional().describe('Janela de implantação até'),
          text: z.string().max(200).optional().describe('Palavras do título'),
          limit: limitSchema(30),
          offset: offsetSchema,
        },
        annotations: READ_ONLY,
      },
      wrap(async ({ id, status, tipo, risco, from, to, text, limit, offset }) => {
        if (id) {
          const r = (await rows('SELECT * FROM public.gmud WHERE id = $1', [id]))[0];
          if (!r) throw new Error(`GMUD ${id} não encontrada.`);
          return r;
        }
        const w = new Where();
        if (status) w.add('lower(status) = lower(?)', status);
        if (tipo) w.add('lower(tipo) = lower(?)', tipo);
        if (risco) w.add('lower(risco) = lower(?)', risco);
        if (from) w.add("(janela_inicio AT TIME ZONE 'America/Sao_Paulo')::date >= ?::date", from);
        if (to) w.add("(janela_inicio AT TIME ZONE 'America/Sao_Paulo')::date <= ?::date", to);
        if (text) w.terms('titulo', text);
        const p = [...w.params, limit, offset];
        const list = await rows(
          `SELECT id, titulo, tipo, risco, status, sistemas, versao_tipo, versao_alvo, janela_inicio, janela_fim,
                  solicitante_nome, responsavel_nome, criada_em, implantada_em, implantada_por, count(*) OVER ()::int AS _total
             FROM public.gmud ${w.sql}
            ORDER BY janela_inicio DESC NULLS LAST, id DESC LIMIT $${p.length - 1} OFFSET $${p.length}`,
          p,
        );
        const total = list.length ? list[0]._total : offset === 0 ? 0 : null;
        return paged({ rows: list.map(({ _total, ...r }) => r), total, offset, limit });
      }),
    );
  }

  // ---------------------------------------------------------------- frescor dos dados
  const fontes = [];
  if (has('gold_hub')) {
    fontes.push("SELECT 'gold_hub.fato_ticket' AS fonte, max(atualizado_em) AS atualizado_em, count(*)::int AS linhas, max(criado_em) AS ultimo_registro FROM gold_hub.fato_ticket");
    fontes.push("SELECT 'gold_hub.fato_ouvidoria', max(atualizado_em), count(*)::int, max(criado_em) FROM gold_hub.fato_ouvidoria");
  }
  if (has('jira_gold')) fontes.push("SELECT 'jira_gold.fato_issue', max(atualizado_gold_em), count(*)::int, max(criado_em) FROM jira_gold.fato_issue");
  if (fontes.length) {
    server.registerTool(
      'datalake_status',
      {
        title: 'Data Lake: frescor dos dados',
        description:
          'Quando cada fonte foi atualizada pelo ETL, quantas linhas tem e o registro mais recente. ' +
          'Chame antes de afirmar números do dia ("dados de hoje 17:22") ou se o resultado parecer defasado.',
        inputSchema: {},
        annotations: READ_ONLY,
      },
      wrap(async () => ({ agora: new Date(Date.now() - 3 * 3600e3).toISOString().replace('Z', '-03:00'), fontes: await rows(fontes.join(' UNION ALL ')) })),
    );
  }
}
