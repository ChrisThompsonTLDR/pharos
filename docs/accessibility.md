# Keyboard and touch use

Every screen works without a mouse. `tests/e2e/keyboard.supported.spec.ts` drives the flows below with the keyboard only, compares the Tab order of each screen with the expected list, and opens every dialog. `scripts/docs.test.ts` fails when that spec does not press a key from a table below, and `scripts/dialogs.test.ts` fails when a dialog has no test. `tests/e2e/accessibility.supported.spec.ts` scans every screen with axe in light and dark at 1440 and 390 px.

No screen reader has been tested by hand.

## Keys that work everywhere

| Key | What it does |
| --- | --- |
| `Tab` | Moves to the next control in reading order: the header, the section tabs, then the screen. After the last control focus leaves the page. A table or chart that scrolls sideways is also a stop, so the arrow keys can scroll it. |
| `Shift+Tab` | Moves to the previous control. |
| `Enter` | Follows a link, presses a button, submits a form. |
| `Space` | Presses a button, toggles a checkbox. |
| `Escape` | Closes the open dialog, unless it is working. |

Focus is never dropped at the top of the page. When a control turns itself off while its request runs, focus comes back to it. When it is gone, focus moves to the message that tells the result, or to the heading of the screen.

## Dialogs

These open in place and behave the same way: cancel, resume, rewind, fork and delete a workflow, enqueue, send, the bulk actions, register and delete a queue, every schedule action, and delete a connection.

- Focus moves into the dialog when it opens.
- `Tab` and `Shift+Tab` go around inside the dialog and do not reach the page behind it.
- `Escape` closes it, except while it is working.
- Focus returns to the control that opened it.

## Login

| Key | What it does |
| --- | --- |
| `Tab` | Goes to the username, the password, then Sign in. |
| `Enter` | Signs in from a field or from the button. After a wrong password focus stays where it was. |

## Overview

| Key | What it does |
| --- | --- |
| `Tab` | Goes through the time range, the panels that scroll, and "Show as table" under the chart. |
| `Enter` | On a section tab, opens that screen. |

## Workflows

| Key | What it does |
| --- | --- |
| `Space` | On a filter, adds or removes it. On the checkbox of a row or on "Select all loaded", selects workflows for a bulk action. |
| `Enter` | In the search box, searches. On a workflow, opens its detail and moves focus there. On Close, returns to that workflow in the list. On Load more, moves to the first new workflow. On an action, opens its dialog. |
| `ArrowRight` | In the detail tabs, opens the next tab. |
| `ArrowLeft` | In the detail tabs, opens the previous tab. |
| `Home` | In the detail tabs, opens the first tab. |
| `End` | In the detail tabs, opens the last tab. |
| `ArrowDown` | In a field of a custom time range, lowers the chosen part of the date. |

A bulk action that asks for a typed count turns its confirm button on when the number matches.

## Queues

| Key | What it does |
| --- | --- |
| `Enter` | On Register queue, or on Enqueue or Delete in a row, opens the dialog. After the action focus moves to its result. |

## Schedules

| Key | What it does |
| --- | --- |
| `Enter` | On Create schedule or an action in a row, opens the dialog. After the action focus moves to its result. |

## Executors

The screen has no controls. The table is one stop when it holds rows.

## Audit log

| Key | What it does |
| --- | --- |
| `Enter` | In a filter field, applies the filters. On Clear filters, clears them. |

## Connections

| Key | What it does |
| --- | --- |
| `Enter` | On Add connection or Edit, opens the form and moves to its first field; Cancel returns to that button. On Check, checks the connection. On Delete, opens the dialog. |

## Users

| Key | What it does |
| --- | --- |
| `Enter` | In the create form, creates the user. On Reset password, opens the password field. On Delete, moves to Confirm delete; Cancel returns to Delete. |
| `Space` | On Confirm delete, deletes the user. |

## Account

| Key | What it does |
| --- | --- |
| `Enter` | Changes the password. |

## Touch

Below a window width of 1024 px every button, field, select, tab, checkbox and standalone link is at least 44 x 44 px. The rule is in `src/styles.css`, and `tapLink` in `src/components/responsive/touch.ts` holds it for links. Wider windows keep the dense layout. `tests/e2e/narrow-widths.supported.spec.ts` measures every screen at 390 and 768 px.
