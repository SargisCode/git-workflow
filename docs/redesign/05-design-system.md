# 5. Design system

Tokens are in `desktop/renderer/tokens.css`, components in `components.css` and
`js/workspace/widgets.js`, the page layouts from the mockup in `views.css`. Dark and light follow the system or the chosen appearance.

## Type

| Token | Size / line | Use |
|---|---|---|
| `--text-page` | 16 / 24, 600 | Name of the page, name of the selected thing |
| `--text-section` | 15 / 22, 600 | Section and dialog titles |
| `--size-body` | 14 / 20 | Names, values, controls |
| `--size-small` | 13 / 20 | Secondary text, tables, help |
| `--size-caption` | 12 / 16 | Badges, tags, column heads, status bar |

Nothing that has to be read is below 12 px. Commands, paths, output and hashes use the monospace face.

## Colour

Semantic only: background, surface, border, text (primary, secondary, muted), accent, success,
warning, danger, info. Text and status colours reach 4.5:1 on every surface they are used on, and
control borders and focus rings 3:1, in both themes; `06-validation.md` has the measured values.
Each area has its own icon tile colour, defined in `js/modules.js`; the colour only decorates.
Status is always an icon and a word, never a colour alone.

## Space and shape

4, 8, 12, 16, 20, 24, 32, 40. Controls 32 px (28 in rows), radius 8; panels radius 12. A border
marks an independent group. Rows inside it are separated by spacing.

## Components

| Component | Rule |
|---|---|
| Button | One primary per region. Harsh actions sit in a menu, or are red in the confirming dialog |
| Icon button | Always has a tooltip and an accessible name |
| Tabs | Underlined; the only pattern for parts of a page. Arrow keys move |
| Segmented control | Only for two to four alternative views of the same list |
| Status | `pill(state)`; the same words everywhere |
| Table | For comparing. Sortable heads, group rows, scrolls inside its frame |
| Panel | Title, optional action, rows |
| Empty state | What belongs here, and the next action. Never twice on a page |
| Problem row | What happened, which resource, why, the next step; raw text on request |
| Dialog | Focus stays inside, Escape closes, focus returns |

## Motion

150 ms or less, for hover and opening. Off when the system asks for reduced motion.
