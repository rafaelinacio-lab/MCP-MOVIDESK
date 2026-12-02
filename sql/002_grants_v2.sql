-- Permissões extras para as tools da v2 (hub-tools). Rodar como superusuário/owner, depois da 001.
-- Em DATALAKE_SCHEMAS use só os schemas que você liberar aqui (as tools de cada schema só aparecem se ele estiver na lista).

-- Hub 360: tickets e ouvidoria (datalake_search_tickets, datalake_workload, datalake_ouvidoria, datalake_status)
GRANT USAGE ON SCHEMA gold_hub TO mcp_ro;
GRANT SELECT ON gold_hub.fato_ticket, gold_hub.fato_ouvidoria TO mcp_ro;
-- Opcional (gold_hub.fato_satisfacao, fato_gcc...): conceda tabela a tabela, evitando views com dados pessoais.

-- Jira (datalake_jira_issues)
GRANT USAGE ON SCHEMA jira_gold TO mcp_ro;
GRANT SELECT ON jira_gold.fato_issue TO mcp_ro;

-- Incidentes e GMUD (datalake_incidents, datalake_gmuds): só estas tabelas do schema public
GRANT USAGE ON SCHEMA public TO mcp_ro;
GRANT SELECT ON public.incidente, public.gmud TO mcp_ro;

-- ATENÇÃO — credenciais em texto puro: ações de ticket (silver.ticket_acao.descricao) contêm senhas coladas por analistas.
-- As tools de texto (datalake_ticket_actions, datalake_search_text) mascaram esses trechos, mas datalake_query com SQL livre
-- lê a tabela crua. Para fechar de vez, revogue a tabela e exponha uma view mascarada, por exemplo:
--   REVOKE SELECT ON silver.ticket_acao FROM mcp_ro;
--   CREATE VIEW gold.vw_mcp_ticket_acao AS
--     SELECT ticket_id, acao_id, tipo, origem, status, criado_em, criado_por_nome, is_public,
--            regexp_replace(descricao, '(senha|password|passwd|pwd|pw|token)(\s*(é|eh)?\s*[:=]\s*)\S+', '\1\2[***]', 'gi') AS descricao
--       FROM silver.ticket_acao;
--   GRANT SELECT ON gold.vw_mcp_ticket_acao TO mcp_ro;
-- (e então apontar as duas tools para a view)
