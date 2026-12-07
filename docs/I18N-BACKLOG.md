# I18N Backlog

Status: **native multilingual is not implemented yet**. This file records the
known hardcoded-language debt so it can be removed systematically.

> TODO (recorded 2026-12-07): minimal i18n skeleton is intentionally deferred.
> Planned boundary: `app.locale`, `zh-CN`/`en` catalogs, user-facing cards and
> commands first, prompts externalized afterward. Keep Chinese test fixtures;
> they simulate real Feishu input.

## Current state

- Many user-visible strings are hardcoded Chinese.
- Many model prompts and prompt fragments are hardcoded Chinese.
- Some recognition/parse paths use Chinese keyword regex.
- Locale is not currently a first-class runtime/config value.
- The project has only a partial alias-recognition cleanup; it is not fully i18n.

## Known debt by area

### User-facing Feishu cards and text

- `src/adapters/feishu/cards.ts`
  - approval / notification / reply-management / permission card labels
  - buttons, status labels, empty states, resolution labels
- `src/core/reply-service.ts`
  - approval summary labels
  - fallback draft text
  - owner-facing reply text
- `src/core/notification-service.ts`
  - owner notification fallback text
- `src/core/recovery-service.ts`
  - recovery notices
- `src/core/task-service.ts`
  - candidate task card text and action labels
- `src/core/scan-service.ts`
  - filter failure cards, owner digest labels
- `src/core/owner-group-admin-service.ts`
  - group/profile/target query responses
- `src/core/owner-task-admin-service.ts`
  - task admin responses
- `src/core/workspace-admin-service.ts`
  - workspace/diagnosis responses
- `src/setup/wizard.ts`
  - setup/doctor CLI text
- `src/cli.ts`
  - usage and status text

### Command parsing

- `src/core/owner-command.ts`
  - Chinese command aliases and help text
- `src/core/owner-command-service.ts`
  - Chinese help / response text
- `src/core/runtime.ts`
  - natural-language intent and admin regexes

### Prompts and analysis instructions

- `src/core/relevance.ts`
  - filter/system prompt is Chinese
- `src/core/prompts.ts`
  - task analysis prompt is Chinese
- `src/core/reply-service.ts`
  - reply/system prompts and rules are Chinese
- `src/core/member-profile-service.ts`
  - member profile prompt is Chinese
- `src/core/runtime.ts`
  - rolling summary, DM summary, group summary and other prompts are Chinese
- `src/core/context-service.ts`
  - injected context labels are Chinese

### Internal/operational text

- Logs, audit detail messages and some error text are mixed Chinese/English.
  Decide whether internal logs should become English-only or stay localized.

## Target design

1. Add `app.locale` (or per-chat/owner locale) as an explicit config value.
2. Add a message catalog:
   - keys are stable English identifiers
   - values live in `zh-CN`, `en`, and future locale resources
   - no user-facing Chinese/English inline in business logic
3. Add prompt templates:
   - system instructions and output constraints are locale resources
   - message data stays in its original language
   - model output language follows the current conversation, not a hardcoded
     Chinese/English rule
4. Commands:
   - structured `/` commands remain primary
   - localized aliases are config/catalog entries, not regex logic
5. Keep JSON field names and internal protocol keys in English.
6. Add tests for:
   - locale selection and fallback
   - catalog key coverage
   - no missing keys on cards/commands
   - source-language analysis behavior

## Suggested migration order

1. Feishu cards and approval/notification text
2. Setup/doctor/CLI text
3. Owner commands and task/workspace admin replies
4. Reply/notification/recovery text
5. Filter and analysis prompts
6. Remaining logs and internal messages

## Do not

- Do not add new inline Chinese or English user-facing strings.
- Do not decide relevance by Chinese/English keyword tables.
- Do not claim native multilingual support until the catalog and prompt
  externalization are complete.
