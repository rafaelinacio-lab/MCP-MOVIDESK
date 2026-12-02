import crypto from 'node:crypto';
import express from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { config } from './config.js';
import { datalakeEnabled } from './datalake.js';
import { registerMovideskTools } from './tools/movidesk-tools.js';
import { registerDatalakeTools } from './tools/datalake-tools.js';
import { registerHubTools } from './tools/hub-tools.js';

const INSTRUCTIONS = [
  'MCP somente leitura do Movidesk (Viasoft). Nenhuma ferramenta altera dados.',
  '',
  'ONDE BUSCAR',
  '- Um ticket/pessoa específico, estado atual, em TEMPO REAL: movidesk_get_ticket, movidesk_get_person (API pública, rate limit baixo).',
  '- Listas de tickets (período, equipe, cliente, status...): datalake_search_tickets (traz o TOTAL e pagina). Não use SQL livre para isso.',
  '- Texto/histórico de um ticket: datalake_ticket_actions (conversa), datalake_ticket_timeline (status/equipe), datalake_jira_issues (vínculo com Jira).',
  '- "Já tivemos algo parecido?": datalake_search_text (assunto ou texto das ações).',
  '- Carga e SLA por pessoa/equipe: datalake_workload. Ouvidoria: datalake_ouvidoria. Incidentes/mudanças: datalake_incidents, datalake_gmuds.',
  '- Qualquer outra análise: datalake_list_tables → datalake_describe_table → datalake_query. Campos cf_*: datalake_custom_fields.',
  '- Os dados do Data Lake vêm de ETL (não é tempo real): datalake_status mostra a última atualização; cite-a ao dar números do dia.',
  '',
  'GLOSSÁRIO',
  '- Aberto/pendente = baseStatus New, InAttendance e Stopped (Aguardando). Encerrado = Resolved, Closed, Canceled.',
  '- "Abertos em <mês>" = tickets CRIADOS no mês (date_field=criado); some only_open=true para os que ainda estão pendentes.',
  '- "Classificação" do ticket (Suporte Técnico, Serviços...) é o campo personalizado "Classificação de Ticket", e NÃO a "Categoria".',
  '- Datas e horas em horário de Brasília (UTC-3), com o deslocamento no fim; colunas só de data vêm como AAAA-MM-DD. Mostre como vieram.',
  '',
  'LISTAS GRANDES',
  '- Cada chamada devolve no máximo ' + config.datalake.maxRows + ' linhas. Use next_offset para a próxima página e format=csv para gastar menos texto.',
  '- Para "quantos", use count_only=true ou agregue no SQL; não pagine milhares de linhas só para contar.',
].join('\n');

function buildServer() {
  const server = new McpServer(
    { name: 'movidesk-mcp', version: '2.0.0' },
    {
      instructions: INSTRUCTIONS,
    },
  );
  registerMovideskTools(server);
  if (datalakeEnabled()) {
    registerDatalakeTools(server);
    registerHubTools(server);
  }
  return server;
}

// ---- Auth: Bearer no header OU segredo no path (/mcp/<token>) para conectores sem header ----
const expected = Buffer.from(config.authToken);
const safeEq = (v) => {
  const b = Buffer.from(String(v || ''));
  return b.length === expected.length && crypto.timingSafeEqual(b, expected);
};
function auth(req, res, next) {
  const header = req.headers.authorization || '';
  const bearer = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (safeEq(bearer) || safeEq(req.params.secret)) return next();
  res.status(401).json({ jsonrpc: '2.0', error: { code: -32001, message: 'Unauthorized' }, id: null });
}

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));

app.get('/health', (_req, res) => res.json({ ok: true, datalake: datalakeEnabled() }));

// Modo stateless: um servidor + transporte por requisição
async function handle(req, res) {
  const server = buildServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => {
    transport.close();
    server.close();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
    const tool = req.body?.method === 'tools/call' ? req.body.params?.name : null;
    if (tool) console.log(JSON.stringify({ ts: new Date().toISOString(), tool, ip: req.ip }));
  } catch (e) {
    console.error(e);
    if (!res.headersSent) {
      res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
    }
  }
}
const notAllowed = (_req, res) =>
  res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null });

for (const path of ['/mcp', '/mcp/:secret']) {
  app.post(path, auth, handle);
  app.get(path, auth, notAllowed);
  app.delete(path, auth, notAllowed);
}

app.listen(config.port, () => {
  console.log(`movidesk-mcp ouvindo em :${config.port} (datalake: ${datalakeEnabled() ? 'on' : 'off'})`);
});
