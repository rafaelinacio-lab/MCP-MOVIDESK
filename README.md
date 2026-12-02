# movidesk-mcp

Servidor MCP **somente leitura** para o Movidesk, via HTTP (Streamable HTTP, stateless).
Duas fontes:

| Fonte | Tools | Quando usar |
|---|---|---|
| API pública Movidesk (tempo real) | `movidesk_get_ticket`, `movidesk_search_tickets`, `movidesk_get_person`, `movidesk_search_persons`, `movidesk_list_services` | Estado atual de um ticket/pessoa, listas pequenas |
| Data Lake Postgres (`movidesk_painel`, via PgBouncer) | ver abaixo | Listas, análises, históricos, texto das ações |

### Tools do Data Lake (v2)

| Tool | Para quê |
|---|---|
| `datalake_search_tickets` | Lista tickets com filtros (período criado/resolvido/atualizado, status, equipe, responsável, cliente, classificação...), **total sempre**, paginação (`offset`/`next_offset`), `count_only`, `format=csv` |
| `datalake_ticket_actions` | Texto das ações de um ticket (HTML removido, senhas mascaradas) |
| `datalake_ticket_timeline` | Linha do tempo: status, trocas de equipe, permanência |
| `datalake_search_text` | Busca palavras no assunto ou no texto das ações ("já tivemos algo parecido?") |
| `datalake_workload` | Abertos, criados/resolvidos, % SLA e nota por responsável ou equipe |
| `datalake_jira_issues` | Issues do Jira e vínculo com o ticket |
| `datalake_ouvidoria` | Manifestações da Ouvidoria |
| `datalake_incidents`, `datalake_gmuds` | Incidentes e mudanças (lista ou detalhe por `id`) |
| `datalake_custom_fields` | Dicionário dos campos personalizados (`cf_*` → nome de negócio) |
| `datalake_status` | Última atualização do ETL de cada fonte |
| `datalake_list_tables`, `datalake_describe_table`, `datalake_query` | Exploração e SQL livre. `describe_table` omite colunas nulas da amostra e tem `only_filled`; `query` tem `offset`, `next_offset` e `format=csv` |

Datas saem sempre em horário de Brasília (`2026-11-01T00:10:03.920-03:00`; colunas só de data como `AAAA-MM-DD`).
Cada tool de um schema só é registrada se o schema estiver em `DATALAKE_SCHEMAS`.

## Segurança
- Auth: `Authorization: Bearer <MCP_AUTH_TOKEN>` **ou** URL `/mcp/<MCP_AUTH_TOKEN>` (para o conector do claude.ai, que não envia header customizado).
- Data Lake: transação `READ ONLY` + `statement_timeout` + só `SELECT/WITH`, 1 instrução, `LIMIT` forçado.
  **A barreira real é o role `mcp_ro`** (`sql/001_role_mcp_ro.sql`): só gold + silver, sem bronze/meta.
  Revogue as tabelas silver com PII (campos `sensivel = true`) ou exponha views mascaradas — o MCP não aplica o mascaramento `pii:read` da apidatalake.
- Movidesk: o token define o que é visível. Rate limit local configurável (`MOVIDESK_RPM`) + retry em 429/5xx.

## Deploy (automacao-movidesk)
```bash
# 1) Banco
psql -h 10.251.6.238 -U postgres -d movidesk_painel -f sql/001_role_mcp_ro.sql   # trocar a senha antes
psql -h 10.251.6.238 -U postgres -d movidesk_painel -f sql/002_grants_v2.sql      # tools da v2 (gold_hub, jira_gold, incidentes/GMUD)
#    + adicionar "mcp_ro" ao ~/pgbouncer/userlist.txt e (se preciso) ao pgbouncer.ini; reiniciar o pgbouncer

# 2) App
cp .env.example .env && vim .env          # MCP_AUTH_TOKEN=$(openssl rand -hex 32)
docker compose up -d --build
curl -s localhost:3333/health             # {"ok":true,"datalake":true}

# 3) Caddy: colar deploy/Caddyfile.snippet e recarregar
```

## Conectar
- **claude.ai / Cowork**: Configurações → Conectores → Adicionar conector personalizado →
  URL `https://mcp-movidesk.viasoftcloud.com.br/mcp/<MCP_AUTH_TOKEN>`
- **Claude Code**:
  `claude mcp add --transport http movidesk https://mcp-movidesk.viasoftcloud.com.br/mcp --header "Authorization: Bearer <MCP_AUTH_TOKEN>"`
- **Teste manual**: `npx @modelcontextprotocol/inspector` → Streamable HTTP → URL acima.

## Dev local
```bash
npm install
cp .env.example .env
npm run dev
```

## Testes
```bash
npm test    # construtores de SQL (parametrização, allowlists), formatação, mascaramento de senhas
```

## Próximos passos
- OAuth no lugar do segredo na URL (identifica o usuário e permite auditar por pessoa).
- Trocar o mascaramento em código por view mascarada no banco (ver `sql/002_grants_v2.sql`).
- Exportação de arquivo (CSV/XLSX) por link temporário para listas muito grandes.
