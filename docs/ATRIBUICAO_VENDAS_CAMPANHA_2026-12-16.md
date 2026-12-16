# Vendas B2B por campanha — como a ligação funciona (16/12/2026)

## O caminho do pedido até o anúncio

1. **Pedido** (`public.pedidos`, sincronizado do NetVision): 99% chegam com
   `cliente_erp_id` → `clientes_erp`. O pedido em si não traz telefone nem CNPJ,
   mas o cadastro do cliente traz (`clientes_erp.contatos`).
2. **Cliente → lead**: casamento pelo telefone (DDD + 8 últimos dígitos, que
   cobre o 9º dígito e o prefixo 55) ou pelo vínculo `leads.cliente_erp_id`
   que o webhook já grava. CNPJ não casou nenhum caso: `leads.qual_cnpj` quase
   nunca está preenchido nos leads que compram.
3. **Lead → campanha**: hoje o lead guarda só o título do anúncio
   (`campanha_origem`, ex. "Converse conosco") e o `ctwa_clid`. Isso prova que
   veio de anúncio, mas não diz de qual campanha de WhatsApp. A partir desta
   PR o webhook grava `leads.meta_ad_id` (id do anúncio), e a tabela
   `meta_anuncios_campanha` traduz anúncio → campanha.

## Regras da atribuição (`vw_atribuicao_cliente_campanha`)

- Leads com `origem = 'erp_legado'` não contam (foram importados do próprio ERP).
- Vale o lead criado até 1 dia depois da 1ª compra; se houver mais de um, o de
  anúncio ganha do orgânico e o manual fica por último.
- **Novo**: o cadastro no ERP é do dia do lead ou depois. **Já era cliente**:
  o cadastro no ERP é anterior ao primeiro lead.
- Valores do relatório usam `pedidos.status = 'faturado'`; rascunho aparece à parte.

## Consulta do relatório (somente leitura)

```sql
with ped as (
  select cliente_erp_id, total, status, criado_em from public.pedidos
   where criado_em >= now() - interval '90 days' and status in ('faturado', 'rascunho')
)
select v.tipo_cliente,
       case when v.tipo_cliente = 'novo' then v.canal else '-' end as canal,
       count(distinct v.cliente_erp_id) as clientes,
       round(sum(p.total) filter (where p.status = 'faturado')) as faturado_90d,
       round(sum(p.total) filter (where p.status = 'faturado' and p.criado_em >= now() - interval '31 days')) as faturado_31d,
       round(sum(p.total) filter (where p.status = 'rascunho')) as rascunho_90d
  from public.vw_atribuicao_cliente_campanha v
  join ped p on p.cliente_erp_id = v.cliente_erp_id
 group by 1, 2
 order by 1 desc, 4 desc nulls last;
```

Gasto por campanha vem de `meta_gasto_snapshots` (último snapshot de cada dia,
`por_campanha`), que só existe desde 01/10/2026.

## Ressalvas conhecidas

- Antes de 01/10/2026 o `ctwa_clid` não era capturado (ver `src/lib/ctwa.js`),
  então leads de anúncio dessa época aparecem como "WhatsApp sem sinal de anúncio".
- Telefone do cadastro pode ser de outra pessoa da empresa; nesse caso o
  cliente aparece como "sem lead".
- O de-para anúncio → campanha precisa ser preenchido por leitura da API do
  Meta. Não há escrita na conta de anúncios.
