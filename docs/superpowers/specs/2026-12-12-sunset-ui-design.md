# Web UI on Sunset UI

**Goal:** restyle the web app (`apps/web`) with `@coditas-ai/sunset-ui` components. Keep the current layout,
every screen, and every control. Minimal look. No backend changes.

## Hard constraints

- **Frontend only.** Nothing under `apps/server`, `apps/cli` or `packages/` changes. `apps/web/src/api.ts`
  stays as it is (same calls, same types).
- **Same layout.** Run list on the left, page content on the right, a bar above the content. Same routes
  (`#/new`, `#/runs/:id`, `#/metrics`, `#/mcp`). (Decided: the brand moves into Sunset's sidebar header.)
- **Same features.** Every button, field, tab, notice, hint and confirmation that exists today stays. Only
  how each one looks changes.
- **Sunset's rules.** No `className`/`style` on Sunset components; layout comes from our own wrapper
  elements or Sunset's layout components. Everything renders inside `SunsetProvider theme="system"` (keeps
  today's light/dark-follows-system behaviour). Import `styles.css` and `base.css`.

## Shell

- Sunset `SidebarProvider` + `Sidebar` (full height, 300px, collapsible to an icon rail) + `SidebarInset`
  for the content. Decided with the user over keeping our own grid shell.
- Sidebar header: `SidebarBrand` "Software Factory".
- `TopBar` above the content: the current page's name on the left, the model as a `Badge` on the right.
- Run list (in the sidebar):
  - "New run" primary `Button`, with "Metrics" and "MCP" as `Button`s (`secondary` when active, `ghost`
    otherwise) and Phosphor icons.
  - Runs/Archive switch: `Tabs` (or `ToggleGroup`) with counts.
  - Each run: a plain button row (title clamped to 2 lines; status `Badge` + time below), highlighted when
    open.
  - Empty list: `Empty`. Token/load errors: `Alert` (destructive).
  - Footer bulk actions: full-width `Button` (`outline`; `destructive` for "Delete archived").
- `window.confirm` for archive-all, delete-archived, delete-run and remove-MCP-server becomes `AlertDialog`
  (same wording). The `window.alert` for a failed delete becomes a `toast.error`.

## Component mapping

| Today | Sunset |
|---|---|
| `.card` | `Card` / `CardHeader` / `CardTitle` / `CardDescription` / `CardContent` / `CardFooter` |
| `.btn`, `.btn.primary`, `.btn.danger` | `Button` (`default`, `outline`/`ghost`, `destructive`) |
| `StatusPill`, `.pill` | `Badge` with a variant per tone (running/ok/warn/bad/accent/neutral) |
| `.error` | `Alert variant="destructive"` |
| `.notice.ok` / `.notice.warn` | `Alert` (info / warning) |
| `label.field` + input/textarea/select + hint | `Field` + `Label` + `Input` / `Textarea` / `Select` + description |
| radio options in question cards | `RadioGroup` (each option: label, recommended `Badge`, trade-offs line) |
| checkboxes (trust repo, show tool calls, draft PR, MCP agents) | `Checkbox` with `Label` |
| run tabs (Activity, Brief & plan, …, Status) | `Tabs`. Greyed-out empty tabs stay disabled with the reason as a `Tooltip`. |
| Brief & plan `<details>` sections | `Accordion` (multiple open; Task and Requirements open by default) |
| `table.list` (plan units, commits, metrics tables) | `Table` |
| Metrics tiles | `StatCard` row |
| Metrics hand-drawn SVG bar chart | `ChartContainer` + recharts `BarChart`, same data, hover tooltip and click-to-open-run |
| Metrics / MCP range and mode switches | `ToggleGroup` / `Tabs` |
| status report `<pre>` | `CodeBlock` (Copy button kept) |
| "Enter to send" chip | `Kbd` |
| loading states | `Spinner` / `PageState` |
| page heading on MCP / Metrics | `PageHeader`-style `Card` header with title, description and action |
| the "Not fully validated" baseline warning | `Alert variant="destructive"` |

## Kept custom (styled with Sunset tokens, not Sunset components)

These are dense, specialised views no Sunset component covers. They keep their markup and logic, and their CSS
switches to Sunset's colour, radius and font tokens (`tokens.css`) so they match:

- **Stage timeline** (clickable phase chips with done/active/failed and ×N restarts). Sunset's `Stepper` and
  `Timeline` don't do clickable filter chips with restart counts. Chips become `Toggle`s if their states fit,
  otherwise stay custom.
- **Activity log** (monospace, colour per line type, expandable "output"/"more").
- **Diff view** (per-file header with +/−, line colouring).
- **Review findings** (severity left border).

## Decision cards

The cards at the bottom of a run (needs input, escalated, review commits, push, pushed, retry) become `Card`s
with a tone: a coloured `Badge` or icon in the header instead of today's emoji and gradient border. Content and
buttons stay the same. The "type the branch name to confirm" push guard stays.

## Out of scope

- No new screens, no removed controls, no changed wording beyond replacing emoji with icons.
- No changes to routing, polling, the event stream or `api.ts`.
- No theme toggle (Sunset's `ThemeToggle` is off in this release; the app follows the system theme as now).

## Verification

- `npm run typecheck` and `npm run web:build` pass; `npm test` still passes (no backend change).
- Run the app (`npm run web:demo` / `factory serve`) and walk every screen in light and dark: new run (both
  steps), run view (every tab, phase filter, instruction composer), each decision card the demo can reach,
  archive/restore/delete flows, Metrics (all ranges, chart hover and click), MCP (add local/remote/JSON, edit,
  test, enable/disable, remove).
- Check the dev console for `[sunset-ui] … dropped` warnings: there should be none.
