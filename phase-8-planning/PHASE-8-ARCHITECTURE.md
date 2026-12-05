# Fase 8 — Arquitetura técnica proposta

**Estado:** proposta, sem implementação nesta fase

## 1. Princípios

1. Preservar o monólito Node.js/Express e frontend HTML/CSS/JavaScript vanilla definidos em `SPECIFICATION.md`.
2. Separar a superfície admin da SPA do utilizador por rota e módulos de assets, sem introduzir React/Vue/Angular.
3. O frontend nunca deve possuir autoridade sobre role, quotas, pricing ou estados; a API/serviço/PostgreSQL continuam fontes de verdade.
4. Mutações admin usam CSRF, confirmação e atualização posterior da fonte.
5. Cada conceito mantém um owner: auth em `auth.js`, planos em `planService`, subscrições em `subscriptionService`, uso em `providerUsageService`, intervenções nos serviços respetivos.
6. Não esconder lacunas com dados mockados em produção.

## 2. Mapa de módulos atual

```text
src/app.js
  ├── /api/admin -> src/routes/admin.js
  │     ├── planService.js
  │     ├── subscriptionService.js
  │     ├── providerUsageService.js
  │     ├── tomtomInterventionService.js
  │     └── searchQuotaInterventionService.js
  ├── /api/billing -> src/routes/billing.js
  └── static public/ -> public/index.html + public/js/app.js + public/css/*
```

O novo frontend admin deve seguir a direção:

```text
/admin -> src/app.js gateAdmin -> public/admin/index.html
       -> public/admin/js/admin-app.js
       -> public/admin/css/admin.css (reutiliza public/css/tokens.css)
       -> /api/admin/*
```

O gate deve consultar o mesmo `loadUser`/`requireAdmin` e devolver redirect/403 coerente, sem confiar em flags fornecidas pelo browser.

## 3. Contrato cliente/API da primeira entrega

| Módulo | GET | Mutação | Fonte |
|---|---|---|---|
| Interventions | duas listas | dois POST resolve | `src/routes/admin.js:15-67` |
| Plans | `/plans` | POST/PATCH/PUT limit | `src/routes/admin.js:69-101` |
| Subscriptions | usage por user | activate/cancel | `src/routes/admin.js:103-135` |
| TomTom quota | settings | PUT settings | `src/routes/admin.js:137-180` |
| Pricing | `/pricing` | POST pricing | `src/routes/admin.js:182-226` |

O adapter frontend deve normalizar apenas envelope HTTP (`ok`, `error`, `code`, status) e preservar os campos de domínio. Não deve converter quota de pesquisas em quota de leads nem esconder `null`/zero.

## 4. Backend adicional necessário para completar o painel

Estas propostas não estão autorizadas nesta Parte 1; são dependências que precisam de aprovação explícita:

- `GET /api/admin/overview` para métricas agregadas e estado global.
- `GET /api/admin/users` e `GET /api/admin/users/:id` para descobrir utilizadores.
- `GET /api/admin/audit-logs` com filtros/paginação.
- `GET /api/admin/provider-usage/global` para consumo TomTom global e providers.
- `GET /api/admin/interventions/:id` para detalhe completo sem depender da lista.
- Contrato único de catálogo de providers, incluindo decisão sobre `dataforseo`.
- Serviços/owners para pricing, settings e audit em vez de SQL direto no router.

Não criar estes endpoints apenas para preencher ecrãs; cada um precisa de contrato, autorização, auditoria, testes e decisão sobre dados sensíveis.

## 5. Ownership e drift

O review arquitetural identificou SQL direto em `admin.js` para `audit_logs`, `system_settings` e `provider_pricing`. Para o futuro, o menor melhoramento é mover essas regras para serviços/owners próprios antes de ampliar a UI; isso reduz a superfície de mudança e evita que o router seja fonte paralela de política.

O catálogo de providers deve ter uma única fonte. Enquanto isso não for decidido, o frontend deve derivar a lista a partir da resposta de cada endpoint e apresentar incompatibilidades como erro de contrato, nunca como opção inventada.

## 6. Segurança

- `requireAuth` + `requireAdmin` + email verificado em todas as rotas admin.
- CSRF em todos os POST/PUT/PATCH.
- Sem credenciais de provider no frontend.
- Sem exposição de `raw_payload`, tokens ou dados desnecessários.
- Confirmação para alterações de limites, pricing, quota e resolução.
- Histórico de auditoria só depois de endpoint autorizado; não alegar que toda ação está auditada quando o código atual não o garante.
- Erros de persistência devem ser traduzidos no serviço, não interpretados pelo browser.

## 7. Testabilidade

Parte 2 deve adicionar, no mínimo:

- testes de contrato para cada rota admin consumida;
- testes de 401/403 e CSRF;
- testes de envelopes 404/409/422/500;
- testes do adapter para `null`, zero, micro-USD e estados de intervenção;
- testes de resolução sem retry automático;
- testes de teclado/foco e snapshots de estados críticos se a infraestrutura permitir;
- verificação manual/browser desktop e mobile.

## 8. Rollback e isolamento

O novo admin deve ser uma rota/asset isolado até os fluxos passarem. A remoção/desativação da rota admin frontend deve ser reversível sem tocar no painel de utilizador. Nenhum migration é necessário para a primeira entrega se o escopo ficar nos endpoints atuais.

