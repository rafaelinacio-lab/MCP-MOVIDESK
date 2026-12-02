import test from 'node:test';
import assert from 'node:assert/strict';
import { likeParam, ticketWhere, searchTicketsSql, searchActionsSql, workloadSql } from '../src/queries.js';
import { stripHtml, toCsv, paged, clip, maskSecrets } from '../src/lib/format.js';

test('likeParam escapa curingas', () => {
  assert.equal(likeParam(' 100%_x\\ '), '%100\\%\\_x\\\\%');
});

test('ticketWhere: parametriza tudo e nunca interpola valor do usuário', () => {
  const evil = "x'; DROP TABLE t; --";
  const w = ticketWhere({ from: '2026-11-01', to: '2026-11-30', text: `a ${evil}`, equipe: evil, classificacao: evil, only_open: true });
  assert.ok(!w.sql.includes('DROP'));
  assert.ok(w.params.includes(evil));
  assert.match(w.sql, /criado_dia >= \$1::date AND criado_dia <= \$2::date/);
  assert.match(w.sql, /AND is_aberto/);
});

test('ticketWhere: date_field troca a coluna e rejeita valor inválido', () => {
  assert.match(ticketWhere({ from: '2026-11-01', date_field: 'resolvido' }).sql, /resolvido_dia >=/);
  assert.match(ticketWhere({ from: '2026-11-01', date_field: 'atualizado' }).sql, /ultima_interacao/);
  assert.throws(() => ticketWhere({ from: '2026-11-01', date_field: 'x; drop' }), /date_field/);
});

test('searchTicketsSql: paginação, ordem em allowlist e count_only', () => {
  const a = searchTicketsSql({ from: '2026-11-01' }, { limit: 50, offset: 100 });
  assert.match(a.sql, /LIMIT \$2 OFFSET \$3/);
  assert.deepEqual(a.params, ['2026-11-01', 50, 100]);
  assert.match(a.sql, /ORDER BY criado_em DESC, ticket_id DESC/);
  assert.throws(() => searchTicketsSql({ order: 'x; drop' }, { limit: 1, offset: 0 }), /order/);
  const c = searchTicketsSql({ only_open: true }, { countOnly: true });
  assert.match(c.sql, /count\(\*\)::int AS total/);
});

test('searchActionsSql: janela, termos e trecho', () => {
  const { sql, params } = searchActionsSql({ from: '2026-11-01', to: '2026-11-30', text: 'nota fiscal', only_public: true }, { limit: 10, offset: 0 });
  assert.match(sql, /a\.criado_em >= \$1::date/);
  assert.match(sql, /a\.is_public/);
  assert.deepEqual(params.slice(0, 2), ['2026-11-01', '2026-11-30']);
  assert.equal(params[params.length - 3], 'nota');
});

test('workloadSql: group_by em allowlist', () => {
  const { sql, params } = workloadSql({ from: '2026-11-01', to: '2026-11-30', group_by: 'equipe', equipe: 'Fiscal' }, { limit: 20 });
  assert.match(sql, /equipe AS grupo/);
  assert.deepEqual(params, ['2026-11-01', '2026-11-30', '%Fiscal%', 20]);
  assert.throws(() => workloadSql({ from: 'a', to: 'b', group_by: 'x' }, { limit: 1 }), /group_by/);
});

test('stripHtml / clip', () => {
  assert.equal(stripHtml('<p>Olá&nbsp;<b>mundo</b></p><br>fim &amp; tchau'), 'Olá mundo\n\nfim & tchau');
  assert.equal(clip('abcdef', 3), 'abc… [+3 chars]');
  assert.equal(clip('abc', 3), 'abc');
});

test('toCsv escapa vírgula, aspas e quebra de linha', () => {
  assert.equal(toCsv([{ a: 'x,y', b: 'a"b', c: null }]), 'a,b,c\n"x,y","a""b",');
});

test('paged: next_offset com e sem total', () => {
  assert.equal(paged({ rows: [1, 2], total: 5, offset: 0, limit: 2 }).next_offset, 2);
  assert.equal(paged({ rows: [1, 2], total: 2, offset: 0, limit: 2 }).next_offset, null);
  assert.equal(paged({ rows: [1, 2], total: null, offset: 4, limit: 2 }).next_offset, 6);
  assert.equal(paged({ rows: [1], total: null, offset: 4, limit: 2 }).next_offset, null);
  assert.ok(paged({ rows: [{ a: 1 }], total: 1, offset: 0, limit: 5, format: 'csv' }).csv.startsWith('a\n1'));
});

test('maskSecrets: mascara credenciais e preserva texto comum', () => {
  assert.equal(maskSecrets('usuário ana e senha Abc@123 e altere'), 'usuário ana e senha [***] e altere');
  assert.equal(maskSecrets('pw: Xy$2026\nTroque'), 'pw: [***]\nTroque');
  assert.equal(maskSecrets('Sua senha é: Fl@vio2026'), 'Sua senha é: [***]');
  assert.equal(maskSecrets('Senha = abc123'), 'Senha = [***]');
  assert.equal(maskSecrets('token: eyJhbGciOi'), 'token: [***]');
  assert.equal(maskSecrets('altere a senha no primeiro acesso'), 'altere a senha no primeiro acesso');
  assert.equal(maskSecrets(null), null);
});
