# Fase 8 — Especificação UX do painel administrativo

**Estado:** proposta, pendente de aprovação  
**Fonte de verdade:** rotas reais em `src/routes/admin.js` e serviços/migrations associados

## 1. Utilizador e objetivo

O utilizador é um administrador verificado que precisa monitorizar e alterar configurações operacionais com rastreabilidade. O objetivo não é consultar o produto como um cliente; é decidir intervenções, manter limites e preços coerentes e conceder/cancelar subscrições quando o sistema fornecer um utilizador inequívoco.

## 2. Mapa de páginas proposto

| ID | Página | Rota proposta | Estado |
|---|---|---|---|
| ADM-01 | Overview operacional | `/admin` | Parcial: sem endpoint agregado; composição limitada |
| ADM-02 | Interventions | `/admin/interventions` | Viável com APIs existentes |
| ADM-03 | Plans & limits | `/admin/plans` | Viável com APIs existentes |
| ADM-04 | Provider pricing | `/admin/provider-pricing` | Viável com APIs existentes, sujeito a catálogo |
| ADM-05 | TomTom quota | `/admin/tomtom-quota` | Viável para configuração; consumo global não exposto |
| ADM-06 | Usage & subscriptions | `/admin/usage` | Bloqueada para fluxo completo; falta descoberta de utilizador |
| ADM-07 | Users | `/admin/users` | Bloqueada; API inexistente |
| ADM-08 | Audit log | `/admin/audit` | Bloqueada; leitura inexistente |
| ADM-09 | Payments | `/admin/payments` | Bloqueada; não há contrato admin e billing efetivo é gateway/webhook |

Páginas bloqueadas ficam no plano para tornar a lacuna explícita, mas não devem ser simuladas na implementação sem aprovação de backend.

## 3. Especificação por página

### ADM-01 — Overview operacional

**Objetivo:** orientar o admin para trabalho pendente sem inventar KPIs globais.  
**Dados:** listas de duas intervenções, planos, pricing e configuração TomTom; não há métrica agregada de utilizadores/receita.  
**Hierarquia:** título/contexto → fila de intervenções → avisos de configuração → atalhos para planos/pricing/quota.

**Estados:** loading independente por bloco; vazio por fila; erro por endpoint; “sem telemetria global” para dados não expostos; unauthorized/forbidden no shell.  
**Ações:** abrir intervenções, abrir plano, abrir pricing, abrir quota. Não mostrar “reconciliar agora” nem gráficos globais.  
**Aceitação:** o primeiro objeto legível é a fila; cada número visível vem de resposta real ou é omitido; uma falha de um bloco não apaga os restantes.

### ADM-02 — Interventions

**Objetivo:** priorizar e resolver intervenções abertas de TomTom e quota de pesquisa.  
**APIs:** os dois GET de listagem e os dois POST de resolução.  
**Tabela:** tipo, provider, pesquisa/utilizador, motivo, data de criação, estado; IDs longos truncados com tooltip/detalhe.

**Inspector:** resumo do registo, estado da pesquisa, hold/quota, motivo, dados financeiros/global quando retornados, decisão e evidência.  
**Formulário:** `confirm_sent`/`confirm_not_sent`; `provider_confirmation`/`request_trace`/`operator_review`; evidência mínima de 20 caracteres. Para TomTom, aceitar campos de resultados/custo apenas quando o serviço os exigir e a resposta/documentação os suportar.

**Estados:** open, resolving, resolved/released/committed, 404, 409 invalid state/search active/remote active, 401/403, network error.  
**Recuperação:** atualizar lista; nunca repetir automaticamente uma mutação.

### ADM-03 — Plans & limits

**Objetivo:** consultar e editar planos e limites por provider.  
**APIs:** GET/POST/PATCH de planos e PUT de limite.  
**Tabela/detalhe:** nome, descrição, preço/moeda, pesquisas, resultados, máximo por pesquisa, features, ativo e limites provider.

**Ações:** criar plano; editar plano; editar limite por provider. Cada alteração deve mostrar o impacto e confirmar antes de enviar.  
**Estados:** sem planos; erro de validação; conflito; provider não suportado; saved.

**Restrição:** apresentar apenas providers aceites pelo contrato efetivo; destacar o drift `dataforseo` antes de prometer edição uniforme.

### ADM-04 — Provider pricing

**Objetivo:** consultar versões e inserir pricing versionado.  
**APIs:** GET/POST pricing.  
**Campos:** `providerCode`, `pricingVersion`, `unitCostMicroUsd`, `fixedExecutionCostMicroUsd`, `notes`, `active`, `effectiveFrom`/`effectiveUntil` quando retornados.

**UX:** tabela com unidade explícita “micro-USD”; detalhe de versão; confirmação para ativar nova referência.  
**Validação:** provider permitido; versão não vazia; custos inteiros >= 0; sem decimais.

### ADM-05 — TomTom quota

**Objetivo:** ajustar a configuração global sem confundir limite com consumo.  
**APIs:** GET/PUT `/settings/tomtom-quota`.  
**Campos:** `maxCallsPerPeriod` (`null` ilimitado, `0` nega chamadas), `periodDays` entre 1 e 366.

**UX:** bloco de configuração, explicação da unidade/período e estado “consumo global não exposto por API” até existir endpoint.  
**Estados:** configured, unlimited, zero allowance, validation error, save success/error, CSRF/forbidden.

### ADM-06 — Usage & subscriptions

**Objetivo:** operar usage e subscrições de um utilizador escolhido com segurança.  
**APIs:** GET usage, POST activate, POST cancel.  
**Bloqueio atual:** não existe listagem/pesquisa de utilizadores; a página só pode ser implementada após endpoint de descoberta ou fluxo de ID aprovado.

**Quando desbloqueada:** mostrar plano/subscrição/período, uso por provider, resultados, reservas, chamadas e custos; ativar/cancelar com confirmação, motivo e auditoria.

### ADM-07/08/09 — Users, Audit, Payments

São páginas de decisão de produto/backend, não páginas implementáveis com o contrato atual. Devem permanecer fora do primeiro incremento até o proprietário aprovar escopo, permissões, dados expostos e política de auditoria/billing.

## 4. Fluxos principais

### Resolução de intervenção

`Overview → Interventions → selecionar item → ler estado/evidência → escolher decisão → introduzir evidência → confirmar → POST CSRF → sucesso ou conflito → atualizar lista`

Não há ação de retry automático. Se houver `409`, manter o inspector aberto, marcar “estado desatualizado” e pedir refresh.

### Alteração de plano

`Plans → selecionar plano → editar campo/limite → validar → confirmar impacto → PATCH/PUT → sucesso → atualizar detalhe e lista`

### Atualização de pricing

`Provider pricing → nova versão → validar inteiros micro-USD → confirmar → POST → mostrar versão criada e fonte da alteração`

### Atualização de quota TomTom

`TomTom quota → carregar configuração → alterar limite/período → explicar null/zero → confirmar → PUT → mostrar estado salvo`

## 5. Matriz de estados

| Trigger | Origem | Estado alvo | Feedback | Recuperação |
|---|---|---|---|---|
| Entrada admin | qualquer | loading session | skeleton shell | login/forbidden |
| GET falha | página | error | mensagem inline | tentar novamente |
| GET retorna vazio | tabela | empty | sem registos pendentes | voltar ao overview |
| POST resolve | intervention | submitting | botão bloqueado | aguardar resposta |
| POST resolve 409 | intervention | conflict | estado mudou | atualizar dados |
| POST resolve 200 | intervention | success | status e toast | próxima intervenção |
| PUT inválido | pricing/quota | validation | erro junto ao campo | corrigir campo |
| PATCH/POST 403 | qualquer mutação | forbidden | sessão/permissão | recarregar sessão |
| dados ausentes | overview/quota | unavailable | “não exposto pela API” | não inventar métrica |

## 6. Navegação mobile

Sidebar como drawer com foco; filtros em faixa horizontal; tabelas mantêm colunas de prioridade; detalhe abre bottom sheet. Ações sensíveis continuam visíveis e não ficam apenas num menu hover.

## 7. Decisões pendentes do proprietário

1. Escolher Operational Signal Room ou Editorial Ledger.
2. Aprovar `/admin` como área dedicada, em vez de incorporar na SPA do utilizador.
3. Decidir se a primeira entrega inclui apenas APIs existentes ou também endpoints de utilizadores/auditoria/dashboard.
4. Definir se custos aparecem somente em micro-USD ou com conversão indicada.
5. Definir política de motivo obrigatório para ativar/cancelar subscrição.

