# Fase 8 — Critérios de aceitação

**Aplicação:** Parte 2, após aprovação desta Parte 1.  
**Regra:** não considerar concluída uma capacidade que não tenha API real, estado de erro e evidência de teste.

## A. Escopo e segurança

- [ ] `/admin` só é acessível a sessão ativa, role `admin` e email verificado.
- [ ] Não-admin recebe 403; sessão ausente recebe 401/redirect coerente.
- [ ] Cada POST/PUT/PATCH envia CSRF e trata 403 sem expor dados.
- [ ] Nenhuma credencial de provider ou payload sensível chega ao browser.
- [ ] Não há alterações em migrations, Render ou dados sem aprovação separada.

## B. Contratos e dados

- [ ] Cada campo renderizado tem origem numa resposta `/api/admin` documentada.
- [ ] `null` de quota é apresentado como “Ilimitado” e zero como “Sem chamadas permitidas”.
- [ ] Micro-USD é rotulado como micro-USD e aceita apenas inteiros.
- [ ] Quota de pesquisas, quota de leads e uso de provider permanecem visualmente separados.
- [ ] `dataforseo` não é oferecido numa ação que o endpoint não aceite.
- [ ] Não existem KPIs globais, utilizadores, pagamentos, auditoria ou gráficos inventados.

## C. Interventions

- [ ] A página carrega as listas TomTom e search-quota com estados independentes.
- [ ] Uma tabela vazia diz que não há intervenções pendentes.
- [ ] O detalhe mostra motivo, estado e referências retornadas sem fabricar IDs.
- [ ] A resolução exige decisão válida, tipo de evidência e texto com pelo menos 20 caracteres.
- [ ] O botão fica bloqueado durante submissão e não há retry automático.
- [ ] Sucesso atualiza a lista; 409 mostra conflito e permite refresh; 401/403 mostram perda de acesso.
- [ ] A decisão e o risco são confirmados antes da mutação.

## D. Plans & limits

- [ ] Lista, criação e edição usam os endpoints reais.
- [ ] Limites por provider são editáveis somente se o contrato aceitar o provider.
- [ ] Validações de preço, moeda, quotas e estado ocorrem antes do request.
- [ ] Erro do backend permanece visível no campo/região apropriado.
- [ ] O detalhe não apresenta histórico ou auditoria que a API não devolva.

## E. Provider pricing

- [ ] A tabela mostra provider, versão, custo unitário, custo fixo, ativo e efetividade quando fornecidos.
- [ ] Custos decimais, negativos ou versão vazia são rejeitados.
- [ ] A UI não converte nem arredonda micro-USD sem regra aprovada.
- [ ] Upsert/duplicação e erro de conflito têm estado explícito.

## F. TomTom quota

- [ ] A configuração atual é carregada sem confundir-se com telemetria.
- [ ] `periodDays` aceita somente inteiros de 1 a 366.
- [ ] `maxCallsPerPeriod` aceita inteiro >= 0 ou null.
- [ ] A ausência de consumo global aparece como limitação da API, não como zero.
- [ ] Sucesso, erro, CSRF e sessão expirada são verificáveis.

## G. UX e visual

- [ ] Canvas, surfaces, borders, Inter, sidebar, topbar, raios e acid-lime seguem o design system aprovado.
- [ ] A fila de intervenção é mais proeminente que configuração secundária.
- [ ] Não há bento grid genérico, glows, gradients, pill soup ou KPI wallpaper.
- [ ] Componentes repetidos usam tokens e variantes, não estilos copiados.
- [ ] Loading, empty, error, success, blocked, conflict e stale são distinguíveis.

## H. Acessibilidade e responsividade

- [ ] Navegação, tabelas, formulários, drawers e dialogs são operáveis por teclado.
- [ ] Foco entra, permanece e regressa corretamente em dialogs/drawers.
- [ ] Estados não dependem apenas de cor; têm texto/ícone/estrutura.
- [ ] Contraste é verificado para texto, estados e focus ring.
- [ ] 320px, 375px, 768px e desktop não têm clipping horizontal indevido.
- [ ] Tabelas preservam scanning em mobile e usam detalhe/bottom sheet para campos secundários.
- [ ] `prefers-reduced-motion` desativa transições não essenciais.

## I. Testes e entrega

- [ ] Testes de contrato cobrem 401/403/CSRF, sucesso, vazio, 404, 409 e erro de servidor.
- [ ] Testes de UI cobrem cada mutação e estados de carregamento/erro.
- [ ] `npm test` passa sem modificar testes existentes para esconder falhas.
- [ ] Browser verification cobre Overview, Interventions, Plans, Pricing e TomTom quota em desktop/mobile.
- [ ] `git diff --check` passa.
- [ ] O estado Git final identifica claramente apenas ficheiros autorizados da Parte 2.

## J. Critério de aprovação do proprietário

Antes de implementar, o proprietário deve aprovar explicitamente:

1. Direção visual Operational Signal Room ou Editorial Ledger.
2. `/admin` como área dedicada.
3. Primeiro escopo: APIs existentes apenas ou APIs novas.
4. Tratamento de Usage/Subscriptions sem descoberta de utilizadores.
5. Exposição de custos e política de auditoria.

