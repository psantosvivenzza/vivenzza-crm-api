-- Atribuição das vendas B2B às campanhas do Meta (16/12/2026)
--
-- Problema: os pedidos do ERP (NetVision → public.pedidos) já chegam ligados ao
-- cadastro do cliente (pedidos.cliente_erp_id → clientes_erp), mas nada ligava
-- esse cliente ao lead do CRM que veio do anúncio. E o lead só guardava o título
-- do anúncio (campanha_origem = "Converse conosco"), que é igual nas campanhas
-- [WHATSAPP] [LISTA] [BRASIL] e [WHATSAPP] [B2B] [REGIÕES].
--
-- Esta migration é só aditiva e não reescreve nada:
--   1. leads.meta_ad_id (+ tipo e data): id do anúncio do clique, gravado pelo
--      webhook a partir de agora (referral.source_id / externalAdReply.sourceId).
--   2. meta_anuncios_campanha: de-para anúncio → conjunto → campanha, preenchido
--      por leitura da API do Meta (nenhuma escrita na conta de anúncios).
--   3. vw_atribuicao_cliente_campanha: para cada cliente do ERP, o lead do CRM
--      casado pelo telefone (DDD + 8 últimos dígitos) ou pelo vínculo
--      leads.cliente_erp_id, o canal de origem e se ele já era cliente antes.
--
-- Colunas novas são anuláveis e sem default (alteração só de catálogo, sem
-- reescrever a tabela). A view é security_invoker e fechada para anon/authenticated.

alter table public.leads
  add column if not exists meta_ad_id text,
  add column if not exists meta_ad_source_type text,
  add column if not exists meta_ad_capturado_em timestamptz;

create index if not exists idx_leads_meta_ad_id on public.leads (meta_ad_id) where meta_ad_id is not null;

create table if not exists public.meta_anuncios_campanha (
  ad_id         text primary key,
  ad_nome       text,
  adset_id      text,
  adset_nome    text,
  campaign_id   text,
  campaign_nome text,
  atualizado_em timestamptz not null default now()
);
alter table public.meta_anuncios_campanha enable row level security;
revoke all on public.meta_anuncios_campanha from anon, authenticated;

create or replace view public.vw_atribuicao_cliente_campanha
with (security_invoker = true) as
with cli as (
  select c.id, c.legacy_id, c.data_cadastro, c.contatos,
         (select min(p.criado_em) from public.pedidos p
           where p.cliente_erp_id = c.id and p.status <> 'cancelado') as primeira_compra
    from public.clientes_erp c
   where exists (select 1 from public.pedidos p where p.cliente_erp_id = c.id)
), cli_tel as (
  select cli.id, left(x.d, 2) || right(x.d, 8) as k
    from cli,
         jsonb_array_elements(case when jsonb_typeof(cli.contatos) = 'array' then cli.contatos else '[]'::jsonb end) e,
         lateral (select regexp_replace(e->>'valor', '\D', '', 'g') as d) x
   where e->>'tipo' in ('celular', 'fone', 'whatsapp', 'telefone') and length(x.d) >= 10
), ld as (
  select l.id, l.origem, l.campanha_origem, l.ctwa_clid, l.meta_ad_id, l.cliente_erp_id,
         coalesce(l.created_at, l.criado_em) as criado,
         (select case when length(b.d2) >= 10 then left(b.d2, 2) || right(b.d2, 8) end
            from (select case when length(a.d) >= 12 and left(a.d, 2) = '55' then substr(a.d, 3) else a.d end as d2
                    from (select regexp_replace(coalesce(l.telefone, ''), '\D', '', 'g') as d) a) b) as k
    from public.leads l
   where coalesce(l.origem, '') <> 'erp_legado'   -- leads importados do próprio ERP não são aquisição
), casados as (
  select cli_tel.id as cliente_id, ld.*, 'telefone'::text as via from cli_tel join ld on ld.k = cli_tel.k
  union
  select cli.id, ld.*, 'vinculo_erp'::text from cli join ld on ld.cliente_erp_id = cli.legacy_id
), classificados as (
  select cs.*, mac.campaign_id, mac.campaign_nome,
         case
           when mac.campaign_nome is not null then 'Meta: ' || mac.campaign_nome
           when cs.campanha_origem = 'meta_b2b_landing_distribuidores' then 'Meta: [B2B] [LANDING] [DISTRIBUIDORES]'
           when cs.campanha_origem = 'lista_brasil' then 'Meta: [WHATSAPP] [LISTA] [BRASIL]'
           when cs.campanha_origem = 'b2b_regioes' then 'Meta: [WHATSAPP] [B2B] [REGIÕES]'
           when cs.meta_ad_id is not null or cs.ctwa_clid is not null
             or (cs.origem <> 'manual' and cs.campanha_origem is not null
                 and cs.campanha_origem not in ('whatsapp_organico', 'landing_direto', 'indefinido')
                 and cs.campanha_origem not like 'site_%')
             then 'Meta: anúncio de WhatsApp (campanha não identificada)'
           when cs.campanha_origem = 'landing_direto' then 'Site/landing sem campanha'
           when cs.campanha_origem like 'site_%' then 'Reativação do site'
           when cs.origem = 'manual' then 'Cadastro manual'
           else 'WhatsApp sem sinal de anúncio'
         end as canal
    from casados cs
    left join public.meta_anuncios_campanha mac on mac.ad_id = cs.meta_ad_id
)
select cli.id as cliente_erp_id,
       cli.legacy_id,
       cli.data_cadastro,
       cli.primeira_compra,
       a.lead_id,
       a.lead_criado_em,
       a.via,
       a.campaign_id,
       coalesce(a.canal, case when pl.qtd_leads = 0 then 'Sem lead no CRM' else 'Lead só depois da 1ª compra' end) as canal,
       case
         when pl.qtd_leads = 0 then 'sem_lead'
         when a.lead_id is null then 'ja_era_cliente'
         when cli.data_cadastro is null or cli.data_cadastro >= (pl.primeiro_lead - interval '1 day')::date then 'novo'
         else 'ja_era_cliente'
       end as tipo_cliente
  from cli
  left join lateral (
    select min(c2.criado) filter (where c2.origem <> 'manual') as primeiro_lead,
           count(*) as qtd_leads
      from classificados c2 where c2.cliente_id = cli.id
  ) pl on true
  left join lateral (
    -- Lead que explica a primeira compra: o de anúncio vem antes do orgânico,
    -- o manual por último, e só vale lead criado até 1 dia depois da 1ª compra.
    select c3.id as lead_id, c3.criado as lead_criado_em, c3.via, c3.campaign_id, c3.canal
      from classificados c3
     where c3.cliente_id = cli.id
       and c3.criado <= coalesce(cli.primeira_compra, now()) + interval '1 day'
     order by (c3.canal like 'Meta:%') desc, (c3.origem = 'manual'), c3.criado
     limit 1
  ) a on true;

revoke all on public.vw_atribuicao_cliente_campanha from anon, authenticated;

comment on view public.vw_atribuicao_cliente_campanha is
  'Cliente do ERP → lead do CRM → canal/campanha de origem. Somente leitura. Ver scripts/relatorio-vendas-por-campanha.mjs.';
