# Fase 8 — Auditoria do painel administrativo

**Estado:** Parte 1, proposta para aprovação do proprietário  
**Data:** 2026-12-05  
**Repositório:** `/home/borges/Documentos/maps-leads-finder-saas-limpo`

## 1. Limites da auditoria

Esta auditoria foi feita apenas com leitura do checkout, sem migrations, sem chamadas a PostgreSQL, sem deploy e sem alteração de código. Foram inspecionados o wiring Express, as rotas admin, os serviços, migrations, testes, HTML, JavaScript e CSS efetivamente servidos.

Não existem instruções `AGENTS.md`, `CLAUDE.md` ou `GEMINI.md` no repositório. A documentação relevante é `README.md`, `SPECIFICATION.md`, `DESIGN.md` e `docs/DOMAIN_MODEL.md`.

## 2. Proteção do checkout

- Diretório: `/home/borges/Documentos/maps-leads-finder-saas-limpo`
- Branch: `fix/dataforseo-tomtom-reconciliation`
- HEAD: `15fb5a8079f90e58c2c2c493e2c2b9901e8be24d`
- Modificados antes desta fase: `src/services/providers/tomtomProvider.js`, `src/services/searchEngine.js`
- Untracked antes desta fase: `app.js`, `index.html`, `quotaService.js`, `subscriptionService.js`, `clientQuotaView.unit.test.js`, `package-lock.json`
- Nenhum destes ficheiros foi alterado.
- Os ficheiros em `phase-8-planning/` são artefactos desta Parte 1; nenhum é código de runtime.

## 3. Arquitetura atual

| Camada | Evidência | Estado |
|---|---|---|
| Runtime | `src/server.js`, `src/app.js` | Node.js + Express |
| Frontend | `public/index.html`, `public/js/app.js` | HTML/CSS/JavaScript vanilla, SPA por secções `.view` |
| Sessão | `express-session` + `connect-pg-simple` | Sessão em PostgreSQL |
| Autorização admin | `src/middleware/auth.js:45-59` | `requireAuth` + role `admin` + email verificado |
| Rotas admin | `src/app.js:111-115`, `src/routes/admin.js` | API montada em `/api/admin` |
| Dados | migrations `001`–`028` | PostgreSQL, multi-tenant |
| UI admin | pesquisa em `public/` | Não existe |

`/` e `/index.html` servem `public/index.html` depois de uma verificação de sessão e email verificado (`src/app.js:86-102`). O frontend atual é exclusivamente de utilizador: Dashboard, Nova pesquisa, Resultados, Histórico, Leads guardados, Subscrição e Configurações (`public/index.html:23-30`). Não há `/admin`, view admin, router por URL nem chamadas frontend para `/api/admin`.

## 4. Capacidades administrativas confirmadas

### 4.1 Intervenções

- `GET /api/admin/tomtom/interventions` lista intervenções TomTom pendentes.
- `POST /api/admin/tomtom/interventions/:id/resolve` resolve com `confirm_sent` ou `confirm_not_sent`, tipo de evidência e evidência textual.
- `GET /api/admin/search-quota/interventions` lista intervenções de recuperação de quota de pesquisa.
- `POST /api/admin/search-quota/interventions/:id/resolve` resolve com as mesmas decisões e evidência.

As mutações exigem CSRF. A resolução é transacional, idempotente e pode ser bloqueada se a pesquisa ou execução remota ainda estiver ativa. Isto é um fluxo operacional sensível, não um CRUD simples.

### 4.2 Planos e limites

- `GET /api/admin/plans` lista planos e os limites associados.
- `POST /api/admin/plans` cria um plano.
- `PATCH /api/admin/plans/:id` atualiza um plano.
- `PUT /api/admin/plans/:id/limits/:provider` atualiza limites por fornecedor.

O modelo inclui preço, moeda, quotas de pesquisas/resultados, máximo por pesquisa, features e estado ativo. O serviço conhece `dataforseo`, `tomtom`, `apify` e `brightdata`, mas a rota de pricing aceita apenas `apify`, `brightdata` e `tomtom`; existe drift que impede a UI de assumir um catálogo único.

### 4.3 Subscrições e utilização

- `POST /api/admin/subscriptions/:userId/activate` ativa manualmente uma subscrição.
- `POST /api/admin/subscriptions/:id/cancel` cancela uma subscrição.
- `GET /api/admin/usage/:userId` retorna subscrição, período e uso por fornecedor.

As rotas exigem `userId`, mas não existe endpoint admin para pesquisar/listar utilizadores ou descobrir esse ID. Portanto, o fluxo de seleção de utilizador está bloqueado por backend adicional.

### 4.4 Pricing e quota global

- `GET /api/admin/pricing` lista pricing versionado por fornecedor.
- `POST /api/admin/pricing` cria/atualiza versão, em inteiros micro-USD.
- `GET /api/admin/settings/tomtom-quota` lê a configuração global TomTom.
- `PUT /api/admin/settings/tomtom-quota` altera `maxCallsPerPeriod` e `periodDays`.

`null` significa ilimitado e `0` significa quota zero. A rota expõe configuração, mas não expõe consumo global atual, reservas, eventos ou projeção.

## 5. O que não existe

Não há endpoints admin para dashboard agregado, utilizadores, suspensão/reativação, detalhe de utilizador, pagamentos globais, aprovação/rejeição de pagamentos, auditoria consultável, ativação/desativação de providers, gestão de credenciais, pesquisa administrativa global ou execução manual de reconciliação.

A especificação histórica menciona pagamento manual aprovado por administrador (`SPECIFICATION.md:124-127`), mas o código efetivo usa checkout PayZeno e webhook (`src/routes/billing.js:104-223`); os testes confirmam que não há rotas admin de aprovação/rejeição (`tests/payzenoSubscribe.unit.test.js:14-23`).

## 6. Estado visual atual

### Pontos a preservar

- Tokens já definidos em `public/css/tokens.css`.
- Canvas `#08090a`, panel `#0f1011`, elevated `#161718`, border `#23252a`.
- Inter, sidebar 220px, topbar 52px, cards 12px, controls 6px.
- Padrões `.btn`, `.card`, `.form-group`, `.input`, `.select`, `.data`, `.modal`, `.app-toast`, `.state-box`.
- Sidebar drawer abaixo de 768px e overflow horizontal para tabelas.
- `:focus-visible`, labels associadas, `aria-live`, `role=status`, `role=dialog` e `prefers-reduced-motion`.

### Problemas e riscos

1. **P1 — Superfície inexistente:** não há frontend admin nem contrato cliente/API.
2. **P1 — Catálogo de providers inconsistente:** `dataforseo` aparece no domínio, mas não é aceito no pricing admin.
3. **P1 — Auditoria fragmentada:** `audit_logs` e eventos de intervenção existem, mas não há endpoint de leitura; só ativação manual de subscrição grava no log genérico.
4. **P2 — Quotas com significados diferentes:** unidades de pesquisa, leads entregues e consumo de provider não podem ser apresentados como uma única quota.
5. **P2 — Descoberta de utilizadores ausente:** ativação/cancelamento/usage não podem ser operacionalizados a partir de `userId` sem API adicional.
6. **P2 — Quota TomTom sem telemetria global:** há configuração, mas não uso global consultável.
7. **P2 — Estados admin não normalizados:** não há cliente para conflitos `409`, dados obsoletos, estados bloqueados ou erro de permissão.
8. **P2 — Acessibilidade de modais incompleta:** não há evidência de focus trap, foco inicial, restauração de foco ou Escape em `public/js/app.js`.
9. **P2 — SPA sem deep-link:** `showView()` troca classes, mas não atualiza URL, histórico do browser, título do documento ou foco no heading.
10. **P3 — CSS de billing duplicado:** regras semelhantes em `public/css/main.css` e `public/css/billing.css` aumentam drift durante a implementação.

## 7. Matriz de capacidade

| Área | Estado | Pode entrar na Parte 2 agora? | Observação |
|---|---|---:|---|
| Intervenções pendentes | Existe | Sim | Lista limitada a 200; sem filtros/paginação server-side |
| Resolver intervenção | Existe | Sim | Requer evidência, confirmação e tratamento de conflitos |
| Planos | Existe | Sim | CRUD parcial, sem histórico de alterações |
| Limites por provider | Existe | Sim | Resolver drift de catálogo antes de editar |
| Usage por utilizador | Existe parcialmente | Bloqueado | Falta descoberta de utilizador |
| Ativar/cancelar subscrição | Existe parcialmente | Bloqueado | Falta seleção segura de utilizador |
| Provider pricing | Existe | Sim | Micro-USD inteiros; catálogo incompleto |
| Quota global TomTom | Configuração existe | Parcial | Falta consumo global para dashboard operacional |
| Dashboard agregado | Não existe | Bloqueado | Requer endpoint agregado ou composição explicitamente aprovada |
| Utilizadores | Não existe | Bloqueado | Requer API, permissões e critérios de pesquisa |
| Pagamentos admin | Não existe | Bloqueado | Billing efetivo é gateway/webhook |
| Auditoria consultável | Não existe | Bloqueado | Requer endpoint e política de escopo |

## 8. Decisão recomendada

Construir primeiro uma área `/admin` dedicada, com shell vanilla separado do painel de utilizador, consumindo apenas os endpoints já existentes. O primeiro corte navegável deve concentrar-se em Interventions, Plans & Limits, Provider Pricing e TomTom Quota. Usage e Subscriptions devem existir como páginas explicitamente bloqueadas até a descoberta de utilizador ser aprovada.

Não tratar a ausência de endpoint como problema visual. A UI deve mostrar “Bloqueado por falta de endpoint” apenas em notas internas/documentação ou, se o proprietário aprovar, como estado administrativo honesto; nunca simular dados.

## 9. Evidência principal

- `src/routes/admin.js:15-226`
- `src/middleware/auth.js:45-59`
- `src/app.js:86-115`
- `public/index.html:23-30`
- `public/css/tokens.css:9-89`
- `public/css/main.css:40-185, 201-474`
- `migrations/001_auth.sql:6-18`
- `migrations/003_domain_model.sql:5-192`
- `migrations/014_provider_quotas_and_usage.sql:2-90`
- `migrations/024_search_unit_quotas.sql:19-48`
- `migrations/028_search_quota_recovery_interventions.sql:3-28`
- `tests/requireAdmin.test.js:26-54`
- `tests/payzenoSubscribe.unit.test.js:14-23`

