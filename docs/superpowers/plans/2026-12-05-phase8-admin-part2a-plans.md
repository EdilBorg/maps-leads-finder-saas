# Plan: Phase 8 Part 2A Admin Foundation and Plans & Limits

> **For the implementer:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task by task.

## Goal

Replace the existing Plans placeholder with a modular, accessible vanilla-JavaScript module backed exclusively by the existing admin plan APIs, while preserving Overview and Interventions.

## Constraints and review focus

- Work only in `feat/phase8-admin-part2a-plans`, based on the merged Part 1.
- No backend, schema, migration, dependency, production, or main-branch changes.
- Use only the four existing plan endpoints and the existing CSRF-aware API client.
- Preserve Operational Signal Room styling and escape all API-controlled content.
- No retries for administrative mutations; prevent duplicate submissions in the UI.

## Implementation tasks

### Task 1: Lock down real contracts with behavior tests

Files: create `tests/adminPlans.unit.test.js`.

- Test the API client plan methods and exact URL/method/body behavior, including CSRF on mutations.
- Test plan and limit payload validation, accepted zero/null semantics, empty responses, and unknown-field exclusion.
- Test rendering escapes dynamic plan/provider values and produces loading, empty, error, and data states.
- Test duplicate-submit locking and error preservation behavior through exported controller helpers.
- Run the focused test file first and confirm the new assertions fail before implementation.

### Task 2: Add modular plan presenters/controller

Files: create `public/admin/js/admin-plans.js`.

- Export pure validation, payload, formatting, and rendering helpers through CommonJS/browser-global UMD.
- Implement a controller with `load`, `openCreate`, `openEdit`, `submitPlan`, and `submitLimit` behavior.
- Use the existing API client only; refresh after successful mutations, preserve fields on failure, surface 401/403/409/5xx clearly, and lock each submit button while pending.
- Render only provider codes accepted by the current `planService` contract and preserve null/zero/positive values.
- Use existing `escapeHtml`, `inlineState`, `tableShell` primitives and native dialog semantics.

### Task 3: Wire the Plans route without changing other modules

Files: modify `public/admin/index.html`, `public/admin/js/admin-app.js`, `public/admin/css/admin.css`.

- Load the new module before `admin-app.js`.
- Mount it only for the `plans` route and invalidate/reload it through the existing refresh action.
- Keep pricing and TomTom quota explicitly blocked for Part 2.
- Add only the layout rules needed for plan forms/limit controls and preserve responsive behavior.

### Task 4: Verify regression safety

- Run focused admin frontend, access, and existing relevant tests with concurrency 1.
- Run syntax checks for every changed JavaScript file and `git diff --check`.
- Review the diff for scope, security, escaping, CSRF, duplicate submits, and absence of backend/config/package changes.
- Commit and push only after fresh verification; stop at Part 2A.
