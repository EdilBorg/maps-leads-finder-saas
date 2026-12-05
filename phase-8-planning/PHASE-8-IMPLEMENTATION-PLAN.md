# Fase 8 — Plano de implementação do painel administrativo

> **Para agentes de implementação:** executar somente após aprovação explícita da Parte 1. Aplicar TDD/verification gates antes de cada etapa.

**Objetivo:** criar uma área administrativa Mapleads profissional, segura e coerente com as APIs reais, começando por intervenções, planos/limites, pricing e quota TomTom.

**Arquitetura:** rota HTML dedicada `/admin`, frontend vanilla isolado em `public/admin/`, tokens partilhados com `public/css/tokens.css`, adapter de API admin e componentes DOM reutilizáveis. Nenhum framework novo.

**Spec:** `phase-8-planning/PHASE-8-UX-SPECIFICATION.md`, `PHASE-8-DESIGN-SYSTEM.md` e `PHASE-8-ARCHITECTURE.md`.

## Restrições globais

- Não alterar o painel de utilizador sem necessidade comprovada.
- Não introduzir React/Vue/Angular, migrations ou dados mockados em runtime.
- Usar apenas APIs existentes, salvo endpoints adicionais aprovados.
- Preservar `requireAdmin`, CSRF, multi-tenant boundaries e credenciais server-side.
- Não mostrar utilizadores, pagamentos, auditoria ou KPIs agregados sem contrato backend.
- Não confundir unidades de pesquisa, leads entregues e uso financeiro/provider.

## Ficheiros previstos

### Criar

- `public/admin/index.html` — shell e regiões sem lógica de domínio.
- `public/admin/js/admin-api.js` — fetch, CSRF, envelopes e erros.
- `public/admin/js/admin-app.js` — navegação, estado e composição.
- `public/admin/js/admin-components.js` — tabela, drawer, estados, diálogos, quotas.
- `public/admin/css/admin.css` — estilos admin que importam tokens.
- `tests/adminRoutes.contract.test.js` — contratos HTTP/permissionamento, se a infraestrutura de teste permitir.
- `tests/adminFrontend.unit.test.js` — checks leves de markers/estados/contratos.

### Modificar, somente com aprovação

- `src/app.js` — rota `/admin` e gate admin.
- `src/routes/admin.js` — apenas para contratos adicionais aprovados ou extração de serviços.
- `public/css/tokens.css` — somente tokens novos justificados.
- `package.json` — não previsto; nenhuma dependência é necessária.

## Ordem das tarefas

### Tarefa 1 — Congelar contrato e permissões

- Confirmar endpoints, respostas e códigos de erro com testes/mocks.
- Confirmar que todas as mutações exigem CSRF.
- Decidir catálogo de providers e scope de `dataforseo`.
- Resultado: matriz de contrato sem ambiguidade.

### Tarefa 2 — Criar shell isolado

- Criar `/admin` protegido por autenticação/admin.
- Criar sidebar, topbar, landmarks, headings, drawer mobile e logout/estado de sessão.
- Testar 401, 403, sessão expirada, keyboard focus e viewport mobile.

### Tarefa 3 — Criar camada de estado/API

- Implementar `admin-api.js` com `get`, `post`, `patch`, `put`, CSRF e erro normalizado.
- Suportar loading/error/empty/stale/conflict sem retry automático de mutações.
- Testar `ok`, `error`, `code`, 401/403/404/409 e network failure.

### Tarefa 4 — Implementar Interventions

- Carregar as duas listas em paralelo, com falha independente.
- Criar tabela, inspector e `EvidenceForm`.
- Mapear códigos `INTERVENTION_*` e `SEARCH_QUOTA_INTERVENTION_*` para estados visíveis.
- Testar evidência mínima, confirmação, sucesso, conflito e refresh.

### Tarefa 5 — Implementar Plans & limits

- Criar tabela/detalhe e formulários de plano/limites.
- Validar limites, moeda, provider e estados ativos antes do request.
- Testar criação/edição/limites, erro de contrato e atualização otimista proibida.

### Tarefa 6 — Implementar Provider pricing

- Mostrar versões em micro-USD e unidade explícita.
- Validar inteiros, custos não negativos, versão e provider.
- Testar criação, duplicação/upsert e erro de validação.

### Tarefa 7 — Implementar TomTom quota

- Mostrar configuração atual e semântica `null`/`0`.
- Separar claramente configuração de consumo não exposto.
- Testar 1–366 dias, ilimitado, zero, erro e sucesso.

### Tarefa 8 — Overview operacional

- Compor apenas blocos reais; sem KPI global inventado.
- Priorizar intervenções e links para páginas operacionais.
- Testar falha parcial, filas vazias e loading independente.

### Tarefa 9 — Usage/subscriptions somente se desbloqueado

- Só iniciar depois de endpoint/fluxo de descoberta de utilizador aprovado.
- Se aprovado, criar seleção segura, usage por período e confirmação reforçada para activate/cancel.

### Tarefa 10 — Verificação visual e acessibilidade

- Browser desktop/mobile; verificar 320/375/768/1280/200% zoom.
- Verificar foco, Escape, drawer, tabela, inspector, toasts, reduced motion, contraste e overflow.
- Executar `npm test` e testes direcionados; revisar diff e status.

## Dependências e riscos

| Risco | Impacto | Mitigação |
|---|---|---|
| Falta de endpoint dashboard | KPIs falsos | Overview composto ou bloqueado |
| Falta de descoberta de utilizador | Usage/subscrição inoperáveis | Endpoint aprovado ou adiar |
| Drift de providers | Limites/pricing inconsistentes | catálogo único antes de editar |
| Conflitos transacionais | dano de quota | tratar 409 e nunca retry de mutação |
| Auditoria incompleta | baixa rastreabilidade | não prometer audit log consultável |
| Tabelas mobile | perda de scanning | scroll + inspector, não cards automáticos |
| SPA sem deep-link | operação lenta | `/admin` dedicado e rota por hash/URL aprovada |
| CSS duplicado | regressão visual | limitar escopo e consolidar só com aprovação |

## Critério de conclusão da Parte 2

Parte 2 só termina quando todas as páginas aprovadas têm contrato real, estados loading/error/empty/success, acessibilidade verificada, testes direcionados e validação browser desktop/mobile. Páginas bloqueadas devem permanecer explicitamente fora do produto e não podem ser simuladas.

