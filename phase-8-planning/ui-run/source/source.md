# Source bundle normalizado — Fase 8

## Fontes

- `README.md`
- `SPECIFICATION.md`
- `DESIGN.md`
- `src/app.js`
- `src/routes/admin.js`
- `src/routes/billing.js`
- `src/middleware/auth.js`
- `src/services/planService.js`
- `src/services/subscriptionService.js`
- `src/services/providerUsageService.js`
- `src/services/tomtomInterventionService.js`
- `src/services/searchQuotaInterventionService.js`
- migrations `001`, `003`, `014`, `016`, `021`, `024`, `025`, `028`
- frontend `public/index.html`, `public/js/app.js`, `public/css/tokens.css`, `public/css/main.css`, `public/css/main-extra.css`, `public/css/billing.css`
- testes admin/billing/quota/intervention

## Requisitos confirmados

- Frontend atual é HTML/CSS/JavaScript vanilla e pertence ao utilizador.
- Rotas admin existem em `/api/admin`, protegidas por admin verificado.
- Intervenções, planos, limites, pricing e quota TomTom têm contratos reais.
- Usage/subscrições exigem `userId`; não há descoberta admin.
- Não há UI admin, dashboard agregado, gestão de users, pagamentos admin ou auditoria consultável.
- Identidade visual e tokens Mapleads devem ser preservados.

## Restrições

- Parte 1 não altera código, migrations, APIs, banco, Render, branch principal ou imagens existentes.
- Dados não suportados devem ser representados como indisponíveis, nunca simulados.
- Parte 2 aguarda aprovação explícita.
