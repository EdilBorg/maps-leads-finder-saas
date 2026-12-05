# Fase 8 — Design system proposto

**Direção recomendada:** Mapleads Operational Ledger  
**Estado:** proposta, pendente de aprovação  
**Referências visuais:** `visual-references/operational-signal-room.jpg` e `visual-references/editorial-ledger.jpg`

## 1. Princípio de design

O painel deve ser uma estação de operação, não um dashboard de marketing. A primeira pergunta da interface é “o que precisa de decisão e qual é o risco?”, seguida por “que configuração ou limite posso alterar com segurança?”. A fila de intervenções é a superfície primária; planos, pricing e quota global são superfícies de configuração; usage/subscrições só aparecem quando o backend fornece um utilizador e período inequívocos.

## 2. Tokens preservados

| Função | Token | Valor |
|---|---|---|
| Canvas | `--surface-canvas` | `#08090a` |
| Panel | `--surface-panel` | `#0f1011` |
| Elevated | `--surface-elevated` | `#161718` |
| Border | `--color-graphite` | `#23252a` |
| Texto primário | `--color-mist` | `#d0d6e0` |
| Texto secundário | `--color-fog` | `#8a8f98` |
| Ação primária | `--color-acid-lime` | `#e4f222` |
| Sucesso | `--color-pulse-green` | `#27a644` |
| Erro | `--color-coral-red` | `#eb5757` |
| Informação | `--color-signal-teal` | `#02b8cc` |

Não adicionar uma nova paleta cromática. A cor nunca deve ser o único significado de estado: cada status deve combinar texto, ícone/marker e, quando aplicável, borda.

## 3. Tipografia e densidade

- Inter, com fallback do token existente.
- Título de página: 24–32px, peso 500/510, line-height 1.25.
- Títulos de região: 16–20px, peso 500.
- Corpo e células: 13–15px; nunca reduzir dados operacionais a 10px.
- Labels/metadados: 11–12px, contraste mínimo verificável.
- UUIDs, pricing version e códigos técnicos: `--font-mono`, apenas onde melhoram leitura.
- Base de espaçamento 4px; 8px para elementos próximos, 16px para grupos, 24px para painéis.
- Densidade compacta, mas com alvos de toque de pelo menos 40px em mobile.

## 4. Geometria e layout

- Sidebar: 220px desktop; drawer acessível em mobile.
- Topbar: 52px; título, contexto de sessão e ações de página.
- Conteúdo: max-width 1200px, padding 20–24px.
- Cards/painéis: 12px de raio, border 1px `#23252a`, sem glow.
- Botões/campos: 6px de raio, altura mínima 36px desktop e 40px mobile.
- Tabela: linhas 44–52px, cabeçalho sticky quando houver scroll, alinhamento numérico à direita.
- Inspector: drawer lateral desktop; modal/bottom sheet mobile.
- Um único CTA acid-lime por contexto; ações destrutivas são outline/danger, não lime.

## 5. Componentes reutilizáveis

| Componente | Uso | Estados obrigatórios |
|---|---|---|
| `AdminShell` | Todas as páginas | loading session, unauthorized, mobile drawer, active nav |
| `AdminPageHeader` | Todas | título, descrição, ação primária opcional, stale/error |
| `DataTable` | intervenções, planos, pricing | loading skeleton, empty, error, selected, overflow, row action |
| `FilterBar` | apenas filtros suportados pela API | default, active, disabled, reset |
| `StatusMarker` | estados operacionais | pending, open, active, resolved, expired, blocked, error |
| `InspectorDrawer` | detalhe de plano/intervenção | closed, loading, loaded, conflict, stale, save success/error |
| `ConfirmDialog` | mutações sensíveis | initial, submitting, success, error, focus trap, Escape |
| `EvidenceForm` | resolução de intervenção | invalid action, missing evidence, invalid evidence, submitting |
| `QuotaMeter` | limites fornecidos | configured, unlimited, zero allowance, unavailable |
| `InlineState` | loading/error/empty/blocked | mensagem, causa, ação de recuperação |
| `Toast/StatusRegion` | feedback assíncrono | success, error, `aria-live` |

## 6. Regras de interação

- Toda mutação deve pedir CSRF, desativar o botão durante submissão e recarregar a fonte afetada após sucesso.
- `409` deve ser apresentado como conflito de estado, não como erro genérico; oferecer “Atualizar dados”.
- Resolver intervenção exige escolher decisão e tipo de evidência; o botão primário só fica ativo com evidência válida.
- Campos micro-USD mostram unidade explicitamente e rejeitam decimais antes do envio.
- `null` na quota TomTom aparece como “Ilimitado”; `0` como “Sem chamadas permitidas”.
- Não introduzir filtros que o backend não recebe; se forem apenas filtros locais, documentar que são locais.
- Nenhuma ação pode ser um elemento visual inerte.

## 7. Estados e conteúdo

Mensagens de estado devem dizer o que aconteceu e o próximo passo:

- Loading: “A carregar intervenções…”
- Empty: “Não existem intervenções pendentes.”
- Error: “Não foi possível carregar as intervenções. Tentar novamente.”
- Conflict: “O estado mudou no servidor. Atualiza os dados antes de decidir.”
- Blocked: “Esta ação precisa de uma API administrativa ainda não disponível.”
- Success: “Intervenção resolvida e quotas atualizadas.”
- Not configured: “Não configurado”

Não exibir valores exemplificativos como se fossem dados reais.

## 8. Acessibilidade

- Landmarks: `aside`, `header`, `main`, `nav`; heading único por página.
- `aria-current` na navegação; foco move-se para o heading após mudança de página.
- Dialogs com foco inicial, focus trap, Escape e restauração de foco.
- Tabelas com `<caption>`, `<th scope>`, cabeçalho identificável e alternativa de detalhe para mobile.
- Estados assíncronos em `role=status` ou `role=alert`, sem anunciar cada atualização irrelevante.
- Contraste testado em texto primário/secundário, bordas e estados.
- `prefers-reduced-motion` para drawer, skeleton e toast.
- Ordenação e ações operáveis por teclado; não depender de hover.

## 9. Responsividade

- 768px: sidebar vira drawer; topbar mantém título e menu.
- 640px: filtros tornam-se scroll horizontal; ações secundárias descem para segunda linha.
- Tabelas não viram automaticamente cards: preservar colunas de prioridade com scroll e abrir inspector para restante.
- Inspector desktop vira bottom sheet/full-width mobile.
- Testar 320px, 375px, 768px, 1280px e zoom 200% na Parte 2.

## 10. Direções exploradas

### Operational Signal Room — recomendada

Intervenção-first, filas densas, estados operacionais e painéis de configuração secundários. Melhor alinhamento com o backend atual porque o maior fluxo real é resolver intervenções e editar configurações.

### Editorial Ledger — alternativa forte

Tabela principal com inspector lateral, regras editoriais e números tabulares. Excelente para planos/pricing/usage, mas corre o risco de sugerir um ledger financeiro mais amplo do que o backend atual suporta.

**Decisão pendente:** o proprietário deve escolher uma direção ou aprovar a recomendação. Até essa aprovação, nenhuma `global_style_contract` será marcada como confirmada.

