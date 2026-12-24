import { expect, type Page, test } from '@playwright/test'
import { openScreen, prepareScreenData, type ScreenData, signIn } from './screen-data.ts'
import { screens } from './screens.ts'
import { pgIndependent } from './spec-set.ts'
import { loadStack } from './support.ts'

const sizes = [
  { width: 390, height: 844 },
  { width: 768, height: 1024 },
] as const

/**
 * A finding that is a known defect with its own ticket. The key is `<width> | <screen> | <kind> | <what>`
 * exactly as the failure message prints it. A known entry that no longer fails in the newest
 * supported project fails the test, so the list cannot go stale.
 */
const knownFailures: Record<string, number> = {
  '390 | Account | touch target | a "Audit log" is 74 x 35 px, needs 44': 227,
  '390 | Account | touch target | a "Executors" is 81 x 35 px, needs 44': 227,
  '390 | Account | touch target | a "Overview" is 75 x 35 px, needs 44': 227,
  '390 | Account | touch target | a "Queues" is 68 x 35 px, needs 44': 227,
  '390 | Account | touch target | a "Schedules" is 85 x 35 px, needs 44': 227,
  '390 | Account | touch target | a "Users" is 57 x 35 px, needs 44': 227,
  '390 | Account | touch target | a "Workflows" is 83 x 35 px, needs 44': 227,
  '390 | Account | touch target | button "Change password" is 313 x 31 px, needs 44': 227,
  '390 | Account | touch target | input "" is 313 x 35 px, needs 44': 227,
  '390 | Account | touch target | select "<run>" is <w> x 18 px, needs 44': 227,
  '390 | Audit log | touch target | a "Audit log" is 74 x 37 px, needs 44': 227,
  '390 | Audit log | touch target | a "Executors" is 81 x 35 px, needs 44': 227,
  '390 | Audit log | touch target | a "Overview" is 75 x 35 px, needs 44': 227,
  '390 | Audit log | touch target | a "Queues" is 68 x 35 px, needs 44': 227,
  '390 | Audit log | touch target | a "Schedules" is 85 x 35 px, needs 44': 227,
  '390 | Audit log | touch target | a "Users" is 57 x 35 px, needs 44': 227,
  '390 | Audit log | touch target | a "Workflows" is 83 x 35 px, needs 44': 227,
  '390 | Audit log | touch target | button "Apply filters" is 94 x 31 px, needs 44': 227,
  '390 | Audit log | touch target | button "Clear filters" is 93 x 31 px, needs 44': 227,
  '390 | Audit log | touch target | input "" is 151 x 35 px, needs 44': 227,
  '390 | Audit log | touch target | input "" is 221 x 35 px, needs 44': 227,
  '390 | Audit log | touch target | select "<run>" is <w> x 18 px, needs 44': 227,
  '390 | Connections | touch target | a "Audit log" is 74 x 35 px, needs 44': 227,
  '390 | Connections | touch target | a "Executors" is 81 x 35 px, needs 44': 227,
  '390 | Connections | touch target | a "Overview" is 75 x 35 px, needs 44': 227,
  '390 | Connections | touch target | a "Queues" is 68 x 35 px, needs 44': 227,
  '390 | Connections | touch target | a "Schedules" is 85 x 35 px, needs 44': 227,
  '390 | Connections | touch target | a "Users" is 57 x 35 px, needs 44': 227,
  '390 | Connections | touch target | a "Workflows" is 83 x 35 px, needs 44': 227,
  '390 | Connections | touch target | button "Add connection" is 115 x 33 px, needs 44': 227,
  '390 | Connections | touch target | button "Check <run>" is 76 x 35 px, needs 44': 227,
  '390 | Connections | touch target | button "Delete <run>" is 78 x 35 px, needs 44': 227,
  '390 | Connections | touch target | button "Edit <run>" is 62 x 35 px, needs 44': 227,
  '390 | Connections | touch target | select "<run>" is <w> x 18 px, needs 44': 227,
  '390 | Executors | touch target | a "Audit log" is 74 x 35 px, needs 44': 227,
  '390 | Executors | touch target | a "Executors" is 81 x 37 px, needs 44': 227,
  '390 | Executors | touch target | a "Overview" is 75 x 35 px, needs 44': 227,
  '390 | Executors | touch target | a "Queues" is 68 x 35 px, needs 44': 227,
  '390 | Executors | touch target | a "Schedules" is 85 x 35 px, needs 44': 227,
  '390 | Executors | touch target | a "Users" is 57 x 35 px, needs 44': 227,
  '390 | Executors | touch target | a "Workflows" is 83 x 35 px, needs 44': 227,
  '390 | Executors | touch target | select "<run>" is <w> x 18 px, needs 44': 227,
  '390 | Login | touch target | button "Sign in" is 308 x 33 px, needs 44': 227,
  '390 | Login | touch target | input "" is 308 x 35 px, needs 44': 227,
  '390 | Overview | touch target | a "<id>" is 252 x 17 px, needs 44': 227,
  '390 | Overview | touch target | a "Audit log" is 74 x 35 px, needs 44': 227,
  '390 | Overview | touch target | a "Executors" is 81 x 35 px, needs 44': 227,
  '390 | Overview | touch target | a "Overview" is 75 x 37 px, needs 44': 227,
  '390 | Overview | touch target | a "Queues" is 68 x 35 px, needs 44': 227,
  '390 | Overview | touch target | a "Schedules" is 85 x 35 px, needs 44': 227,
  '390 | Overview | touch target | a "Users" is 57 x 35 px, needs 44': 227,
  '390 | Overview | touch target | a "Workflows" is 83 x 35 px, needs 44': 227,
  '390 | Overview | touch target | select "<run>" is <w> x 18 px, needs 44': 227,
  '390 | Overview | touch target | summary "Show as table" is 339 x 21 px, needs 44': 227,
  '390 | Queues | touch target | a "Audit log" is 74 x 35 px, needs 44': 227,
  '390 | Queues | touch target | a "Executors" is 81 x 35 px, needs 44': 227,
  '390 | Queues | touch target | a "Overview" is 75 x 35 px, needs 44': 227,
  '390 | Queues | touch target | a "Queues" is 68 x 37 px, needs 44': 227,
  '390 | Queues | touch target | a "Schedules" is 85 x 35 px, needs 44': 227,
  '390 | Queues | touch target | a "Users" is 57 x 35 px, needs 44': 227,
  '390 | Queues | touch target | a "Workflows" is 83 x 35 px, needs 44': 227,
  '390 | Queues | touch target | button "Delete queue py-bulk" is 79 x 30 px, needs 44': 227,
  '390 | Queues | touch target | button "Delete queue py-orders" is 79 x 30 px, needs 44': 227,
  '390 | Queues | touch target | button "Delete queue py-reports" is 79 x 30 px, needs 44': 227,
  '390 | Queues | touch target | button "Delete queue screens-queue" is 79 x 30 px, needs 44': 227,
  '390 | Queues | touch target | button "Delete queue ts-bulk" is 79 x 30 px, needs 44': 227,
  '390 | Queues | touch target | button "Delete queue ts-orders" is 79 x 30 px, needs 44': 227,
  '390 | Queues | touch target | button "Delete queue ts-reports" is 79 x 30 px, needs 44': 227,
  '390 | Queues | touch target | button "Delete queue unserved" is 79 x 30 px, needs 44': 227,
  '390 | Queues | touch target | button "Enqueue onto py-bulk" is 91 x 30 px, needs 44': 227,
  '390 | Queues | touch target | button "Enqueue onto py-orders" is 91 x 30 px, needs 44': 227,
  '390 | Queues | touch target | button "Enqueue onto py-reports" is 91 x 30 px, needs 44': 227,
  '390 | Queues | touch target | button "Enqueue onto screens-queue" is 91 x 30 px, needs 44': 227,
  '390 | Queues | touch target | button "Enqueue onto ts-bulk" is 91 x 30 px, needs 44': 227,
  '390 | Queues | touch target | button "Enqueue onto ts-orders" is 91 x 30 px, needs 44': 227,
  '390 | Queues | touch target | button "Enqueue onto ts-reports" is 91 x 30 px, needs 44': 227,
  '390 | Queues | touch target | button "Enqueue onto unserved" is 91 x 30 px, needs 44': 227,
  '390 | Queues | touch target | button "Register queue" is 128 x 30 px, needs 44': 227,
  '390 | Queues | touch target | select "<run>" is <w> x 18 px, needs 44': 227,
  '390 | Schedules | touch target | a "Audit log" is 74 x 35 px, needs 44': 227,
  '390 | Schedules | touch target | a "Executors" is 81 x 35 px, needs 44': 227,
  '390 | Schedules | touch target | a "Overview" is 75 x 35 px, needs 44': 227,
  '390 | Schedules | touch target | a "Queues" is 68 x 35 px, needs 44': 227,
  '390 | Schedules | touch target | a "Schedules" is 85 x 37 px, needs 44': 227,
  '390 | Schedules | touch target | a "Users" is 57 x 35 px, needs 44': 227,
  '390 | Schedules | touch target | a "Workflows" is 83 x 35 px, needs 44': 227,
  '390 | Schedules | touch target | button "Backfill <run>" is 83 x 30 px, needs 44': 227,
  '390 | Schedules | touch target | button "Backfill billing-nightly-report" is 83 x 30 px, needs 44': 227,
  '390 | Schedules | touch target | button "Backfill orders-nightly-report" is 83 x 30 px, needs 44': 227,
  '390 | Schedules | touch target | button "Create schedule" is 134 x 30 px, needs 44': 227,
  '390 | Schedules | touch target | button "Delete <run>" is 79 x 30 px, needs 44': 227,
  '390 | Schedules | touch target | button "Delete billing-nightly-report" is 79 x 30 px, needs 44': 227,
  '390 | Schedules | touch target | button "Delete orders-nightly-report" is 79 x 30 px, needs 44': 227,
  '390 | Schedules | touch target | button "Edit <run>" is 64 x 30 px, needs 44': 227,
  '390 | Schedules | touch target | button "Edit billing-nightly-report" is 64 x 30 px, needs 44': 227,
  '390 | Schedules | touch target | button "Edit orders-nightly-report" is 64 x 30 px, needs 44': 227,
  '390 | Schedules | touch target | button "Pause <run>" is 77 x 30 px, needs 44': 227,
  '390 | Schedules | touch target | button "Pause billing-nightly-report" is 77 x 30 px, needs 44': 227,
  '390 | Schedules | touch target | button "Pause orders-nightly-report" is 77 x 30 px, needs 44': 227,
  '390 | Schedules | touch target | button "Trigger <run>" is 80 x 30 px, needs 44': 227,
  '390 | Schedules | touch target | button "Trigger billing-nightly-report" is 80 x 30 px, needs 44': 227,
  '390 | Schedules | touch target | button "Trigger orders-nightly-report" is 80 x 30 px, needs 44': 227,
  '390 | Schedules | touch target | select "<run>" is <w> x 18 px, needs 44': 227,
  '390 | Schedules | touch target | summary "Backfill is refused: why" is 290 x 18 px, needs 44': 227,
  '390 | Schedules | touch target | summary "Trigger, Backfill and Edit are refused: " is 290 x 18 px, needs 44': 227,
  '390 | Users | touch target | a "Audit log" is 74 x 35 px, needs 44': 227,
  '390 | Users | touch target | a "Executors" is 81 x 35 px, needs 44': 227,
  '390 | Users | touch target | a "Overview" is 75 x 35 px, needs 44': 227,
  '390 | Users | touch target | a "Queues" is 68 x 35 px, needs 44': 227,
  '390 | Users | touch target | a "Schedules" is 85 x 35 px, needs 44': 227,
  '390 | Users | touch target | a "Users" is 57 x 37 px, needs 44': 227,
  '390 | Users | touch target | a "Workflows" is 83 x 35 px, needs 44': 227,
  '390 | Users | touch target | button "Create user" is 94 x 31 px, needs 44': 227,
  '390 | Users | touch target | button "Delete admin" is 63 x 31 px, needs 44': 227,
  '390 | Users | touch target | button "Disable admin" is 69 x 31 px, needs 44': 227,
  '390 | Users | touch target | button "Reset password admin" is 121 x 31 px, needs 44': 227,
  '390 | Users | touch target | input "" is 151 x 35 px, needs 44': 227,
  '390 | Users | touch target | select "<run>" is <w> x 18 px, needs 44': 227,
  '390 | Users | touch target | select "Role for admin" is 90 x 33 px, needs 44': 227,
  '390 | Users | touch target | select "vieweroperatoradmin" is 90 x 33 px, needs 44': 227,
  '390 | Workflow detail, Events and streams | touch target | a "Audit log" is 74 x 35 px, needs 44': 227,
  '390 | Workflow detail, Events and streams | touch target | a "Executors" is 81 x 35 px, needs 44': 227,
  '390 | Workflow detail, Events and streams | touch target | a "Overview" is 75 x 35 px, needs 44': 227,
  '390 | Workflow detail, Events and streams | touch target | a "Queues" is 68 x 35 px, needs 44': 227,
  '390 | Workflow detail, Events and streams | touch target | a "Schedules" is 85 x 35 px, needs 44': 227,
  '390 | Workflow detail, Events and streams | touch target | a "Users" is 57 x 35 px, needs 44': 227,
  '390 | Workflow detail, Events and streams | touch target | a "Workflows" is 83 x 37 px, needs 44': 227,
  '390 | Workflow detail, Events and streams | touch target | button "Cancel" is 80 x 30 px, needs 44': 227,
  '390 | Workflow detail, Events and streams | touch target | button "Close and clear the selection" is 70 x 31 px, needs 44': 227,
  '390 | Workflow detail, Events and streams | touch target | button "Copy workflow id" is 57 x 24 px, needs 44': 227,
  '390 | Workflow detail, Events and streams | touch target | button "Delete" is 79 x 30 px, needs 44': 227,
  '390 | Workflow detail, Events and streams | touch target | button "Fork" is 66 x 30 px, needs 44': 227,
  '390 | Workflow detail, Events and streams | touch target | button "Resume" is 88 x 30 px, needs 44': 227,
  '390 | Workflow detail, Events and streams | touch target | button "Rewind" is 83 x 30 px, needs 44': 227,
  '390 | Workflow detail, Events and streams | touch target | button#detail-tab-events "EventsEvents and streams" is 54 x 34 px, needs 44': 227,
  '390 | Workflow detail, Events and streams | touch target | button#detail-tab-payload "I/OInput / Output" is 35 x 34 px, needs 44': 227,
  '390 | Workflow detail, Events and streams | touch target | button#detail-tab-related "Related" is 59 x 34 px, needs 44': 227,
  '390 | Workflow detail, Events and streams | touch target | button#detail-tab-steps "Steps" is 49 x 34 px, needs 44': 227,
  '390 | Workflow detail, Events and streams | touch target | button#detail-tab-timeline "Timeline" is 64 x 34 px, needs 44': 227,
  '390 | Workflow detail, Events and streams | touch target | select "<run>" is <w> x 18 px, needs 44': 227,
  '390 | Workflow detail, Events and streams | touch target | summary "Why are some actions off?" is 332 x 18 px, needs 44': 227,
  '390 | Workflow detail, Input / Output | touch target | a "Audit log" is 74 x 35 px, needs 44': 227,
  '390 | Workflow detail, Input / Output | touch target | a "Executors" is 81 x 35 px, needs 44': 227,
  '390 | Workflow detail, Input / Output | touch target | a "Overview" is 75 x 35 px, needs 44': 227,
  '390 | Workflow detail, Input / Output | touch target | a "Queues" is 68 x 35 px, needs 44': 227,
  '390 | Workflow detail, Input / Output | touch target | a "Schedules" is 85 x 35 px, needs 44': 227,
  '390 | Workflow detail, Input / Output | touch target | a "Users" is 57 x 35 px, needs 44': 227,
  '390 | Workflow detail, Input / Output | touch target | a "Workflows" is 83 x 37 px, needs 44': 227,
  '390 | Workflow detail, Input / Output | touch target | button "Cancel" is 80 x 30 px, needs 44': 227,
  '390 | Workflow detail, Input / Output | touch target | button "Close and clear the selection" is 70 x 31 px, needs 44': 227,
  '390 | Workflow detail, Input / Output | touch target | button "Copy workflow id" is 57 x 24 px, needs 44': 227,
  '390 | Workflow detail, Input / Output | touch target | button "Delete" is 79 x 30 px, needs 44': 227,
  '390 | Workflow detail, Input / Output | touch target | button "Fork" is 66 x 30 px, needs 44': 227,
  '390 | Workflow detail, Input / Output | touch target | button "Resume" is 88 x 30 px, needs 44': 227,
  '390 | Workflow detail, Input / Output | touch target | button "Rewind" is 83 x 30 px, needs 44': 227,
  '390 | Workflow detail, Input / Output | touch target | button#detail-tab-events "EventsEvents and streams" is 54 x 34 px, needs 44': 227,
  '390 | Workflow detail, Input / Output | touch target | button#detail-tab-payload "I/OInput / Output" is 35 x 34 px, needs 44': 227,
  '390 | Workflow detail, Input / Output | touch target | button#detail-tab-related "Related" is 59 x 34 px, needs 44': 227,
  '390 | Workflow detail, Input / Output | touch target | button#detail-tab-steps "Steps" is 49 x 34 px, needs 44': 227,
  '390 | Workflow detail, Input / Output | touch target | button#detail-tab-timeline "Timeline" is 64 x 34 px, needs 44': 227,
  '390 | Workflow detail, Input / Output | touch target | select "<run>" is <w> x 18 px, needs 44': 227,
  '390 | Workflow detail, Input / Output | touch target | summary "Why are some actions off?" is 332 x 18 px, needs 44': 227,
  '390 | Workflow detail, Related | touch target | a "Audit log" is 74 x 35 px, needs 44': 227,
  '390 | Workflow detail, Related | touch target | a "Executors" is 81 x 35 px, needs 44': 227,
  '390 | Workflow detail, Related | touch target | a "Overview" is 75 x 35 px, needs 44': 227,
  '390 | Workflow detail, Related | touch target | a "Queues" is 68 x 35 px, needs 44': 227,
  '390 | Workflow detail, Related | touch target | a "Schedules" is 85 x 35 px, needs 44': 227,
  '390 | Workflow detail, Related | touch target | a "Users" is 57 x 35 px, needs 44': 227,
  '390 | Workflow detail, Related | touch target | a "Workflows" is 83 x 37 px, needs 44': 227,
  '390 | Workflow detail, Related | touch target | button "Cancel" is 80 x 30 px, needs 44': 227,
  '390 | Workflow detail, Related | touch target | button "Close and clear the selection" is 70 x 31 px, needs 44': 227,
  '390 | Workflow detail, Related | touch target | button "Copy workflow id" is 57 x 24 px, needs 44': 227,
  '390 | Workflow detail, Related | touch target | button "Delete" is 79 x 30 px, needs 44': 227,
  '390 | Workflow detail, Related | touch target | button "Fork" is 66 x 30 px, needs 44': 227,
  '390 | Workflow detail, Related | touch target | button "Resume" is 88 x 30 px, needs 44': 227,
  '390 | Workflow detail, Related | touch target | button "Rewind" is 83 x 30 px, needs 44': 227,
  '390 | Workflow detail, Related | touch target | button#detail-tab-events "EventsEvents and streams" is 54 x 34 px, needs 44': 227,
  '390 | Workflow detail, Related | touch target | button#detail-tab-payload "I/OInput / Output" is 35 x 34 px, needs 44': 227,
  '390 | Workflow detail, Related | touch target | button#detail-tab-related "Related" is 59 x 34 px, needs 44': 227,
  '390 | Workflow detail, Related | touch target | button#detail-tab-steps "Steps" is 49 x 34 px, needs 44': 227,
  '390 | Workflow detail, Related | touch target | button#detail-tab-timeline "Timeline" is 64 x 34 px, needs 44': 227,
  '390 | Workflow detail, Related | touch target | select "<run>" is <w> x 18 px, needs 44': 227,
  '390 | Workflow detail, Related | touch target | summary "Why are some actions off?" is 332 x 18 px, needs 44': 227,
  '390 | Workflow detail, Steps | touch target | a "Audit log" is 74 x 35 px, needs 44': 227,
  '390 | Workflow detail, Steps | touch target | a "Executors" is 81 x 35 px, needs 44': 227,
  '390 | Workflow detail, Steps | touch target | a "Overview" is 75 x 35 px, needs 44': 227,
  '390 | Workflow detail, Steps | touch target | a "Queues" is 68 x 35 px, needs 44': 227,
  '390 | Workflow detail, Steps | touch target | a "Schedules" is 85 x 35 px, needs 44': 227,
  '390 | Workflow detail, Steps | touch target | a "Users" is 57 x 35 px, needs 44': 227,
  '390 | Workflow detail, Steps | touch target | a "Workflows" is 83 x 37 px, needs 44': 227,
  '390 | Workflow detail, Steps | touch target | button "Cancel" is 80 x 30 px, needs 44': 227,
  '390 | Workflow detail, Steps | touch target | button "Close and clear the selection" is 70 x 31 px, needs 44': 227,
  '390 | Workflow detail, Steps | touch target | button "Copy workflow id" is 57 x 24 px, needs 44': 227,
  '390 | Workflow detail, Steps | touch target | button "Delete" is 79 x 30 px, needs 44': 227,
  '390 | Workflow detail, Steps | touch target | button "Fork" is 66 x 30 px, needs 44': 227,
  '390 | Workflow detail, Steps | touch target | button "Resume" is 88 x 30 px, needs 44': 227,
  '390 | Workflow detail, Steps | touch target | button "Rewind" is 83 x 30 px, needs 44': 227,
  '390 | Workflow detail, Steps | touch target | button#detail-tab-events "EventsEvents and streams" is 54 x 34 px, needs 44': 227,
  '390 | Workflow detail, Steps | touch target | button#detail-tab-payload "I/OInput / Output" is 35 x 34 px, needs 44': 227,
  '390 | Workflow detail, Steps | touch target | button#detail-tab-related "Related" is 59 x 34 px, needs 44': 227,
  '390 | Workflow detail, Steps | touch target | button#detail-tab-steps "Steps" is 49 x 34 px, needs 44': 227,
  '390 | Workflow detail, Steps | touch target | button#detail-tab-timeline "Timeline" is 64 x 34 px, needs 44': 227,
  '390 | Workflow detail, Steps | touch target | select "<run>" is <w> x 18 px, needs 44': 227,
  '390 | Workflow detail, Steps | touch target | summary "Why are some actions off?" is 332 x 18 px, needs 44': 227,
  '390 | Workflow detail, Timeline | touch target | a "Audit log" is 74 x 35 px, needs 44': 227,
  '390 | Workflow detail, Timeline | touch target | a "Executors" is 81 x 35 px, needs 44': 227,
  '390 | Workflow detail, Timeline | touch target | a "Overview" is 75 x 35 px, needs 44': 227,
  '390 | Workflow detail, Timeline | touch target | a "Queues" is 68 x 35 px, needs 44': 227,
  '390 | Workflow detail, Timeline | touch target | a "Schedules" is 85 x 35 px, needs 44': 227,
  '390 | Workflow detail, Timeline | touch target | a "Users" is 57 x 35 px, needs 44': 227,
  '390 | Workflow detail, Timeline | touch target | a "Workflows" is 83 x 37 px, needs 44': 227,
  '390 | Workflow detail, Timeline | touch target | button "Cancel" is 80 x 30 px, needs 44': 227,
  '390 | Workflow detail, Timeline | touch target | button "Close and clear the selection" is 70 x 31 px, needs 44': 227,
  '390 | Workflow detail, Timeline | touch target | button "Copy workflow id" is 57 x 24 px, needs 44': 227,
  '390 | Workflow detail, Timeline | touch target | button "Delete" is 79 x 30 px, needs 44': 227,
  '390 | Workflow detail, Timeline | touch target | button "Fork" is 66 x 30 px, needs 44': 227,
  '390 | Workflow detail, Timeline | touch target | button "Resume" is 88 x 30 px, needs 44': 227,
  '390 | Workflow detail, Timeline | touch target | button "Rewind" is 83 x 30 px, needs 44': 227,
  '390 | Workflow detail, Timeline | touch target | button#detail-tab-events "EventsEvents and streams" is 54 x 34 px, needs 44': 227,
  '390 | Workflow detail, Timeline | touch target | button#detail-tab-payload "I/OInput / Output" is 35 x 34 px, needs 44': 227,
  '390 | Workflow detail, Timeline | touch target | button#detail-tab-related "Related" is 59 x 34 px, needs 44': 227,
  '390 | Workflow detail, Timeline | touch target | button#detail-tab-steps "Steps" is 49 x 34 px, needs 44': 227,
  '390 | Workflow detail, Timeline | touch target | button#detail-tab-timeline "Timeline" is 64 x 34 px, needs 44': 227,
  '390 | Workflow detail, Timeline | touch target | select "<run>" is <w> x 18 px, needs 44': 227,
  '390 | Workflow detail, Timeline | touch target | summary "Why are some actions off?" is 332 x 18 px, needs 44': 227,
  '390 | Workflows | touch target | a "Audit log" is 74 x 35 px, needs 44': 227,
  '390 | Workflows | touch target | a "Executors" is 81 x 35 px, needs 44': 227,
  '390 | Workflows | touch target | a "Overview" is 75 x 35 px, needs 44': 227,
  '390 | Workflows | touch target | a "Queues" is 68 x 35 px, needs 44': 227,
  '390 | Workflows | touch target | a "Schedules" is 85 x 35 px, needs 44': 227,
  '390 | Workflows | touch target | a "Users" is 57 x 35 px, needs 44': 227,
  '390 | Workflows | touch target | a "Workflows" is 83 x 37 px, needs 44': 227,
  '390 | Workflows | touch target | button "Filters" is 79 x 31 px, needs 44': 227,
  '390 | Workflows | touch target | button "Load more" is 88 x 35 px, needs 44': 227,
  '390 | Workflows | touch target | input "Select workflow <id>" is 32 x 32 px, needs 44': 227,
  '390 | Workflows | touch target | input "Select workflow <run>-cancelled" is 32 x 32 px, needs 44': 227,
  '390 | Workflows | touch target | input "Select workflow <run>-delayed" is 32 x 32 px, needs 44': 227,
  '390 | Workflows | touch target | input "Select workflow <run>-enqueued" is 32 x 32 px, needs 44': 227,
  '390 | Workflows | touch target | input "Select workflow <run>-error" is 32 x 32 px, needs 44': 227,
  '390 | Workflows | touch target | input "Select workflow <run>-max_recovery_attempts_exceeded" is 32 x 32 px, needs 44': 227,
  '390 | Workflows | touch target | input "Select workflow <run>-pending" is 32 x 32 px, needs 44': 227,
  '390 | Workflows | touch target | input "Select workflow <run>-success" is 32 x 32 px, needs 44': 227,
  '390 | Workflows | touch target | input "Select workflow <run>-suspended" is 32 x 32 px, needs 44': 227,
  '390 | Workflows | touch target | select "<run>" is <w> x 18 px, needs 44': 227,
  '768 | Account | touch target | a "Audit log" is 74 x 35 px, needs 44': 227,
  '768 | Account | touch target | a "Executors" is 81 x 35 px, needs 44': 227,
  '768 | Account | touch target | a "Overview" is 75 x 35 px, needs 44': 227,
  '768 | Account | touch target | a "Queues" is 68 x 35 px, needs 44': 227,
  '768 | Account | touch target | a "Schedules" is 85 x 35 px, needs 44': 227,
  '768 | Account | touch target | a "Users" is 57 x 35 px, needs 44': 227,
  '768 | Account | touch target | a "Workflows" is 83 x 35 px, needs 44': 227,
  '768 | Account | touch target | button "Change password" is 313 x 31 px, needs 44': 227,
  '768 | Account | touch target | input "" is 313 x 35 px, needs 44': 227,
  '768 | Account | touch target | select "<run>" is <w> x 18 px, needs 44': 227,
  '768 | Audit log | touch target | a "Audit log" is 74 x 37 px, needs 44': 227,
  '768 | Audit log | touch target | a "Executors" is 81 x 35 px, needs 44': 227,
  '768 | Audit log | touch target | a "Overview" is 75 x 35 px, needs 44': 227,
  '768 | Audit log | touch target | a "Queues" is 68 x 35 px, needs 44': 227,
  '768 | Audit log | touch target | a "Schedules" is 85 x 35 px, needs 44': 227,
  '768 | Audit log | touch target | a "Users" is 57 x 35 px, needs 44': 227,
  '768 | Audit log | touch target | a "Workflows" is 83 x 35 px, needs 44': 227,
  '768 | Audit log | touch target | button "Apply filters" is 94 x 31 px, needs 44': 227,
  '768 | Audit log | touch target | button "Clear filters" is 93 x 31 px, needs 44': 227,
  '768 | Audit log | touch target | input "" is 151 x 35 px, needs 44': 227,
  '768 | Audit log | touch target | input "" is 221 x 35 px, needs 44': 227,
  '768 | Audit log | touch target | select "<run>" is <w> x 18 px, needs 44': 227,
  '768 | Connections | touch target | a "Audit log" is 74 x 35 px, needs 44': 227,
  '768 | Connections | touch target | a "Executors" is 81 x 35 px, needs 44': 227,
  '768 | Connections | touch target | a "Overview" is 75 x 35 px, needs 44': 227,
  '768 | Connections | touch target | a "Queues" is 68 x 35 px, needs 44': 227,
  '768 | Connections | touch target | a "Schedules" is 85 x 35 px, needs 44': 227,
  '768 | Connections | touch target | a "Users" is 57 x 35 px, needs 44': 227,
  '768 | Connections | touch target | a "Workflows" is 83 x 35 px, needs 44': 227,
  '768 | Connections | touch target | button "Add connection" is 115 x 33 px, needs 44': 227,
  '768 | Connections | touch target | button "Check <run>" is 76 x 35 px, needs 44': 227,
  '768 | Connections | touch target | button "Delete <run>" is 78 x 35 px, needs 44': 227,
  '768 | Connections | touch target | button "Edit <run>" is 62 x 35 px, needs 44': 227,
  '768 | Connections | touch target | select "<run>" is <w> x 18 px, needs 44': 227,
  '768 | Executors | touch target | a "Audit log" is 74 x 35 px, needs 44': 227,
  '768 | Executors | touch target | a "Executors" is 81 x 37 px, needs 44': 227,
  '768 | Executors | touch target | a "Overview" is 75 x 35 px, needs 44': 227,
  '768 | Executors | touch target | a "Queues" is 68 x 35 px, needs 44': 227,
  '768 | Executors | touch target | a "Schedules" is 85 x 35 px, needs 44': 227,
  '768 | Executors | touch target | a "Users" is 57 x 35 px, needs 44': 227,
  '768 | Executors | touch target | a "Workflows" is 83 x 35 px, needs 44': 227,
  '768 | Executors | touch target | select "<run>" is <w> x 18 px, needs 44': 227,
  '768 | Login | touch target | button "Sign in" is 308 x 33 px, needs 44': 227,
  '768 | Login | touch target | input "" is 308 x 35 px, needs 44': 227,
  '768 | Overview | touch target | a "<id>" is 252 x 17 px, needs 44': 227,
  '768 | Overview | touch target | a "Audit log" is 74 x 35 px, needs 44': 227,
  '768 | Overview | touch target | a "Executors" is 81 x 35 px, needs 44': 227,
  '768 | Overview | touch target | a "Overview" is 75 x 37 px, needs 44': 227,
  '768 | Overview | touch target | a "Queues" is 68 x 35 px, needs 44': 227,
  '768 | Overview | touch target | a "Schedules" is 85 x 35 px, needs 44': 227,
  '768 | Overview | touch target | a "Users" is 57 x 35 px, needs 44': 227,
  '768 | Overview | touch target | a "Workflows" is 83 x 35 px, needs 44': 227,
  '768 | Overview | touch target | select "<run>" is <w> x 18 px, needs 44': 227,
  '768 | Overview | touch target | summary "Show as table" is 717 x 21 px, needs 44': 227,
  '768 | Queues | touch target | a "Audit log" is 74 x 35 px, needs 44': 227,
  '768 | Queues | touch target | a "Executors" is 81 x 35 px, needs 44': 227,
  '768 | Queues | touch target | a "Overview" is 75 x 35 px, needs 44': 227,
  '768 | Queues | touch target | a "Queues" is 68 x 37 px, needs 44': 227,
  '768 | Queues | touch target | a "Schedules" is 85 x 35 px, needs 44': 227,
  '768 | Queues | touch target | a "Users" is 57 x 35 px, needs 44': 227,
  '768 | Queues | touch target | a "Workflows" is 83 x 35 px, needs 44': 227,
  '768 | Queues | touch target | button "Delete queue py-bulk" is 79 x 30 px, needs 44': 227,
  '768 | Queues | touch target | button "Delete queue py-orders" is 79 x 30 px, needs 44': 227,
  '768 | Queues | touch target | button "Delete queue py-reports" is 79 x 30 px, needs 44': 227,
  '768 | Queues | touch target | button "Delete queue screens-queue" is 79 x 30 px, needs 44': 227,
  '768 | Queues | touch target | button "Delete queue ts-bulk" is 79 x 30 px, needs 44': 227,
  '768 | Queues | touch target | button "Delete queue ts-orders" is 79 x 30 px, needs 44': 227,
  '768 | Queues | touch target | button "Delete queue ts-reports" is 79 x 30 px, needs 44': 227,
  '768 | Queues | touch target | button "Delete queue unserved" is 79 x 30 px, needs 44': 227,
  '768 | Queues | touch target | button "Enqueue onto py-bulk" is 91 x 30 px, needs 44': 227,
  '768 | Queues | touch target | button "Enqueue onto py-orders" is 91 x 30 px, needs 44': 227,
  '768 | Queues | touch target | button "Enqueue onto py-reports" is 91 x 30 px, needs 44': 227,
  '768 | Queues | touch target | button "Enqueue onto screens-queue" is 91 x 30 px, needs 44': 227,
  '768 | Queues | touch target | button "Enqueue onto ts-bulk" is 91 x 30 px, needs 44': 227,
  '768 | Queues | touch target | button "Enqueue onto ts-orders" is 91 x 30 px, needs 44': 227,
  '768 | Queues | touch target | button "Enqueue onto ts-reports" is 91 x 30 px, needs 44': 227,
  '768 | Queues | touch target | button "Enqueue onto unserved" is 91 x 30 px, needs 44': 227,
  '768 | Queues | touch target | button "Register queue" is 128 x 30 px, needs 44': 227,
  '768 | Queues | touch target | select "<run>" is <w> x 18 px, needs 44': 227,
  '768 | Schedules | touch target | a "Audit log" is 74 x 35 px, needs 44': 227,
  '768 | Schedules | touch target | a "Executors" is 81 x 35 px, needs 44': 227,
  '768 | Schedules | touch target | a "Overview" is 75 x 35 px, needs 44': 227,
  '768 | Schedules | touch target | a "Queues" is 68 x 35 px, needs 44': 227,
  '768 | Schedules | touch target | a "Schedules" is 85 x 37 px, needs 44': 227,
  '768 | Schedules | touch target | a "Users" is 57 x 35 px, needs 44': 227,
  '768 | Schedules | touch target | a "Workflows" is 83 x 35 px, needs 44': 227,
  '768 | Schedules | touch target | button "Backfill <run>" is 83 x 30 px, needs 44': 227,
  '768 | Schedules | touch target | button "Backfill billing-nightly-report" is 83 x 30 px, needs 44': 227,
  '768 | Schedules | touch target | button "Backfill orders-nightly-report" is 83 x 30 px, needs 44': 227,
  '768 | Schedules | touch target | button "Create schedule" is 134 x 30 px, needs 44': 227,
  '768 | Schedules | touch target | button "Delete <run>" is 79 x 30 px, needs 44': 227,
  '768 | Schedules | touch target | button "Delete billing-nightly-report" is 79 x 30 px, needs 44': 227,
  '768 | Schedules | touch target | button "Delete orders-nightly-report" is 79 x 30 px, needs 44': 227,
  '768 | Schedules | touch target | button "Edit <run>" is 64 x 30 px, needs 44': 227,
  '768 | Schedules | touch target | button "Edit billing-nightly-report" is 64 x 30 px, needs 44': 227,
  '768 | Schedules | touch target | button "Edit orders-nightly-report" is 64 x 30 px, needs 44': 227,
  '768 | Schedules | touch target | button "Pause <run>" is 77 x 30 px, needs 44': 227,
  '768 | Schedules | touch target | button "Pause billing-nightly-report" is 77 x 30 px, needs 44': 227,
  '768 | Schedules | touch target | button "Pause orders-nightly-report" is 77 x 30 px, needs 44': 227,
  '768 | Schedules | touch target | button "Trigger <run>" is 80 x 30 px, needs 44': 227,
  '768 | Schedules | touch target | button "Trigger billing-nightly-report" is 80 x 30 px, needs 44': 227,
  '768 | Schedules | touch target | button "Trigger orders-nightly-report" is 80 x 30 px, needs 44': 227,
  '768 | Schedules | touch target | select "<run>" is <w> x 18 px, needs 44': 227,
  '768 | Schedules | touch target | summary "Backfill is refused: why" is 203 x 18 px, needs 44': 227,
  '768 | Schedules | touch target | summary "Trigger, Backfill and Edit are refused: " is 203 x 36 px, needs 44': 227,
  '768 | Users | touch target | a "Audit log" is 74 x 35 px, needs 44': 227,
  '768 | Users | touch target | a "Executors" is 81 x 35 px, needs 44': 227,
  '768 | Users | touch target | a "Overview" is 75 x 35 px, needs 44': 227,
  '768 | Users | touch target | a "Queues" is 68 x 35 px, needs 44': 227,
  '768 | Users | touch target | a "Schedules" is 85 x 35 px, needs 44': 227,
  '768 | Users | touch target | a "Users" is 57 x 37 px, needs 44': 227,
  '768 | Users | touch target | a "Workflows" is 83 x 35 px, needs 44': 227,
  '768 | Users | touch target | button "Create user" is 94 x 31 px, needs 44': 227,
  '768 | Users | touch target | button "Delete admin" is 63 x 31 px, needs 44': 227,
  '768 | Users | touch target | button "Disable admin" is 69 x 31 px, needs 44': 227,
  '768 | Users | touch target | button "Reset password admin" is 121 x 31 px, needs 44': 227,
  '768 | Users | touch target | input "" is 151 x 35 px, needs 44': 227,
  '768 | Users | touch target | select "<run>" is <w> x 18 px, needs 44': 227,
  '768 | Users | touch target | select "Role for admin" is 90 x 33 px, needs 44': 227,
  '768 | Users | touch target | select "vieweroperatoradmin" is 90 x 33 px, needs 44': 227,
  '768 | Workflow detail, Events and streams | touch target | a "Audit log" is 74 x 35 px, needs 44': 227,
  '768 | Workflow detail, Events and streams | touch target | a "Executors" is 81 x 35 px, needs 44': 227,
  '768 | Workflow detail, Events and streams | touch target | a "Overview" is 75 x 35 px, needs 44': 227,
  '768 | Workflow detail, Events and streams | touch target | a "Queues" is 68 x 35 px, needs 44': 227,
  '768 | Workflow detail, Events and streams | touch target | a "Schedules" is 85 x 35 px, needs 44': 227,
  '768 | Workflow detail, Events and streams | touch target | a "Users" is 57 x 35 px, needs 44': 227,
  '768 | Workflow detail, Events and streams | touch target | a "Workflows" is 83 x 37 px, needs 44': 227,
  '768 | Workflow detail, Events and streams | touch target | button "Cancel" is 80 x 30 px, needs 44': 227,
  '768 | Workflow detail, Events and streams | touch target | button "Close and clear the selection" is 70 x 31 px, needs 44': 227,
  '768 | Workflow detail, Events and streams | touch target | button "Copy workflow id" is 57 x 24 px, needs 44': 227,
  '768 | Workflow detail, Events and streams | touch target | button "Delete" is 79 x 30 px, needs 44': 227,
  '768 | Workflow detail, Events and streams | touch target | button "Fork" is 66 x 30 px, needs 44': 227,
  '768 | Workflow detail, Events and streams | touch target | button "Resume" is 88 x 30 px, needs 44': 227,
  '768 | Workflow detail, Events and streams | touch target | button "Rewind" is 83 x 30 px, needs 44': 227,
  '768 | Workflow detail, Events and streams | touch target | button#detail-tab-events "EventsEvents and streams" is 54 x 34 px, needs 44': 227,
  '768 | Workflow detail, Events and streams | touch target | button#detail-tab-payload "I/OInput / Output" is 35 x 34 px, needs 44': 227,
  '768 | Workflow detail, Events and streams | touch target | button#detail-tab-related "Related" is 59 x 34 px, needs 44': 227,
  '768 | Workflow detail, Events and streams | touch target | button#detail-tab-steps "Steps" is 49 x 34 px, needs 44': 227,
  '768 | Workflow detail, Events and streams | touch target | button#detail-tab-timeline "Timeline" is 64 x 34 px, needs 44': 227,
  '768 | Workflow detail, Events and streams | touch target | select "<run>" is <w> x 18 px, needs 44': 227,
  '768 | Workflow detail, Events and streams | touch target | summary "Why are some actions off?" is 710 x 18 px, needs 44': 227,
  '768 | Workflow detail, Input / Output | touch target | a "Audit log" is 74 x 35 px, needs 44': 227,
  '768 | Workflow detail, Input / Output | touch target | a "Executors" is 81 x 35 px, needs 44': 227,
  '768 | Workflow detail, Input / Output | touch target | a "Overview" is 75 x 35 px, needs 44': 227,
  '768 | Workflow detail, Input / Output | touch target | a "Queues" is 68 x 35 px, needs 44': 227,
  '768 | Workflow detail, Input / Output | touch target | a "Schedules" is 85 x 35 px, needs 44': 227,
  '768 | Workflow detail, Input / Output | touch target | a "Users" is 57 x 35 px, needs 44': 227,
  '768 | Workflow detail, Input / Output | touch target | a "Workflows" is 83 x 37 px, needs 44': 227,
  '768 | Workflow detail, Input / Output | touch target | button "Cancel" is 80 x 30 px, needs 44': 227,
  '768 | Workflow detail, Input / Output | touch target | button "Close and clear the selection" is 70 x 31 px, needs 44': 227,
  '768 | Workflow detail, Input / Output | touch target | button "Copy workflow id" is 57 x 24 px, needs 44': 227,
  '768 | Workflow detail, Input / Output | touch target | button "Delete" is 79 x 30 px, needs 44': 227,
  '768 | Workflow detail, Input / Output | touch target | button "Fork" is 66 x 30 px, needs 44': 227,
  '768 | Workflow detail, Input / Output | touch target | button "Resume" is 88 x 30 px, needs 44': 227,
  '768 | Workflow detail, Input / Output | touch target | button "Rewind" is 83 x 30 px, needs 44': 227,
  '768 | Workflow detail, Input / Output | touch target | button#detail-tab-events "EventsEvents and streams" is 54 x 34 px, needs 44': 227,
  '768 | Workflow detail, Input / Output | touch target | button#detail-tab-payload "I/OInput / Output" is 35 x 34 px, needs 44': 227,
  '768 | Workflow detail, Input / Output | touch target | button#detail-tab-related "Related" is 59 x 34 px, needs 44': 227,
  '768 | Workflow detail, Input / Output | touch target | button#detail-tab-steps "Steps" is 49 x 34 px, needs 44': 227,
  '768 | Workflow detail, Input / Output | touch target | button#detail-tab-timeline "Timeline" is 64 x 34 px, needs 44': 227,
  '768 | Workflow detail, Input / Output | touch target | select "<run>" is <w> x 18 px, needs 44': 227,
  '768 | Workflow detail, Input / Output | touch target | summary "Why are some actions off?" is 710 x 18 px, needs 44': 227,
  '768 | Workflow detail, Related | touch target | a "Audit log" is 74 x 35 px, needs 44': 227,
  '768 | Workflow detail, Related | touch target | a "Executors" is 81 x 35 px, needs 44': 227,
  '768 | Workflow detail, Related | touch target | a "Overview" is 75 x 35 px, needs 44': 227,
  '768 | Workflow detail, Related | touch target | a "Queues" is 68 x 35 px, needs 44': 227,
  '768 | Workflow detail, Related | touch target | a "Schedules" is 85 x 35 px, needs 44': 227,
  '768 | Workflow detail, Related | touch target | a "Users" is 57 x 35 px, needs 44': 227,
  '768 | Workflow detail, Related | touch target | a "Workflows" is 83 x 37 px, needs 44': 227,
  '768 | Workflow detail, Related | touch target | button "Cancel" is 80 x 30 px, needs 44': 227,
  '768 | Workflow detail, Related | touch target | button "Close and clear the selection" is 70 x 31 px, needs 44': 227,
  '768 | Workflow detail, Related | touch target | button "Copy workflow id" is 57 x 24 px, needs 44': 227,
  '768 | Workflow detail, Related | touch target | button "Delete" is 79 x 30 px, needs 44': 227,
  '768 | Workflow detail, Related | touch target | button "Fork" is 66 x 30 px, needs 44': 227,
  '768 | Workflow detail, Related | touch target | button "Resume" is 88 x 30 px, needs 44': 227,
  '768 | Workflow detail, Related | touch target | button "Rewind" is 83 x 30 px, needs 44': 227,
  '768 | Workflow detail, Related | touch target | button#detail-tab-events "EventsEvents and streams" is 54 x 34 px, needs 44': 227,
  '768 | Workflow detail, Related | touch target | button#detail-tab-payload "I/OInput / Output" is 35 x 34 px, needs 44': 227,
  '768 | Workflow detail, Related | touch target | button#detail-tab-related "Related" is 59 x 34 px, needs 44': 227,
  '768 | Workflow detail, Related | touch target | button#detail-tab-steps "Steps" is 49 x 34 px, needs 44': 227,
  '768 | Workflow detail, Related | touch target | button#detail-tab-timeline "Timeline" is 64 x 34 px, needs 44': 227,
  '768 | Workflow detail, Related | touch target | select "<run>" is <w> x 18 px, needs 44': 227,
  '768 | Workflow detail, Related | touch target | summary "Why are some actions off?" is 710 x 18 px, needs 44': 227,
  '768 | Workflow detail, Steps | touch target | a "Audit log" is 74 x 35 px, needs 44': 227,
  '768 | Workflow detail, Steps | touch target | a "Executors" is 81 x 35 px, needs 44': 227,
  '768 | Workflow detail, Steps | touch target | a "Overview" is 75 x 35 px, needs 44': 227,
  '768 | Workflow detail, Steps | touch target | a "Queues" is 68 x 35 px, needs 44': 227,
  '768 | Workflow detail, Steps | touch target | a "Schedules" is 85 x 35 px, needs 44': 227,
  '768 | Workflow detail, Steps | touch target | a "Users" is 57 x 35 px, needs 44': 227,
  '768 | Workflow detail, Steps | touch target | a "Workflows" is 83 x 37 px, needs 44': 227,
  '768 | Workflow detail, Steps | touch target | button "Cancel" is 80 x 30 px, needs 44': 227,
  '768 | Workflow detail, Steps | touch target | button "Close and clear the selection" is 70 x 31 px, needs 44': 227,
  '768 | Workflow detail, Steps | touch target | button "Copy workflow id" is 57 x 24 px, needs 44': 227,
  '768 | Workflow detail, Steps | touch target | button "Delete" is 79 x 30 px, needs 44': 227,
  '768 | Workflow detail, Steps | touch target | button "Fork" is 66 x 30 px, needs 44': 227,
  '768 | Workflow detail, Steps | touch target | button "Resume" is 88 x 30 px, needs 44': 227,
  '768 | Workflow detail, Steps | touch target | button "Rewind" is 83 x 30 px, needs 44': 227,
  '768 | Workflow detail, Steps | touch target | button#detail-tab-events "EventsEvents and streams" is 54 x 34 px, needs 44': 227,
  '768 | Workflow detail, Steps | touch target | button#detail-tab-payload "I/OInput / Output" is 35 x 34 px, needs 44': 227,
  '768 | Workflow detail, Steps | touch target | button#detail-tab-related "Related" is 59 x 34 px, needs 44': 227,
  '768 | Workflow detail, Steps | touch target | button#detail-tab-steps "Steps" is 49 x 34 px, needs 44': 227,
  '768 | Workflow detail, Steps | touch target | button#detail-tab-timeline "Timeline" is 64 x 34 px, needs 44': 227,
  '768 | Workflow detail, Steps | touch target | select "<run>" is <w> x 18 px, needs 44': 227,
  '768 | Workflow detail, Steps | touch target | summary "Why are some actions off?" is 710 x 18 px, needs 44': 227,
  '768 | Workflow detail, Timeline | touch target | a "Audit log" is 74 x 35 px, needs 44': 227,
  '768 | Workflow detail, Timeline | touch target | a "Executors" is 81 x 35 px, needs 44': 227,
  '768 | Workflow detail, Timeline | touch target | a "Overview" is 75 x 35 px, needs 44': 227,
  '768 | Workflow detail, Timeline | touch target | a "Queues" is 68 x 35 px, needs 44': 227,
  '768 | Workflow detail, Timeline | touch target | a "Schedules" is 85 x 35 px, needs 44': 227,
  '768 | Workflow detail, Timeline | touch target | a "Users" is 57 x 35 px, needs 44': 227,
  '768 | Workflow detail, Timeline | touch target | a "Workflows" is 83 x 37 px, needs 44': 227,
  '768 | Workflow detail, Timeline | touch target | button "Cancel" is 80 x 30 px, needs 44': 227,
  '768 | Workflow detail, Timeline | touch target | button "Close and clear the selection" is 70 x 31 px, needs 44': 227,
  '768 | Workflow detail, Timeline | touch target | button "Copy workflow id" is 57 x 24 px, needs 44': 227,
  '768 | Workflow detail, Timeline | touch target | button "Delete" is 79 x 30 px, needs 44': 227,
  '768 | Workflow detail, Timeline | touch target | button "Fork" is 66 x 30 px, needs 44': 227,
  '768 | Workflow detail, Timeline | touch target | button "Resume" is 88 x 30 px, needs 44': 227,
  '768 | Workflow detail, Timeline | touch target | button "Rewind" is 83 x 30 px, needs 44': 227,
  '768 | Workflow detail, Timeline | touch target | button#detail-tab-events "EventsEvents and streams" is 54 x 34 px, needs 44': 227,
  '768 | Workflow detail, Timeline | touch target | button#detail-tab-payload "I/OInput / Output" is 35 x 34 px, needs 44': 227,
  '768 | Workflow detail, Timeline | touch target | button#detail-tab-related "Related" is 59 x 34 px, needs 44': 227,
  '768 | Workflow detail, Timeline | touch target | button#detail-tab-steps "Steps" is 49 x 34 px, needs 44': 227,
  '768 | Workflow detail, Timeline | touch target | button#detail-tab-timeline "Timeline" is 64 x 34 px, needs 44': 227,
  '768 | Workflow detail, Timeline | touch target | select "<run>" is <w> x 18 px, needs 44': 227,
  '768 | Workflow detail, Timeline | touch target | summary "Why are some actions off?" is 710 x 18 px, needs 44': 227,
  '768 | Workflows | touch target | a "Audit log" is 74 x 35 px, needs 44': 227,
  '768 | Workflows | touch target | a "Executors" is 81 x 35 px, needs 44': 227,
  '768 | Workflows | touch target | a "Overview" is 75 x 35 px, needs 44': 227,
  '768 | Workflows | touch target | a "Queues" is 68 x 35 px, needs 44': 227,
  '768 | Workflows | touch target | a "Schedules" is 85 x 35 px, needs 44': 227,
  '768 | Workflows | touch target | a "Users" is 57 x 35 px, needs 44': 227,
  '768 | Workflows | touch target | a "Workflows" is 83 x 37 px, needs 44': 227,
  '768 | Workflows | touch target | button "Filters" is 79 x 31 px, needs 44': 227,
  '768 | Workflows | touch target | button "Load more" is 88 x 35 px, needs 44': 227,
  '768 | Workflows | touch target | input "Select workflow <id>" is 32 x 32 px, needs 44': 227,
  '768 | Workflows | touch target | input "Select workflow <run>-cancelled" is 32 x 32 px, needs 44': 227,
  '768 | Workflows | touch target | input "Select workflow <run>-delayed" is 32 x 32 px, needs 44': 227,
  '768 | Workflows | touch target | input "Select workflow <run>-enqueued" is 32 x 32 px, needs 44': 227,
  '768 | Workflows | touch target | input "Select workflow <run>-error" is 32 x 32 px, needs 44': 227,
  '768 | Workflows | touch target | input "Select workflow <run>-max_recovery_attempts_exceeded" is 32 x 32 px, needs 44': 227,
  '768 | Workflows | touch target | input "Select workflow <run>-pending" is 32 x 32 px, needs 44': 227,
  '768 | Workflows | touch target | input "Select workflow <run>-success" is 32 x 32 px, needs 44': 227,
  '768 | Workflows | touch target | input "Select workflow <run>-suspended" is 32 x 32 px, needs 44': 227,
  '768 | Workflows | touch target | select "<run>" is <w> x 18 px, needs 44': 227,
}

/** Elements with `overflow: hidden` that may cut text because a title or tooltip shows the rest. */
const clippedWithTitle = '[title]'

const touchSize = 44
const inlineLinkSize = 24

let data: ScreenData

test.beforeAll(async () => {
  data = await prepareScreenData('narrow')
})

test.afterAll(async () => {
  await data.cleanUp()
})

type Measured = { kind: string; what: string }

async function measure(page: Page): Promise<Measured[]> {
  return page.evaluate(
    ({ touchSize, inlineLinkSize, clippedWithTitle }) => {
      const found: { kind: string; what: string }[] = []
      // Fixture data gets a fresh run prefix and random ids on every run; keep them out of the keys.
      const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(-\d+)?/g
      const runPrefix = /screens?-[0-9a-f]{8}/g
      const label = (el: Element) => {
        const name =
          el.getAttribute('aria-label') ??
          (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 40)
        const id = el.id === '' ? '' : `#${el.id}`
        const stable = name.replace(uuid, '<id>').replace(runPrefix, '<run>')
        return `${el.tagName.toLowerCase()}${id} "${stable}"`
      }
      // A select that shows the run's random connection name is as wide as that name's glyphs.
      const widthOf = (el: Element, width: number) =>
        el instanceof HTMLSelectElement &&
        new RegExp(runPrefix.source).test(el.selectedOptions[0]?.text ?? '')
          ? '<w>'
          : String(Math.round(width))
      // Visually hidden text (an sr-only class, or one behind a breakpoint prefix) is 1 px or less.
      const hiddenByClip = (el: Element) => {
        for (let node: Element | null = el; node !== null; node = node.parentElement) {
          const box = node.getBoundingClientRect()
          if (box.width <= 1 && box.height <= 1) return true
        }
        return false
      }
      const root = document.documentElement
      if (root.scrollWidth - root.clientWidth > 0) {
        found.push({
          kind: 'sideways scroll',
          what: `the page is ${root.scrollWidth - root.clientWidth} px wider than the window`,
        })
      }

      const isInline = (el: Element) => {
        if (el.tagName !== 'A') return false
        return [...(el.parentElement?.childNodes ?? [])].some(
          (node) => node.nodeType === Node.TEXT_NODE && (node.textContent ?? '').trim() !== '',
        )
      }
      const targets = document.querySelectorAll(
        'button, a[href], select, input:not([type=hidden]), [role=tab], [role=button], [role=link], [role=checkbox], summary',
      )
      for (const el of targets) {
        if (!el.checkVisibility()) continue
        if (hiddenByClip(el)) continue
        const asCheckbox = el instanceof HTMLInputElement && ['checkbox', 'radio'].includes(el.type)
        const area = (asCheckbox ? el.closest('label') : null) ?? el
        const box = area.getBoundingClientRect()
        if (box.width === 0 || box.height === 0) continue
        const wanted = isInline(el) ? inlineLinkSize : touchSize
        if (box.width < wanted || box.height < wanted) {
          found.push({
            kind: 'touch target',
            what: `${label(el)} is ${widthOf(el, box.width)} x ${Math.round(box.height)} px, needs ${wanted}`,
          })
        }
      }

      for (const el of document.querySelectorAll('*')) {
        const style = getComputedStyle(el)
        if (style.overflowX !== 'hidden' && style.overflow !== 'hidden') continue
        if (el.scrollWidth <= el.clientWidth) continue
        if (el.closest(clippedWithTitle) !== null) continue
        if (hiddenByClip(el)) continue
        found.push({
          kind: 'clipped text',
          what: `${label(el)} is ${el.scrollWidth} px of content in ${el.clientWidth} px`,
        })
      }
      return found
    },
    { touchSize, inlineLinkSize, clippedWithTitle },
  )
}

for (const { width, height } of sizes) {
  test.describe(`${width} x ${height}`, { tag: pgIndependent }, () => {
    test.use({ viewport: { width, height } })

    // A known entry names its screen, so each screen test checks the entries of its own screen:
    // the stale check holds per screen, and no state has to survive between tests or a worker restart.
    // This test keeps an entry for a screen that no longer exists from going unnoticed.
    test('every known failure names a screen that exists', () => {
      const names = new Set(screens.map((screen) => screen.name))
      const orphans = Object.keys(knownFailures).filter((line) => {
        const [lineWidth, name] = line.split(' | ')
        return lineWidth === String(width) && !names.has(name ?? '')
      })
      expect(orphans, `known failures for a missing screen:\n${orphans.join('\n')}`).toEqual([])
    })

    for (const screen of screens) {
      test(`${screen.name} does not scroll sideways, clip text or have a small touch target`, async ({
        page,
      }) => {
        // One screen is a sign-in, one page load that waits for the network to go idle, and one
        // in-page measurement, about 5 s on an idle runner. The walk of ~15 screens used to get
        // 120 s (8 s a screen); 60 s keeps that margin plus headroom for a starved runner.
        test.setTimeout(60_000)
        if (screen.signedOut !== true) await signIn(page)
        await openScreen(page, screen, data)
        const failing = new Set<string>()
        for (const finding of await measure(page)) {
          failing.add(`${width} | ${screen.name} | ${finding.kind} | ${finding.what}`)
        }
        const unknown = [...failing].filter((line) => knownFailures[line] === undefined)
        // The projects run different fixtures, and a screen can show a control in one and not in
        // another, so a known entry is only stale when the newest supported fixture no longer shows it.
        const newest =
          test.info().project.name === `ui-supported-${loadStack().newestSupportedFixtureId}`
        const ownPrefix = `${width} | ${screen.name} | `
        const fixed = newest
          ? Object.keys(knownFailures).filter(
              (line) => line.startsWith(ownPrefix) && !failing.has(line),
            )
          : []
        expect(unknown, `new findings:\n${unknown.join('\n')}`).toEqual([])
        expect(
          fixed,
          `known failures that no longer fail, remove them:\n${fixed.join('\n')}`,
        ).toEqual([])
      })
    }
  })
}
