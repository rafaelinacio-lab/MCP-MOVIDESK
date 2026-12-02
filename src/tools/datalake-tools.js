import { z } from 'zod';
import { config } from '../config.js';
import { readOnly, assertSchema, wrapUserQuery } from '../datalake.js';
import { wrap, READ_ONLY } from './util.js';
import { toCsv, clip } from '../lib/format.js';

const schemas = config.datalake.schemas;

export function registerDatalakeTools(server) {
  server.registerTool(
    'datalake_list_tables',
    {
      title: 'Data Lake: listar tabelas/views',
      description:
        `Lista tabelas e views do Data Lake Movidesk (Postgres, camadas medalhão) nos schemas permitidos: ${schemas.join(', ')}. ` +
        'Use SEMPRE antes de escrever SQL para descobrir o que existe. Prefira gold (agregado/pronto para análise); ' +
        'silver tem o dado limpo em nível de ticket/ação. O Data Lake é atualizado por ETL (não é tempo real).',
      inputSchema: {
        schema: z.string().optional().describe(`Filtrar por schema (${schemas.join(' | ')})`),
        name_like: z.string().max(60).optional().describe('Filtrar por trecho do nome (ex: "ticket", "sla")'),
      },
      annotations: READ_ONLY,
    },
    wrap(async ({ schema, name_like }) => {
      if (schema) assertSchema(schema);
      const list = schema ? [schema] : schemas;
      const r = await readOnly(
        `SELECT c.relnamespace::regnamespace::text AS schema, c.relname AS name,
                CASE c.relkind WHEN 'r' THEN 'table' WHEN 'v' THEN 'view' WHEN 'm' THEN 'matview' WHEN 'p' THEN 'table' END AS kind,
                obj_description(c.oid, 'pg_class') AS description,
                c.reltuples::bigint AS approx_rows
           FROM pg_class c
          WHERE c.relkind IN ('r','v','m','p')
            AND c.relnamespace::regnamespace::text = ANY($1)
            AND has_table_privilege(c.oid, 'SELECT')
            AND ($2::text IS NULL OR c.relname ILIKE '%' || replace(replace($2, '_', '\\_'), '%', '\\%') || '%')
          ORDER BY 1, 2`,
        [list, name_like ?? null],
      );
      return r.rows;
    }),
  );

  server.registerTool(
    'datalake_describe_table',
    {
      title: 'Data Lake: descrever tabela',
      description:
        'Mostra colunas (nome, tipo, nulabilidade, comentário) de uma tabela/view do Data Lake e até 3 linhas de amostra. ' +
        'A amostra omite colunas nulas e corta textos longos. Em tabelas largas (ex.: dezenas de campos cf_*), ' +
        'use only_filled=true para listar só as colunas que têm valor em uma amostra de 2000 linhas (colunas muito raras podem não aparecer).',
      inputSchema: {
        schema: z.string().describe(`Schema (${schemas.join(' | ')})`),
        table: z.string().regex(/^[a-z_][a-z0-9_]*$/i).describe('Nome da tabela/view'),
        sample: z.boolean().default(true).describe('Incluir até 3 linhas de amostra (sem colunas nulas)'),
        only_filled: z.boolean().default(false).describe('Listar só colunas com algum valor não nulo (amostra de 2000 linhas)'),
      },
      annotations: READ_ONLY,
    },
    wrap(async ({ schema, table, sample, only_filled }) => {
      assertSchema(schema);
      const cols = await readOnly(
        `SELECT a.attname AS column, format_type(a.atttypid, a.atttypmod) AS type,
                NOT a.attnotnull AS nullable, col_description(a.attrelid, a.attnum) AS description
           FROM pg_attribute a
           JOIN pg_class c ON c.oid = a.attrelid
          WHERE c.relnamespace::regnamespace::text = $1 AND c.relname = $2
            AND a.attnum > 0 AND NOT a.attisdropped
          ORDER BY a.attnum`,
        [schema, table],
      );
      if (!cols.rows.length) throw new Error(`Tabela ${schema}.${table} não encontrada ou sem permissão.`);
      let columns = cols.rows;
      const out = { table: `${schema}.${table}`, total_columns: columns.length };

      if (only_filled) {
        // nomes vêm do catálogo do Postgres (pg_attribute), por isso seguros para interpolar com aspas
        const q = (n) => `"${n.replace(/"/g, '""')}"`;
        const counts = await readOnly(
          `SELECT ${columns.map((c, i) => `count(${q(c.column)}) AS c${i}`).join(', ')}
             FROM (SELECT * FROM ${q(schema)}.${q(table)} LIMIT 2000) t`,
        );
        const row = counts.rows[0];
        columns = columns.filter((_, i) => Number(row[`c${i}`]) > 0);
        out.filled_columns = columns.length;
        out.sampled_rows = 2000;
      }
      out.columns = columns;

      if (sample) {
        const rows = (await readOnly(`SELECT * FROM "${schema}"."${table}" LIMIT 3`)).rows;
        out.sample = rows.map((r) =>
          Object.fromEntries(Object.entries(r).filter(([, v]) => v != null).map(([k, v]) => [k, typeof v === 'string' ? clip(v, 200) : v])),
        );
      }
      return out;
    }),
  );

  server.registerTool(
    'datalake_query',
    {
      title: 'Data Lake: consulta SQL (somente leitura)',
      description:
        'Executa UMA consulta SELECT/WITH no Data Lake Movidesk (PostgreSQL) em transação somente leitura, ' +
        `com timeout de ${config.datalake.statementTimeoutMs / 1000}s e no máximo ${config.datalake.maxRows} linhas. ` +
        `search_path = ${schemas.join(', ')}. Ideal para análises: volume, SLA, tempo de resolução, ranking por cliente/equipe/serviço, séries temporais. ` +
        'Agregue no SQL (GROUP BY, COUNT, AVG, date_trunc) em vez de trazer linhas brutas. ' +
        'Rode datalake_list_tables / datalake_describe_table antes para conhecer as colunas. ' +
        'Para listas grandes: ORDER BY + offset/next_offset (páginas de até ' + config.datalake.maxRows + ') e format=csv. ' +
        'Para tickets, prefira datalake_search_tickets (filtros prontos + total).',
      inputSchema: {
        sql: z.string().min(1).describe('Consulta SELECT ou WITH (sem ponto e vírgula intermediário)'),
        max_rows: z.number().int().min(1).max(config.datalake.maxRows).default(100),
        offset: z.number().int().min(0).default(0).describe('Linhas a pular (paginação). Use ORDER BY na consulta para a ordem ser estável'),
        format: z.enum(['json', 'csv']).default('json').describe('csv devolve ~3x menos texto em listas grandes'),
      },
      annotations: READ_ONLY,
    },
    wrap(async ({ sql, max_rows, offset, format }) => {
      const { sql: wrapped, limit } = wrapUserQuery(sql, max_rows, offset);
      const t0 = Date.now();
      const r = await readOnly(wrapped);
      const truncated = r.rows.length > limit;
      const rows = truncated ? r.rows.slice(0, limit) : r.rows;
      const columns = r.fields.map((f) => f.name);
      return {
        rowCount: rows.length,
        truncated,
        next_offset: truncated ? offset + limit : null,
        elapsedMs: Date.now() - t0,
        columns,
        ...(format === 'csv' ? { csv: toCsv(rows, columns) } : { rows }),
      };
    }),
  );
}
