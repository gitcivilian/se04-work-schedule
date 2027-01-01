# Work Schedule: Architecture and Source Code

Technical handover for the scheduling assessment prototype. It includes setup and demo credentials, step-by-step tests for each role, a block-by-block explanation with the actual code beside it, and a separate appendix with complete, copyable files. Use the [interview guide](interview-and-submission.md) for architecture trade-offs, ACID, abstraction and rehearsal questions, and the [evidence sheet](se-04-evidence.md) for verification.

## Contents

1. [System overview](#1-system-overview)
2. [Database model](#2-database-model)
3. [Authentication and permissions](#3-authentication-and-permissions)
4. [API and scheduling workflow](#4-api-and-scheduling-workflow)
5. [User interface](#5-user-interface)
6. [Setup, demo, and tests](#6-setup-demo-and-tests)
7. [Manual test walkthrough](#7-manual-test-walkthrough)
8. [Code walkthrough](#8-code-walkthrough)
9. [Annotated source: every code block explained](#9-annotated-source-every-code-block-explained)
10. [Source code appendix](#10-source-code-appendix)

## 1. System overview

Dispatchers edit work orders and book qualified teams without double-booking them. Technicians record notes and actual minutes on completion, or an incomplete reason if they cannot finish. Managers view daily capacity and manage technician accounts and shifts.

```text
Browser
  │  HTML pages and same-origin /api requests
  ▼
Next.js   127.0.0.1:3000   web/pages, native HTML tables and forms
  │  /api/... rewritten to the corresponding NestJS route
  ▼
NestJS    127.0.0.1:3001   JWT, role checks, scheduling rules
  │  Prisma Client (including transactional row locks)
  ▼
PostgreSQL 16   127.0.0.1:5432   records and constraints
```

Only PostgreSQL runs in Docker Compose. NestJS and Next.js run as local Node processes. Next.js serves the pages and proxies requests; it does not connect directly to the database. NestJS is the authority for validation and permissions, regardless of which controls the browser displays.

**Why this design:** Scheduling and auditing share a database transaction, so one API and one relational database avoid distributed consistency overhead. The browser owns presentation; typed Prisma queries and explicit PostgreSQL locks let the server enforce rules at write time. Runtime validation still checks untrusted JSON. Docker Compose makes the database repeatable without requiring a cloud service.

## 2. Database model

```mermaid
erDiagram
    TECHNICIAN o|--o| USER : signs_in_as
    TECHNICIAN }o--o{ SKILL : has
    TECHNICIAN ||--o{ SHIFT : has_daily_override
    WORK_ORDER }o--o{ SKILL : requires
    WORK_ORDER ||--o{ SCHEDULE_ASSIGNMENT : books
    TECHNICIAN ||--o{ SCHEDULE_ASSIGNMENT : performs
    WORK_ORDER ||--o{ SCHEDULE_EVENT : records
```

| Table | What it stores and how it relates |
| --- | --- |
| `User` | Username, salted password hash, role, and an optional unique link to a technician. |
| `Technician` | Internal key, unique public ID, name, active status, and a session version that revokes tokens on deactivation. A technician can have many shifts, skills, and assignments. |
| `TechnicianIdCounter` | Internal yearly sequence used by the technician insert trigger to issue public IDs atomically; not a foreign-key relation. |
| `Skill` | A unique skill name. Both technicians and work orders can link to multiple skills. |
| `Shift` | Stores one custom shift or day off per technician and UTC date. Dates without a record use the recurring default. |
| `WorkOrder` | Customer reference, summary, required skills and per-skill counts, priority, address, expected minutes, status, version, and creation timestamp. Existing orders can have an unknown creation date; missing counts default to one per skill. |
| `ScheduleAssignment` | One row per order and technician. Teammates share planned times but have separate server-recorded actuals, notes, and incomplete reasons. |
| `ScheduleEvent` | Audit record for a work order, with an action, optional old and new JSON values, and a creation timestamp. |

The initial migration creates the original tables. The team migration copies existing required skills and actual work into the new relations. The daily-shift migration preserves existing records and enforces one row per technician and date. Schedule timestamps use PostgreSQL `TIMESTAMPTZ`; the UI uses UTC. A successful work-order update increments its version; clients do not send a version as an update precondition.

## 3. Authentication and permissions

1. `POST /auth/login` looks up the username or technician ID supplied in the `username` field, then checks the password against the salted `scrypt` hash.
2. On success, NestJS signs an eight-hour JWT using `JWT_SECRET`. The token contains the username (`sub`), the role, and the technician ID if applicable. It does not contain the password.
3. The browser keeps the token in session storage and sends it as `Authorization: Bearer <token>`. NestJS verifies the signature and expiry before checking the role.
4. Missing or invalid authentication returns `401`. A signed-in user without the required role receives `403`. A technician also receives `403` when trying to start or complete another technician’s assignment.
5. **Log out** removes the JWT and role from the current tab’s session storage and returns to sign-in. Logging out alone does not revoke a token. Deactivation increments the technician’s session version, so previous tokens stay invalid even if the manager reactivates the account.

| Role | Allowed actions |
| --- | --- |
| Dispatcher | Read workload, list orders, look up available technicians, and create, edit, assign, reschedule, cancel, or remove work orders. |
| Technician | Read their own assigned jobs and start, complete, or report incomplete only on their own part. |
| Manager | Read the capacity board and all-date technician work history; add technicians, edit names and skills, deactivate or reactivate accounts, and manage daily shifts. Cannot write to work orders. |

The seeded credentials and example secret are for local demonstration only.

## 4. API and scheduling workflow

The paths below are NestJS routes. From the browser, Next.js exposes them with an `/api` prefix.

| Method and route | Who can use it | Request fields |
| --- | --- | --- |
| `POST /auth/login` | Anyone with credentials | `username`, `password` |
| `GET /skills` | Dispatcher, manager | None |
| `GET /technicians` | Dispatcher, manager | Optional `workOrderId`, `skill` by name or ID, and `start` and `end` supplied together |
| `GET /technicians/roster` | Manager | None; includes inactive technicians |
| `POST /technicians` | Manager | `name` and `skillIds`. Generates a unique technician ID and returns `initialPassword` only in the creation response. |
| `PATCH /technicians/:id` | Manager | Any of `name`, `skillIds` (replacement list), and `active` (boolean). Uses the internal ID. |
| `DELETE /technicians/:id` | Manager | Deactivates instead of deleting history; rejects open bookings |
| `GET /technicians/:id/work-history` | Manager | Internal technician ID; current and former bookings across all dates |
| `GET`, `PATCH`, `DELETE /technicians/:id/shifts/:date` | Manager | Read an effective shift; save `start` and `end` in `HH:MM` UTC or `dayOff: true`; restore the default |
| `GET /work-orders` | Dispatcher | All orders and their bookings, including completed, cancelled, and removed orders |
| `POST /work-orders` | Dispatcher | `customerRef`, `summary`, `requiredSkillIds`, `priority`, `address`, `expectedMinutes`, optional `skillCounts` keyed by skill ID, with positive integer quantities |
| `PATCH /work-orders/:id` | Dispatcher | Same fields as create; optional `releaseTeam` to return an assigned order to Planned |
| `POST /work-orders/:id/assign` | Dispatcher | `technicianIds`, `plannedStart`, `plannedEnd` |
| `POST /work-orders/:id/reschedule` | Dispatcher | Same fields as assign |
| `POST /work-orders/:id/cancel` | Dispatcher | No body required |
| `DELETE /work-orders/:id` | Dispatcher | Mark an unstarted order Removed and release its booking. The audit event records the previous team and slot. |
| `POST /work-orders/:id/start` | Assigned technician | No body required; retries an incomplete assignment |
| `POST /work-orders/:id/complete` | Assigned technician | Nonblank `notes` and positive integer `actualMinutes` for the current attempt |
| `POST /work-orders/:id/incomplete` | Assigned technician | Nonblank `reason`; stops the attempt without completing the assignment |
| `GET /workload?date=YYYY-MM-DD` | All three roles | UTC date; technician results are scoped to the caller |

### Work-order lifecycle

```text
Planned ── assign ──► Assigned ── first start ──► In progress ── last member finishes ──► Completed
                         │                       │
                         └── reschedule          └── cannot reschedule

Planned or Assigned ── cancel ──► Cancelled
```

When the first technician starts, the order becomes In progress. The server timestamps the attempt; successful completion requires technician-reported minutes and notes. A stopped, incomplete attempt is timed by the server and rounded up to the next minute. On retry, enter only the new attempt’s minutes; the API adds them to earlier stopped attempts. The incomplete reason appears on the board and stays in the audit history after retry. An incomplete team member does not count as finished. Dispatchers can edit Planned or Assigned orders. When changing skills on an Assigned order, the current team must still match, or the dispatcher must explicitly release it. Cancelling preserves booked rows for history but removes their time from availability and utilisation calculations.

### Slot validation and protection against double booking

1. Reject invalid timestamps and require `plannedStart < plannedEnd`. Check that the work order is in the right status for the action.
2. In one PostgreSQL transaction, lock the work order row and then the selected technician rows in ID order with `SELECT … FOR UPDATE`. A consistent lock order prevents two overlapping team requests from locking those technicians in opposite orders.
3. Require every technician to be active and contribute a required skill. The team must meet every skill’s technician count; a worker counts once per skill but can contribute different skills. The slot must be at least as long as the expected minutes and fit every member’s effective shift. Any conflicting booking rejects the whole request.
4. Save every assignment and the schedule event together with the updated work order. If any step fails, the transaction rolls back.

Intervals are half-open. Two slots overlap only if `newStart < existingEnd && newEnd > existingStart`. With a 10:00–11:00 booking, 10:30 overlaps and 11:00 does not. If two requests compete for the same free slot on one technician, the second waits for the lock. Under `READ COMMITTED` it then sees the first assignment and returns `409` rather than double-booking.

Example assignment JSON for `POST /work-orders/boundary/assign`:

```json
{
  "technicianIds": ["tech-1"],
  "plannedStart": "2026-01-15T11:00:00Z",
  "plannedEnd": "2026-01-15T12:00:00Z"
}
```

### Example API responses

Send these requests to `http://127.0.0.1:3001` with `Authorization: Bearer <accessToken>`; requests with JSON also use `Content-Type: application/json`. Successful response bodies below are excerpts.

| Request | Example response |
| --- | --- |
| `GET /technicians?skill=electrical&start=2026-01-15T11:00:00Z&end=2026-01-15T12:00:00Z` on the untouched seed | `200` `[{"id":"tech-1","name":"Alex","active":true}]` |
| `PATCH /technicians/tech-1` with `{"name":"Alex Morgan"}` as manager | `200` `{"id":"tech-1","name":"Alex Morgan","active":true}`; the public ID and credentials stay the same |
| `POST /work-orders` with `{"customerRef":"QA-001","summary":"Panel check","address":"10 Main Street","requiredSkillIds":["electrical"],"priority":1,"expectedMinutes":60}` | `201` `{"id":"<generated-id>","status":"PLANNED","expectedMinutes":60}` |
| `POST /work-orders/boundary/assign` with the JSON above | `201` `{"id":"boundary","status":"ASSIGNED"}` |
| `POST /work-orders/:id/complete` with `{"notes":"Panel checked","actualMinutes":35}` after starting a one-person order with no previous attempts | `201` `{"actualMinutes":35,"notes":"Panel checked","workOrder":{"status":"COMPLETED"}}` |
| `GET /workload?date=2026-01-15` as dispatcher, on the untouched seed | `200` `{"date":"2026-01-15","technicians":[{"id":"tech-1","freeMinutes":420,"utilisation":13}],"unassigned":[{"id":"boundary","availability":"full","nextAvailableDate":"2026-01-15","reason":null}]}` |
| Completion with `{"actualMinutes":35}` but no notes | `400` `{"message":"notes is required","error":"Bad Request","statusCode":400}` |

`GET /technicians/tech-1/work-history` as manager returns a list. One current row can include `{"former":false,"actualMinutes":67,"workOrder":{"id":"demo-pump","status":"COMPLETED"}}`. A reassigned or removed order has `former: true`, the last former slot from audit, and the order's current status.

### Capacity calculation

The workload endpoint subtracts non-cancelled bookings from each technician’s effective shift. Utilisation is booked planned time divided by shift time, rounded to a percentage. For unassigned work, it tests whether available technicians can jointly cover all required skills for the same continuous interval. Inactive technicians appear only when they have recorded bookings on the selected date and do not have new capacity. A manager cannot shorten, close, or restore a shift if it would leave open work outside the new hours. Shift edits and bookings use the same technician row lock.

## 5. User interface

| Page | Use |
| --- | --- |
| `/` | Sign in and go to the appropriate page for the user’s role. |
| `/board` | Date-driven daily schedule with a calendar picker (not a week or month grid). Shows bookings, free time, planned utilisation and unassigned jobs. Date, skill and status filters. Dispatchers can open orders; managers can read the board. |
| `/assign` | Dispatcher home: all orders, repeat-entry create form, sorting and filters, and order details for editing, assigning, rescheduling, cancelling, and removal. Matching technicians show shifts and existing bookings for the proposed UTC date. |
| `/jobs` | Show the technician’s own jobs and record their part independently of teammates. |
| `/technicians` | Manager-only active and inactive roster, account creation and editing, shift overrides, and technician profiles with all-date work history. |

The board uses native tables and forms. Filters change what is displayed, not the underlying booked time used for capacity. At 700 px and below, tables stack into labeled cards, forms use one column, and controls have larger touch targets.

Board badges describe each technician’s part: **Pending start** (not started yet), **In progress**, **Incomplete** (with the technician’s reason), **Completed**, or **Cancelled**. If the planned end passes without a completion or incomplete report, the badge becomes **Expired** and distinguishes **Not started** from **Not closed**. Expiry is display-only: it does not cancel or complete the job. Use the **Not assigned** filter on the capacity board to see just the unassigned table. A worker can be completed while the team order is still in progress.

**Work orders** defaults to oldest added first and supports ordering by date or numeric priority. Filters include date added, scheduled date, priority, status, any selected technician, and availability. **Availability date** does not filter booked dates; it determines whether an unassigned order is Fully available, Partially available, or Not available. The cell shows the first full opening through 30 days after the selected date, not a reservation. The table shows assigned workers by public ID; the report shows both name and ID. After **Save order**, the create form clears and stays open. **Remove order** retains the order and audit while releasing an unstarted booking.

The technician picker opens below the other filters and supports search by name or ID. In **View**, the individual actuals and notes remain separate, while **Total actual labour** sums recorded assignment minutes, not elapsed wall-clock time. Managers can open a technician from the roster or board. The date controls daily workload only; **All work orders** always includes other dates and distinguishes the technician's status from the overall order status and former assignments.

## 6. Setup, demo, and tests

Install Node.js 22 or newer and start Docker Desktop. Run from the project directory in PowerShell:

```powershell
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
docker compose up -d --wait db
npm ci
npm run db:setup
npm run build
npm start
```

In a second terminal:

```powershell
cd web
npm ci
npm run dev
```

Open [http://127.0.0.1:3000](http://127.0.0.1:3000). Run database setup before starting the API, since on Windows a running API may lock Prisma’s generated client files.

### Demo credentials

| Username | Password | After login |
| --- | --- | --- |
| `dispatcher` | `demo1234` | Work orders, with a link to the Capacity board. |
| `technician` | `demo1234` | **My jobs** for Alex (`tech-1`), the electrical technician. |
| `blair`, `casey`, `drew` | `demo1234` | **My jobs** for the other demo technicians. |
| `manager` | `demo1234` | Capacity board with **Manage technicians**. |

To try a different role, click **Log out** and sign in with the other account’s credentials.

### Reset after a demo

Manual testing below changes the demo data. If you need to return to the initial state, stop the API with `Ctrl+C`, run `npm run db:reset` from the project root, and run `npm start` again. **This deletes and reseeds the configured development schema.** Do not run it against data you want to keep. `npm run db:setup` is not a reset; it does not revert existing demo jobs.

### Demo schedule

The clean submission seed creates exactly four active technicians with different skills: Alex (Electrical), Blair (Plumbing), Casey (HVAC) and Drew (Networking). Without an override, hours are Monday–Saturday, 09:00–17:00 UTC. The booking examples below are on **2026-01-15**. Alex has the existing 10:00–11:00 booking. The other three electrical jobs are initially unassigned; try these slots for Alex. Setup also seeds varied fictional orders using those same four technicians. Four is the test-data requirement, not an application limit on creating technicians.

| Work order ID | Time (UTC) | Expected outcome |
| --- | --- | --- |
| `conflict` | 10:30–11:30 | `409`, overlaps the existing job |
| `boundary` | 11:00–12:00 | `201`, the adjacent booking is allowed |
| `after-shift` | 17:30–18:30 | `400`, outside the shift |

### Integration tests

With PostgreSQL running and `.env` configured, run this from the project root:

```powershell
npm test
```

You do not need to stop the running app. The integration suite creates a uniquely named temporary schema, migrates and seeds it, starts its own NestJS server on an available port, and drops only that temporary schema afterwards. The final result was **22 API integration tests and 7 frontend helper tests passed**. Representative integration cases:

| Case | What the test does | Pass condition |
| --- | --- | --- |
| Boundary | Assign the electrical job to Alex from 11:00 to 12:00. | `201`; the job becomes assigned. |
| Overlap | Attempt 10:30–11:30 against the seeded 10:00–11:00 booking. | `409`. |
| After shift | Attempt 17:30–18:30. | `400`; error identifies the shift. |
| Wrong skill | Try to give an electrical job to Blair in a free slot. | `400`; error identifies the missing skill. |
| Concurrent assignment | Submit two different work orders for Alex’s 13:00–14:00 slot in parallel. | One `201`, one `409`; only the winner has an assignment and audit event. |
| Missing notes | Start the seeded job, then submit completion with no notes. | `400`; error identifies notes. |
| Cancellation | Book 15:00–16:00, see another request rejected, cancel the booking, and try again. | The replacement succeeds only after the original is cancelled. |
| Wrong role | Sign in as manager and submit an assignment. | `403`. |
| Recurring hours | Assign a job on December 24, 2026, then move it to Saturday, December 26. | Both succeed; Saturday capacity and availability match the new booking. |
| Closed hours | Try Sunday or a Monday slot starting before 09:00. | Both writes return `400`; availability is empty and Sunday has zero capacity. |
| Technician roster | Provision, rename, change skills, deactivate, and reactivate an account; race a skill edit against an order edit. | Open work blocks deactivation and removal of a required skill. Reactivation keeps credentials and history, not old tokens. Incompatible concurrent edits cannot both succeed. |
| Multi-skill team | Edit skills, reject unsuitable teams, record an incomplete attempt, and retry. | Reported completion minutes and timed incomplete minutes are preserved, the reason remains in the audit, and only the last completion closes the order. |
| Release team | Change required skills and explicitly release a scheduled team. | Status returns to Planned; the old booking is retained in the audit event. |
| Daily shifts | Set a custom Sunday shift, book work, attempt to close or restore it, then cancel and restore. | Capacity and eligibility reflect the override. Conflicts leave the stored shift unchanged. |
| Minimum duration | Attempt a short assignment, short reschedule, or longer estimate on a booked job. | No booking or audit writes occur on rejection. |
| Started work | Attempt to cancel or reschedule after Start. | `409`; assignment, actual start and audit history remain unchanged. |
| Order list and availability | Create orders with different staffing counts and durations. | The list includes closed work, sorts and filters, distinguishes full, partial, and no availability, and shows the first full opening. |
| Removal | Remove a booked team order, rebook its slot, and attempt removal of started work. | The order and audit remain; the team is released; started work returns `409`. |
| Staffing counts | Require two electricians with disjoint Monday shifts and a common Tuesday shift. | Monday is partial, Tuesday is the first full opening, and under-staffed writes leave no changes. |
| Manager work history | Read across dates after cancelling, removing and moving orders between technicians. | The manager sees own selection's history only, including former assignments; other roles receive `403`. |

To rerun only the concurrency case:

```powershell
npm run build
node --env-file-if-exists=.env --test --test-name-pattern="exactly one" test/schedule.test.cjs
```

If tests fail before the first assertion, check that Docker is running, `docker compose ps db` shows the database running, and `.env` has the connection settings from `.env.example`. Use `127.0.0.1` for the database host in this Windows setup to match the IPv4 port published by Docker.

## 7. Manual test walkthrough

Start with a clean seed and use **2026-01-15** for every booking unless a step says otherwise. Times below are UTC. Do the sections in order for the stated results. If you have data you want to keep, use the README's [separate assessment schema setup](../README.md#clean-demo-without-resetting-existing-work) instead of resetting your working database.

### A. Login and board filters

1. Open [http://127.0.0.1:3000](http://127.0.0.1:3000). Try `dispatcher` with a wrong password. The page stays on **Sign in** and shows **Invalid credentials**.
2. Sign in as `dispatcher` / `demo1234`. From **Work orders**, open **Capacity board** and select January 15, 2026. Alex should have the 10:00–11:00 job, **420 min** free, and **13%** utilisation. Blair, Casey and Drew should each show **480 min** free and **0%**. The three unassigned baseline requests appear under **Unassigned work**; `db:setup` also seeds two other unassigned orders.
3. Change **Skill** to **Electrical**. Alex remains and the other technician rows disappear. The seeded booking is in the past: if nobody has closed it, select **Expired** to see it and its follow-up label. Reset to **All statuses** to include all bookings.
4. Set both filters back to **All**. Change the **Date** to January 16, 2026 (Friday). With no jobs that day, each technician has **480 min** free. Change to January 18 (Sunday) to see zero free minutes and no eligible slots. Restore January 15.

### B. Assignment validation and boundary case

On **Work orders**, use an **Assign** link beside a **Not assigned** job. Enter both date/time fields, check the matching technician, and click **Assign** if enabled. The form prevents invalid bookings before submission; the equivalent HTTP checks are in `npm test`.

| Try this work order | Technician | Start → End on Jan 15 | Expected result |
| --- | --- | --- | --- |
| **10:30 conflict request** | Alex | 10:30 → 11:30 | Alex is **unavailable in this slot** because of the booking. |
| **17:30 after-shift request** | Alex | 17:30 → 18:30 | Alex is **unavailable in this slot** because it is outside working hours. |
| **11:00 boundary request** | Blair | 11:00 → 12:00 | Blair does not appear because the job is Electrical. |
| **11:00 boundary request** | Alex | 11:00 → 11:00 | **Start must be before end**. |
| **11:00 boundary request** | Alex | 11:00 → 12:00 | The order shows its new booking. On the board the historical demo slot appears **Expired** until the technician reports an outcome. Alex now has **360 min** free and **25%** utilisation. |

### C. Reschedule, cancel, and reuse the slot

1. On Alex’s row, click **Manage** beside **11:00 boundary request**. Confirm the form is prefilled with Alex and 11:00–12:00. Change the slot to **12:00–13:00** on January 15 and click **Reschedule**. The board shows the new time and no longer shows that job at 11:00. Alex still has **360 min** free because the duration did not change.
2. In **Work orders**, click **Manage** on the same job, click **Cancel order**, and confirm. The order and its original slot remain visible as **Cancelled**, but Alex is back to **420 min** free.
3. In **Work orders**, choose **Create order** and enter:

   | Field | Value |
   | --- | --- |
   | Customer reference | `QA-001` |
   | Summary | `Check electrical panel` |
   | Address | `10 Main Street` |
   | Required skill | Electrical |
   | Priority | `1` |
   | Expected minutes | `60` |

4. Click **Save order**. The form clears and stays open. Find the new job in the table and click **Assign**. Book Alex from **12:00 to 13:00** on January 15 in the exact slot freed by cancellation.
5. Create a second order, `QA-002`, with summary `Long electrical inspection`, skill **Electrical**, and **481** expected minutes. Leave it unassigned. On **Capacity board**, confirm its availability says **No qualified team has a long enough shared free slot**: even a completely free shift is only 480 minutes. Use the same address and priority as the first work order.
6. To test technician ownership in the next section, create `QA-003` with summary `Check water valve`, skill **Plumbing**, **60** expected minutes, and the same address and priority. Assign it to **Blair** from **10:00 to 11:00** on January 15. This succeeds even though Alex is busy then, because the conflict rule is per technician.

### D. Technician starts and completes work

1. Click **Log out** and sign in as `technician` / `demo1234`. **My jobs** should show Alex’s assigned work, including **Check electrical panel**. It must not show Blair’s **Check water valve** or unassigned dispatcher work.
2. Click **Start** on **Check electrical panel**, not the original seeded job. It changes to **In progress**. Its planned time remains **12:00–13:00**.
3. While it is in progress, log out and sign in as dispatcher. Find that job in **Work orders** and click **View**. Confirm the details are visible without edit, reschedule, cancel, or remove controls. Log back in as technician to finish it.
4. Try **Complete** with **Notes** blank. The form should block submission. Open **Mark incomplete**, enter `Waiting for a replacement part`, and click **Save as incomplete**. The row displays the reason and a **Retry** button. The dispatcher’s board also shows the reason.
5. Click **Retry**. Enter notes such as `Panel checked and breaker tested` and **35** actual minutes for the current attempt, then click **Complete**. The row shows the note and cumulative actual minutes. The **12:00–13:00** planned slot is unchanged.

### E. Manager and access control

1. Click **Log out**, sign in as `manager` / `demo1234`, and open the board for January 15. Confirm both Alex and Blair’s bookings and the unassigned table are visible, but there are no booking or assignment controls.
2. Confirm the manager cannot edit or assign orders. In a rehearsal schema, go to **Manage technicians**, then add a test technician with **Electrical** and **Plumbing**. Copy the generated credentials. Choose **Edit**, change the name or skills, and clear **Active**. Confirm the account still appears as Inactive and cannot sign in. Set **Active** again and sign in with the same credentials. Skip adding this test account in the four-person recording, or use a clean schema for recording afterwards.
3. To verify work-order permissions on the server, run the manager assignment check below. It must return `403`. A manager can still write to the technician roster.
4. Click **Log out**. Confirm you return to **Sign in**. Without signing in again, open `/board` directly; it should redirect to **Sign in** instead of loading the schedule. The same check works with `/jobs` and `/assign`.

To exercise shifts, as manager open **Manage technicians → Daily shifts**. Select Alex and a Sunday with no bookings, set `10:00–12:00` UTC, and save. Alex’s capacity for that date becomes 120 minutes on the board. The dispatcher’s picker shows the same shift. Mark the day off or restore the default once no open bookings use those hours.

### F. Edit and assign a multi-skill team

1. As dispatcher, create a new work order called **Panel and valve check**, expected minutes **60**, with **Electrical** checked. Open it from the table with **Assign**. In **Edit work order**, also check **Plumbing** and click **Save changes**.
2. Enter **December 29, 2026, 11:00–12:00 UTC** or a different free weekday slot. Only technicians with at least one required skill appear. Select Alex and Blair. Alex alone does not cover Plumbing, so **Assign** stays disabled until Blair or another available plumber is selected.
3. Click **Assign**. The job appears on both rows of the selected date. Sign in as `technician`, start Alex’s part, and complete it with notes and actual minutes. The order is still **In progress**.
4. Sign in as `blair` and start and complete Blair’s part with notes and actual minutes. The team order now shows **Completed**. Each member’s actuals remain separate.

### G. Direct API checks in PowerShell

Run these against the live demo API, not the isolated test server. The helper functions sign in and show HTTP status codes for requests that are expected to fail. `-UseBasicParsing` avoids the interactive web parsing prompt in Windows PowerShell.

```powershell
$api = 'http://127.0.0.1:3001'

function Get-DemoHeaders($username) {
    $body = @{ username = $username; password = 'demo1234' } | ConvertTo-Json
    $login = Invoke-RestMethod "$api/auth/login" -Method Post -ContentType 'application/json' -Body $body
    @{ Authorization = "Bearer $($login.accessToken)" }
}

function Get-HttpStatus([scriptblock]$operation) {
    try { [int](& $operation).StatusCode }
    catch {
        if ($null -eq $_.Exception.Response) { throw }
        [int]$_.Exception.Response.StatusCode
    }
}

$dispatcher = Get-DemoHeaders 'dispatcher'
$technician = Get-DemoHeaders 'technician'
$manager = Get-DemoHeaders 'manager'
```

**Availability and missing authentication.** For the pure seed schedule, electrical availability returns no candidates at 10:30, Alex at 11:00, and no candidates after the shift. Try this before manual writes if you want to see the seeded baseline. Requesting `/workload` without a token should return `401`.

```powershell
$query = "$api/technicians?skill=electrical"
(Invoke-RestMethod "$query&start=2026-01-15T10:30:00Z&end=2026-01-15T11:30:00Z" -Headers $dispatcher).Count  # 0
(Invoke-RestMethod "$query&start=2026-01-15T11:00:00Z&end=2026-01-15T12:00:00Z" -Headers $dispatcher).name   # Alex
(Invoke-RestMethod "$query&start=2026-01-15T17:30:00Z&end=2026-01-15T18:30:00Z" -Headers $dispatcher).Count  # 0
Get-HttpStatus { Invoke-WebRequest "$api/workload?date=2026-01-15" -UseBasicParsing }  # 401
```

**Manager cannot assign.** `conflict` is seeded and stays unassigned during the manual walkthrough. This request must fail before making any scheduling change.

```powershell
$slot = @{ technicianIds = @('tech-1'); plannedStart = '2026-01-15T14:00:00Z'; plannedEnd = '2026-01-15T15:00:00Z' } | ConvertTo-Json
Get-HttpStatus {
    Invoke-WebRequest "$api/work-orders/conflict/assign" -UseBasicParsing -Method Post -Headers $manager -ContentType 'application/json' -Body $slot
}  # 403
```

**Technician cannot change Blair’s job and must submit notes.** Run after sections C and D have created the two test jobs and **Check electrical panel** has been started, but before completing it. These requests are expected to fail; they should not change either job.

```powershell
$board = Invoke-RestMethod "$api/workload?date=2026-01-15" -Headers $dispatcher
$jobs = @($board.technicians | ForEach-Object { $_.jobs })
$blairJob = ($jobs | Where-Object { $_.workOrder.customerRef -eq 'QA-003' } | Select-Object -First 1).workOrder.id
$alexJob = ($jobs | Where-Object { $_.workOrder.customerRef -eq 'QA-001' } | Select-Object -First 1).workOrder.id
if (-not $blairJob -or -not $alexJob) { throw 'Create and assign QA-001 and QA-003 first.' }

Get-HttpStatus {
    Invoke-WebRequest "$api/work-orders/$blairJob/start" -UseBasicParsing -Method Post -Headers $technician
}  # 403
Get-HttpStatus {
    Invoke-WebRequest "$api/work-orders/$alexJob/complete" -UseBasicParsing -Method Post -Headers $technician -ContentType 'application/json' -Body '{}'
}  # 400
Get-HttpStatus {
    Invoke-WebRequest "$api/work-orders/$alexJob/reschedule" -UseBasicParsing -Method Post -Headers $dispatcher -ContentType 'application/json' -Body $slot
}  # 409 while the job is in progress
```

## 8. Code walkthrough

Use this section as a quick map. For the actual code of each block directly beside its explanation, go to [Annotated source](#9-annotated-source-every-code-block-explained).

### Project configuration and database

| File or block | What it does |
| --- | --- |
| `package.json` → `scripts` | `build` compiles the TypeScript API, `start` reads `.env` and launches it, `db:setup` deploys migrations, generates the client, and seeds the database, and `db:reset` rebuilds and reseeds the configured schema. `test` builds before launching Node’s test runner. |
| `tsconfig.json` | Emits server JavaScript to `dist/`. The decorator options let NestJS read routing and dependency-injection metadata. |
| `compose.yaml` | Starts the `db` service and maps PostgreSQL to `127.0.0.1:5432`. The named volume keeps the database when the container stops. |
| `.env.example` and `.gitignore` | The example lists the required database URL and signing secret. `.gitignore` excludes real `.env` values, generated builds, and installed packages. |
| `prisma/schema.prisma` → `generator`, `datasource`, and enums | Generates the database client, takes the PostgreSQL connection from `DATABASE_URL`, and defines valid role and status values. |
| `schema.prisma` → model relations | The user-to-technician link supports ownership checks. Two joins connect skills to technicians and orders. The composite assignment key prevents duplicate team members while allowing multiple technicians per order. |
| `prisma/migrations/…/migration.sql` | Applies the schema to PostgreSQL: enums, tables, foreign keys, and indexes, including the technician/time index used by booking queries. The migration lock records the PostgreSQL provider. |
| `prisma/seed.cjs` → `time()` and `seed()` | Builds UTC demo timestamps, four technicians and their login accounts, and example jobs. `upsert` avoids duplicating existing demo rows. The initial booking and its audit event are created together. |

### NestJS startup and authentication

| File or block | What it does |
| --- | --- |
| `src/main.ts` → `AppModule` | Registers the authentication and schedule controllers, a Prisma client, and the JWT module. It requires `JWT_SECRET` and configures tokens to expire after eight hours. |
| `src/main.ts` → `main()` | Binds the API to `127.0.0.1:3001`. The `require.main` check lets tests import `AppModule` without starting a second fixed-port server. |
| `src/auth.ts` → `AuthController.login()` | Validates the credential fields, loads the user, compares the `scrypt` password hash with `timingSafeEqual`, and returns `accessToken` and `role`. It never returns the hash. |
| `src/auth.ts` → `Roles()` and `AuthGuard.canActivate()` | `Roles()` tags an endpoint with allowed roles. The guard extracts and verifies the bearer token, compares its role to the endpoint’s list, and places the verified identity on `request.user` for ownership checks. |

### Scheduling controller (`src/schedule.ts`)

| Block | What it does |
| --- | --- |
| `text()`, `integer()`, and `day()` | Normalize required text, validate integer fields, and verify that the workload query is a real `YYYY-MM-DD` date. Invalid input gets `400`. |
| `slot()` and `overlap()` | `slot()` reads timezone-qualified timestamps and rejects a zero or negative interval. `overlap()` returns the strict Prisma predicates used for half-open overlap checks. |
| `assignmentValue()` and `lockedOrder()` | Convert the booked slot to JSON-safe values for the event, and lock a work-order row before re-reading it. That re-read lets concurrent operations validate the latest status. |
| `workingShift()` and `containsSlot()` | Use a technician’s dated override when present; otherwise use 09:00–17:00 UTC Monday–Saturday. Check that a whole slot fits inside the effective shift. |
| `technicians()` | Looks for active technicians by skill and optionally checks duration, effective shifts, and overlaps. It is an availability lookup, not a reservation. |
| `dailyShift()`, `setDailyShift()`, and `resetDailyShift()` | Manager-only operations to read, change, or restore the shift for a date. Changes use the technician lock and cannot displace open bookings. |
| `addTechnician()` and `changeTechnician()` | Manager-only roster actions. Create the technician and login atomically. Edits lock the technician and reject deactivation or removal of a skill required by open work. Bookings and edits to assigned orders use the same technician locks. |
| `create()` and `update()` | Validate work-order details and skill IDs. Edits keep the team if it still matches, or explicitly release it and return to Planned. |
| `assign()`, `reschedule()`, and `schedule()` | Lock the job and every selected technician, then check collective skills and availability. Save the full team and audit event in one transaction; a single overlap rejects the request. |
| `cancel()` | Locks the job, rejects an already completed or cancelled job, and saves the new status and audit event. Keeping the old planned slot allows display; the availability queries ignore it because the status is Cancelled. |
| `orders()` and `removeOrder()` | List all orders for the dispatcher. Removal locks an unstarted order, clears the booking, keeps the order as Removed, and records the former booking in the audit. |
| `start()`, `complete()`, `incomplete()`, and `progress()` | Lock the order, verify membership, and record reported completion minutes or timed incomplete minutes. Only the last successful completion closes the order. |
| `workload()` | Resolves each effective shift and loads jobs for the chosen day. For a technician, the query is scoped to their ID and skips unassigned orders. Gaps between bookings supply free minutes, utilisation, and the unassigned-job eligibility check. |

For example, the overlap helper makes both boundaries strict:

```typescript
function overlap(start: Date, end: Date) {
  return { plannedStart: { lt: end }, plannedEnd: { gt: start } };
}
```

Here `start` and `end` belong to the **new** slot. `plannedStart` and `plannedEnd` are columns on an **existing** booking. An existing booking ending exactly at `start` therefore fails the `gt` test and does not block the new slot. This helper is shared by availability, assignment, and the workload’s selection of jobs intersecting the day.

The other important ordering is **lock → check → write**. Checking for overlaps before taking the technician lock would allow both requests to see an empty slot. In `schedule()`, even if two work orders are different, both requests must lock the same technician row before running the overlap query. The losing request sees the winner’s committed row and never reaches the assignment and event writes.

### Next.js frontend and tests

| File or block | What it does |
| --- | --- |
| `web/package.json` and `web/next.config.js` | Define how to run and build Next.js. The rewrite forwards `/api/...` to NestJS so the browser can use the same origin as the pages. |
| `web/api.js` → `requireRole()` | Redirects a visitor whose browser session is missing or does not have the expected role. This is for navigation only; all real permission checks are enforced in NestJS. |
| `web/api.js` → `logout()` and `api()` | `logout()` clears the saved token and role and replaces the current page with sign-in. `api()` adds the bearer token, sends JSON when needed, surfaces errors in the page, and calls `logout()` if a protected request returns `401`. The remaining helpers format UTC times and status labels. |
| `web/pages/_app.js` and `web/styles.css` | Provide the shared header and styling for native controls, alerts, and tables that stack on small screens. No scheduling rules live here. |
| `web/pages/index.js` → `login()` | Calls the login endpoint, stores the returned session values, and routes technicians to `/jobs`, dispatchers to `/assign`, and managers to `/board`. |
| `web/pages/board.js` → `useEffect`, `visibleRows`, and tables | Fetches the workload by date. It filters already-loaded data by skill and status and displays the capacity values the API calculated. Dispatcher controls appear only for the dispatcher role. |
| `web/pages/assign.js` → `OrderFields`, `TeamForm`, and handlers | Shares the create/edit fields, narrows choices by required skills and slot, and sends a complete team to assign or reschedule. |
| `web/components/OrderTable.js`, `web/order-list.mjs`, and `web/components/DatePicker.js` | Show and filter the full order list, derive displayed status, and support day-by-day browsing. |
| `web/pages/jobs.js` → `useEffect`, `progress()`, and forms | Loads the technician’s jobs and requires notes and actual minutes at completion. |
| `web/pages/technicians.js` | Provides roster and shift management, date-specific capacity, and a separate all-date technician work history. |
| `test/schedule.test.cjs` → setup and teardown | Creates an isolated schema, runs the same migration and seed, starts the actual API, and signs in as the seeded users. After the tests it closes the app and removes only that test schema. |
| `test/schedule.test.cjs` → helpers and `test()` cases | `post()`, `assign()`, and `expectStatus()` exercise real HTTP routes. The parallel case uses `Promise.all`, then reads PostgreSQL to verify the winner has an assignment and event and the loser has neither. |

## 9. Annotated source: every code block explained

Each listing below is a verbatim range from a source file. The explanation immediately before it follows what that range does, including its inputs, outputs and decisions. Some ranges are inside an open function or JSX element; read them in order. No lines are replaced by ellipses. For a single copyable block per file, use the [source code appendix](#10-source-code-appendix).

Jump to [project configuration](#project-configuration), [database and seed data](#database-schema-migration-and-demo-data), [server startup and authentication](#server-startup-and-authentication-code), [scheduling API](#scheduling-api), [browser UI](#nextjs-and-the-browser-ui), or [integration tests](#integration-test-suite).

### Project configuration

#### Annotated: `.gitignore`

##### Items excluded from source control (lines 1–4)

The four patterns exclude installed npm dependencies, the private local environment file, the compiled NestJS output, and the Next.js output. The source, example settings and lockfiles remain available to recreate them.

```text
node_modules/
.env
dist/
.next/
```

#### Annotated: `.env.example`

##### Database connection and JWT signing (lines 1–2)

The URL supplies the demo PostgreSQL username, password, published IPv4 address, database and Prisma schema. JWT_SECRET is used by NestJS to sign and verify tokens; this is a local placeholder, not a production secret. Copy this template to .env before starting the API.

```text
DATABASE_URL=postgresql://scheduler:scheduler@127.0.0.1:5432/scheduler?schema=public
JWT_SECRET=local-demo-only-change-this-secret
```

#### Annotated: `compose.yaml`

##### Start and persist PostgreSQL (lines 1–14)

The db service uses the PostgreSQL 16 image. The POSTGRES_* values initialize a new volume with the demo user and database. The port mapping publishes the container’s database on local IPv4 only. The final volumes block declares persistent storage, so stopping the container does not delete the schedule.

```yaml
services:
  db:
    image: postgres:16
    environment:
      POSTGRES_USER: scheduler
      POSTGRES_PASSWORD: scheduler
      POSTGRES_DB: scheduler
    ports:
      - "127.0.0.1:5432:5432"
    volumes:
      - db-data:/var/lib/postgresql/data

volumes:
  db-data:
```

#### Annotated: `package.json`

##### Build, run, migrate, seed and test (lines 1-29)

The scripts build the server, start the compiled entry point with .env, or build and run Node’s test runner. db:setup deploys SQL, generates the client and invokes the seed command registered under prisma. db:reset intentionally discards the configured schema. The dependency lists distinguish the API runtime from its TypeScript compiler, Prisma CLI and Node type definitions.

```json
{
  "name": "work-schedule",
  "private": true,
  "scripts": {
    "build": "tsc",
    "start": "node --env-file-if-exists=.env dist/main.js",
    "test": "npm run build && node --env-file-if-exists=.env --test test/schedule.test.cjs test/board-status.test.mjs test/order-list.test.mjs",
    "db:setup": "prisma migrate deploy && prisma generate && prisma db seed",
    "db:reset": "prisma migrate reset --force",
    "db:replace-demo": "node --env-file-if-exists=.env prisma/seed.cjs --replace-local-demo"
  },
  "prisma": {
    "seed": "node prisma/seed.cjs --varied"
  },
  "dependencies": {
    "@nestjs/common": "12.7.6",
    "@nestjs/core": "12.7.6",
    "@nestjs/jwt": "12.0.6",
    "@nestjs/platform-express": "12.7.6",
    "@prisma/client": "6.19.0",
    "reflect-metadata": "^0.2.2",
    "rxjs": "^7.8.2"
  },
  "devDependencies": {
    "@types/node": "^22.0.0",
    "prisma": "6.19.0",
    "typescript": "5.9.3"
  }
}
```

#### Annotated: `tsconfig.json`

##### Compile only the NestJS sources (lines 1–12)

The compiler reads src/**/*.ts and emits ES2022 CommonJS into dist. Strict checking catches invalid types; the two decorator options provide NestJS with route and injection metadata. skipLibCheck skips type-checking dependency declarations, not the actual source.

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "commonjs",
    "outDir": "dist",
    "strict": true,
    "experimentalDecorators": true,
    "emitDecoratorMetadata": true,
    "skipLibCheck": true
  },
  "include": ["src/**/*.ts"]
}
```

### Database schema, migration and demo data

#### Annotated: `prisma/schema.prisma`

##### Client, connection and enums (lines 1–24)

Generate Prisma Client using the PostgreSQL URL. The enums constrain stored roles and work-order states.

```prisma
generator client {
  provider = "prisma-client-js"
}

datasource db {
  provider = "postgresql"
  url      = env("DATABASE_URL")
}

enum Role {
  DISPATCHER
  TECHNICIAN
  MANAGER
}

enum Status {
  PLANNED
  ASSIGNED
  IN_PROGRESS
  COMPLETED
  CANCELLED
  REMOVED
}

```

##### User, technician and skill relationships (lines 25–56)

Keep internal IDs for relationships and audit, add a unique public technician ID and a counter for each year.

```prisma
model User {
  username     String      @id
  passwordHash String
  role         Role
  technicianId String?     @unique
  technician    Technician? @relation(fields: [technicianId], references: [id])
}

model TechnicianIdCounter {
  year       Int @id
  lastNumber Int
}

model Technician {
  id          String               @id @default(cuid())
  publicId    String               @unique @default(dbgenerated())
  name        String
  active      Boolean              @default(true)
  sessionVersion Int               @default(0)
  skills      Skill[]
  shifts      Shift[]
  assignments ScheduleAssignment[]
  user        User?
}

model Skill {
  id          String       @id @default(cuid())
  name        String       @unique
  technicians Technician[]
  workOrders  WorkOrder[] @relation("RequiredSkills")
}

```

##### Daily shift overrides (lines 57–68)

A dated record overrides the recurring default for one technician. A unique technician/date pair allows an atomic upsert. A day off has no usable window.

```prisma
model Shift {
  id           String     @id @default(cuid())
  technicianId String
  technician   Technician @relation(fields: [technicianId], references: [id])
  date         DateTime   @db.Date
  start        DateTime   @db.Timestamptz(3)
  end          DateTime   @db.Timestamptz(3)
  dayOff       Boolean    @default(false)

  @@unique([technicianId, date])
}

```

##### Order details and team status (lines 69–84)

Order fields include estimated minutes, skill tags, optional per-skill staffing counts and overall status. A missing count is one.

```prisma
model WorkOrder {
  id              String              @id @default(cuid())
  customerRef     String
  summary         String
  requiredSkills  Skill[]             @relation("RequiredSkills")
  skillCounts     Json                @default("{}")
  priority        Int
  address         String
  expectedMinutes Int
  status          Status              @default(PLANNED)
  version         Int                 @default(1)
  createdAt       DateTime?           @default(now()) @db.Timestamptz(3)
  assignments     ScheduleAssignment[]
  events          ScheduleEvent[]
}

```

##### One assignment per order and technician (lines 85–101)

The composite key prevents duplicate membership. Teammates share the planned window. Each member has their latest attempt timestamps, cumulative actual minutes, notes, and an optional incomplete reason.

```prisma
model ScheduleAssignment {
  workOrderId   String
  workOrder     WorkOrder  @relation(fields: [workOrderId], references: [id])
  technicianId String
  technician    Technician @relation(fields: [technicianId], references: [id])
  plannedStart  DateTime   @db.Timestamptz(3)
  plannedEnd    DateTime   @db.Timestamptz(3)
  actualStart   DateTime?  @db.Timestamptz(3)
  actualEnd     DateTime?  @db.Timestamptz(3)
  actualMinutes Int?
  notes         String?
  incompleteReason String?

  @@id([workOrderId, technicianId])
  @@index([technicianId, plannedStart])
}

```

##### Audit rows (lines 102–110)

Each event references a work order and can describe an old and new value in JSON. The database records when the event was created.

```prisma
model ScheduleEvent {
  id          String    @id @default(cuid())
  workOrderId String
  workOrder   WorkOrder @relation(fields: [workOrderId], references: [id])
  action      String
  oldValue    Json?
  newValue    Json?
  createdAt   DateTime  @default(now()) @db.Timestamptz(3)
}
```

#### Annotated: `prisma/migrations/migration_lock.toml`

##### Migration provider (lines 1–1)

Declares that the migration directory belongs to PostgreSQL so the Prisma CLI can detect an incompatible provider change.

```toml
provider = "postgresql"
```

#### Annotated: `prisma/migrations/20260115000000_init/migration.sql`

##### Create role and status types, users, technicians, skills and shifts (lines 1–33)

Creates the actual PostgreSQL enum types and base tables. NOT NULL enforces required values; each PRIMARY KEY gives the table a stable row identity. A user’s technician ID is nullable, and shift date and timestamps use different database types.

```sql
CREATE TYPE "Role" AS ENUM ('DISPATCHER', 'TECHNICIAN', 'MANAGER');
CREATE TYPE "Status" AS ENUM ('PLANNED', 'ASSIGNED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED');

CREATE TABLE "User" (
    "username" TEXT NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "role" "Role" NOT NULL,
    "technicianId" TEXT,
    CONSTRAINT "User_pkey" PRIMARY KEY ("username")
);

CREATE TABLE "Technician" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    CONSTRAINT "Technician_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "Skill" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    CONSTRAINT "Skill_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "Shift" (
    "id" TEXT NOT NULL,
    "technicianId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "start" TIMESTAMPTZ(3) NOT NULL,
    "end" TIMESTAMPTZ(3) NOT NULL,
    CONSTRAINT "Shift_pkey" PRIMARY KEY ("id")
);

```

##### Create work orders, assignments, events and the skill join table (lines 34–74)

WorkOrder starts at PLANNED/version 1 by default. Planned and actual times are deliberately placed in separate tables. The assignment’s primary key is the work-order ID. Events store JSONB snapshots. The pair of IDs in the join table is unique because it is a composite primary key.

```sql
CREATE TABLE "WorkOrder" (
    "id" TEXT NOT NULL,
    "customerRef" TEXT NOT NULL,
    "summary" TEXT NOT NULL,
    "requiredSkillId" TEXT NOT NULL,
    "priority" INTEGER NOT NULL,
    "address" TEXT NOT NULL,
    "expectedMinutes" INTEGER NOT NULL,
    "actualMinutes" INTEGER,
    "actualStart" TIMESTAMPTZ(3),
    "actualEnd" TIMESTAMPTZ(3),
    "notes" TEXT,
    "status" "Status" NOT NULL DEFAULT 'PLANNED',
    "version" INTEGER NOT NULL DEFAULT 1,
    CONSTRAINT "WorkOrder_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ScheduleAssignment" (
    "workOrderId" TEXT NOT NULL,
    "technicianId" TEXT NOT NULL,
    "plannedStart" TIMESTAMPTZ(3) NOT NULL,
    "plannedEnd" TIMESTAMPTZ(3) NOT NULL,
    CONSTRAINT "ScheduleAssignment_pkey" PRIMARY KEY ("workOrderId")
);

CREATE TABLE "ScheduleEvent" (
    "id" TEXT NOT NULL,
    "workOrderId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "oldValue" JSONB,
    "newValue" JSONB,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ScheduleEvent_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "_SkillToTechnician" (
    "A" TEXT NOT NULL,
    "B" TEXT NOT NULL,
    CONSTRAINT "_SkillToTechnician_AB_pkey" PRIMARY KEY ("A", "B")
);

```

##### Indexes and foreign keys (lines 75–88)

The unique indexes enforce one linked user per technician and one skill row per name. Other indexes support lookups. Foreign keys stop records from referencing non-existent rows. SET NULL detaches a deleted technician from a user; RESTRICT protects required references; CASCADE cleans up join rows when a linked record is deleted. No SQL overlap constraint is declared: the API enforces overlap in a row-locking transaction.

```sql
CREATE UNIQUE INDEX "User_technicianId_key" ON "User"("technicianId");
CREATE UNIQUE INDEX "Skill_name_key" ON "Skill"("name");
CREATE INDEX "Shift_technicianId_date_idx" ON "Shift"("technicianId", "date");
CREATE INDEX "ScheduleAssignment_technicianId_plannedStart_idx" ON "ScheduleAssignment"("technicianId", "plannedStart");
CREATE INDEX "_SkillToTechnician_B_index" ON "_SkillToTechnician"("B");

ALTER TABLE "User" ADD CONSTRAINT "User_technicianId_fkey" FOREIGN KEY ("technicianId") REFERENCES "Technician"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Shift" ADD CONSTRAINT "Shift_technicianId_fkey" FOREIGN KEY ("technicianId") REFERENCES "Technician"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "WorkOrder" ADD CONSTRAINT "WorkOrder_requiredSkillId_fkey" FOREIGN KEY ("requiredSkillId") REFERENCES "Skill"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ScheduleAssignment" ADD CONSTRAINT "ScheduleAssignment_workOrderId_fkey" FOREIGN KEY ("workOrderId") REFERENCES "WorkOrder"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ScheduleAssignment" ADD CONSTRAINT "ScheduleAssignment_technicianId_fkey" FOREIGN KEY ("technicianId") REFERENCES "Technician"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ScheduleEvent" ADD CONSTRAINT "ScheduleEvent_workOrderId_fkey" FOREIGN KEY ("workOrderId") REFERENCES "WorkOrder"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "_SkillToTechnician" ADD CONSTRAINT "_SkillToTechnician_A_fkey" FOREIGN KEY ("A") REFERENCES "Skill"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "_SkillToTechnician" ADD CONSTRAINT "_SkillToTechnician_B_fkey" FOREIGN KEY ("B") REFERENCES "Technician"("id") ON DELETE CASCADE ON UPDATE CASCADE;
```

#### Annotated: `prisma/migrations/20261231000000_team_assignments/migration.sql`

##### Copy existing skill requirements (lines 1–10)

Open one transaction, create the join and its reverse index, and copy each existing work order’s required skill before removing the old column. A failed migration rolls back the DDL and copies together.

```sql
BEGIN;

CREATE TABLE "_RequiredSkills" (
    "A" TEXT NOT NULL REFERENCES "Skill"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "B" TEXT NOT NULL REFERENCES "WorkOrder"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "_RequiredSkills_AB_pkey" PRIMARY KEY ("A", "B")
);
CREATE INDEX "_RequiredSkills_B_index" ON "_RequiredSkills"("B");
INSERT INTO "_RequiredSkills" ("A", "B") SELECT "requiredSkillId", "id" FROM "WorkOrder";

```

##### Extend assignments and preserve actuals (lines 11–23)

Replace the single-column key with the order-and-technician pair. Add member-level actuals and copy them from each existing order into its existing assignment.

```sql
ALTER TABLE "ScheduleAssignment"
    DROP CONSTRAINT "ScheduleAssignment_pkey",
    ADD CONSTRAINT "ScheduleAssignment_pkey" PRIMARY KEY ("workOrderId", "technicianId"),
    ADD COLUMN "actualStart" TIMESTAMPTZ(3),
    ADD COLUMN "actualEnd" TIMESTAMPTZ(3),
    ADD COLUMN "actualMinutes" INTEGER,
    ADD COLUMN "notes" TEXT;

UPDATE "ScheduleAssignment" AS a
SET "actualStart" = w."actualStart", "actualEnd" = w."actualEnd",
    "actualMinutes" = w."actualMinutes", "notes" = w."notes"
FROM "WorkOrder" AS w WHERE a."workOrderId" = w."id";

```

##### Remove superseded columns (lines 24–31)

The new relations now hold the old values, so the work-order columns can be dropped without discarding the existing booking or completion information.

```sql
ALTER TABLE "WorkOrder"
    DROP COLUMN "requiredSkillId",
    DROP COLUMN "actualStart",
    DROP COLUMN "actualEnd",
    DROP COLUMN "actualMinutes",
    DROP COLUMN "notes";

COMMIT;
```

#### Annotated: `prisma/migrations/20261231010000_daily_shifts/migration.sql`

##### One override per technician and UTC date (lines 1-7)

Keep existing shift windows, add the day-off flag, and replace the legacy index with a unique one in a transaction.

```sql
BEGIN;

ALTER TABLE "Shift" ADD COLUMN "dayOff" BOOLEAN NOT NULL DEFAULT false;
CREATE UNIQUE INDEX "Shift_technicianId_date_key" ON "Shift"("technicianId", "date");
DROP INDEX "Shift_technicianId_date_idx";

COMMIT;
```

#### Annotated: `prisma/migrations/20261231020000_technician_incomplete/migration.sql`

##### Store incomplete reasons (lines 1-1)

Add an optional reason to each assignment without changing existing rows or work order statuses.

```sql
ALTER TABLE "ScheduleAssignment" ADD COLUMN "incompleteReason" TEXT;
```

#### Annotated: `prisma/migrations/20261231030000_order_created_at/migration.sql`

##### Track new creation dates and support removal (lines 1-8)

Set a default for new creation timestamps without inventing dates for existing work, and add a Removed status.

```sql
BEGIN;

-- Existing orders do not have a reliable creation timestamp. Leave those dates unknown.
ALTER TABLE "WorkOrder" ADD COLUMN "createdAt" TIMESTAMPTZ(3);
ALTER TABLE "WorkOrder" ALTER COLUMN "createdAt" SET DEFAULT CURRENT_TIMESTAMP;
ALTER TYPE "Status" ADD VALUE 'REMOVED';

COMMIT;
```

#### Annotated: `prisma/migrations/20261231040000_staffing_and_technician_ids/migration.sql`

##### Staff counts and stable public IDs (lines 1-42)

Store count overrides and issue friendly IDs without rewriting foreign keys. A database counter allocates distinct numbers, including on concurrent inserts. Existing technicians use the issuance year.

```sql
ALTER TABLE "WorkOrder" ADD COLUMN "skillCounts" JSONB NOT NULL DEFAULT '{}';
ALTER TABLE "Technician" ADD COLUMN "publicId" TEXT;

CREATE TABLE "TechnicianIdCounter" (
  "year" INTEGER PRIMARY KEY,
  "lastNumber" INTEGER NOT NULL
);

CREATE FUNCTION next_technician_public_id(technician_name TEXT) RETURNS TEXT
LANGUAGE plpgsql AS $$
DECLARE
  issued_year INTEGER := EXTRACT(YEAR FROM CURRENT_TIMESTAMP AT TIME ZONE 'UTC');
  serial_number INTEGER;
  prefix TEXT := rpad(left(regexp_replace(upper(normalize(technician_name, NFKD)), '[^A-Z]', '', 'g'), 2), 2, 'X');
BEGIN
  INSERT INTO "TechnicianIdCounter" ("year", "lastNumber") VALUES (issued_year, 1)
  ON CONFLICT ("year") DO UPDATE SET "lastNumber" = "TechnicianIdCounter"."lastNumber" + 1
  RETURNING "lastNumber" INTO serial_number;
  RETURN prefix || '-' || issued_year || '-' || lpad(serial_number::text, greatest(3, length(serial_number::text)), '0');
END;
$$;

DO $$
DECLARE tech RECORD;
BEGIN
  FOR tech IN SELECT "id", "name" FROM "Technician" ORDER BY "id" LOOP
    UPDATE "Technician" SET "publicId" = next_technician_public_id(tech."name") WHERE "id" = tech."id";
  END LOOP;
END;
$$;

CREATE FUNCTION set_technician_public_id() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."publicId" IS NULL THEN
    NEW."publicId" := next_technician_public_id(NEW."name");
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "Technician_publicId_insert" BEFORE INSERT ON "Technician" FOR EACH ROW EXECUTE FUNCTION set_technician_public_id();
ALTER TABLE "Technician" ALTER COLUMN "publicId" SET NOT NULL;
CREATE UNIQUE INDEX "Technician_publicId_key" ON "Technician"("publicId");
```

#### Annotated: `prisma/migrations/20270101000000_technician_session_version/migration.sql`

##### Add a technician session version (lines 1–1)

Add a version with a default of zero without replacing any records. Increment it on deactivation to invalidate old technician tokens.

```sql
ALTER TABLE "Technician" ADD COLUMN "sessionVersion" INTEGER NOT NULL DEFAULT 0;
```

#### Annotated: `prisma/seed.cjs`

##### Database client and demo clock (lines 1-65)

Keep the original fixed assessment date and define optional varied fixtures on nearby UTC workdays, with planned and actual data plus an audit trail.

```javascript
const { randomBytes, scryptSync } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();
const date = '2026-01-15';
const time = (hhmm) => new Date(`${date}T${hhmm}:00Z`);
const replace = process.argv.includes('--replace-local-demo');
const varied = replace || process.argv.includes('--varied');

function workday(offset) {
  const day = new Date();
  const direction = Math.sign(offset);
  for (let remaining = Math.abs(offset); remaining;) {
    day.setUTCDate(day.getUTCDate() + direction);
    if (day.getUTCDay() !== 0) remaining--;
  }
  return day.toISOString().slice(0, 10);
}

async function seedVariety(tx) {
  const past = workday(-1), earlier = workday(-2), next = workday(1), later = workday(2);
  const fixtures = [
    // Key, summary, skills, priority, estimate, status, date, slot, assignment reports.
    ['panel', 'Replace workshop panel', ['electrical'], 3, 60, 'COMPLETED', earlier, '09:00', '10:00', [
      ['tech-1', '09:02', '09:47', 45, 'Replaced the breaker and tested both circuits.']]],
    ['pump', 'Repair pump and control circuit', ['electrical', 'plumbing'], 4, 90, 'COMPLETED', past, '13:00', '14:30', [
      ['tech-1', '13:01', '14:08', 67, 'Rewired the control relay and tested the interlock.'],
      ['tech-2', '13:00', '14:15', 75, 'Replaced the pump seal; no leaks on test.']]],
    ['filter', 'Replace air intake filter', ['hvac'], 2, 45, 'ASSIGNED', past, '10:00', '10:45', [['tech-3']]],
    ['switch', 'Trace warehouse switch outage', ['networking'], 5, 60, 'IN_PROGRESS', past, '14:00', '15:00', [['tech-4', '14:04']]],
    ['valve', 'Inspect loading bay shutoff valve', ['plumbing'], 3, 60, 'IN_PROGRESS', earlier, '11:00', '12:00', [
      ['tech-2', '11:05', '11:24', 19, null, 'Replacement valve did not match the fitting.']]],
    ['sensor', 'Fit cold room temperature sensor', ['hvac'], 4, 60, 'ASSIGNED', next, '09:30', '10:30', [['tech-3']]],
    ['wifi', 'Survey office Wi-Fi coverage', ['networking'], 2, 90, 'ASSIGNED', later, '14:00', '15:30', [['tech-4']]],
    ['meter', 'Inspect electrical meter cabinet', ['electrical'], 2, 60, 'CANCELLED', next, '15:00', '16:00', [['tech-1']]],
    ['drain', 'Check kitchen drain', ['plumbing'], 1, 30, 'PLANNED', past],
    ['rebuild', 'Full plant rewiring', ['electrical'], 5, 510, 'PLANNED', earlier],
  ];
  for (const [key, summary, skills, priority, expectedMinutes, status, day, start, end, reports = []] of fixtures) {
    const at = (clock) => new Date(`${day}T${clock}:00Z`);
    const events = [];
    const assignments = reports.map(([technicianId, began, finished, actualMinutes, notes, incompleteReason]) => {
      if (began) events.push({ action: 'START', createdAt: at(began), newValue: { technicianId } });
      if (finished) events.push({ action: incompleteReason ? 'INCOMPLETE' : 'COMPLETE', createdAt: at(finished), newValue: {
        technicianId, actualMinutes, ...(incompleteReason ? { reason: incompleteReason } : { completionMinutes: actualMinutes }),
      } });
      return { technicianId, plannedStart: at(start), plannedEnd: at(end), actualStart: began ? at(began) : null,
        actualEnd: finished ? at(finished) : null, actualMinutes, notes, incompleteReason };
    });
    const createdAt = at('07:00');
    if (assignments.length) events.unshift({ action: 'ASSIGN', createdAt: at('07:10'), newValue: {
      technicianIds: reports.map(([id]) => id), plannedStart: at(start).toISOString(), plannedEnd: at(end).toISOString(),
    } });
    if (status === 'CANCELLED') events.push({ action: 'CANCEL', createdAt: at('07:30'), newValue: { status } });
    const id = `demo-${key}`;
    await tx.workOrder.upsert({ where: { id }, update: {}, create: {
      id, customerRef: `DEMO-${key.toUpperCase()}`, summary, address: `${priority * 10} Example Avenue`, priority,
      expectedMinutes, status, version: 1 + events.length,
      createdAt: day > past ? new Date(`${past}T07:00:00Z`) : createdAt,
      requiredSkills: { connect: skills.map((id) => ({ id })) }, assignments: { create: assignments }, events: { create: events },
    } });
  }
  return { earlier, past, next, later };
}

```

##### Technicians, skills and demo shift fixtures (lines 66-100)

Check the explicit local database guard before replacing demo records; then create the technicians, skills and baseline shifts in the same transaction as the fixtures.

```javascript
async function seed() {
  if (replace) {
    const url = new URL(process.env.DATABASE_URL);
    if (url.hostname !== '127.0.0.1' || url.port !== '5432' || url.pathname !== '/scheduler' || url.searchParams.get('schema') !== 'public') {
      throw new Error('Replacement is restricted to the local scheduler/public demo database.');
    }
  }
  const dates = await prisma.$transaction(async (tx) => {
    if (replace) {
      await tx.scheduleEvent.deleteMany();
      await tx.scheduleAssignment.deleteMany();
      await tx.workOrder.deleteMany();
      await tx.user.deleteMany();
      await tx.shift.deleteMany();
      await tx.technician.deleteMany();
      await tx.skill.deleteMany();
    }
    for (const [id, name, skill] of [
      ['tech-1', 'Alex', 'Electrical'],
      ['tech-2', 'Blair', 'Plumbing'],
      ['tech-3', 'Casey', 'HVAC'],
      ['tech-4', 'Drew', 'Networking'],
    ]) {
      await tx.technician.upsert({
        where: { id },
        update: {},
        create: {
          id,
          name,
          skills: { create: { id: skill.toLowerCase(), name: skill } },
          shifts: { create: { date: time('00:00'), start: time('09:00'), end: time('17:00') } },
        },
      });
    }

```

##### Demo logins (lines 101-118)

Provide a login for each seeded technician, plus dispatcher and manager. Skip technicians with an account already linked and upsert by username. Store a salted scrypt hash, not the plaintext demo password.

```javascript
    for (const [username, role, technicianId] of [
      ['dispatcher', 'DISPATCHER', null],
      ['technician', 'TECHNICIAN', 'tech-1'],
      ['blair', 'TECHNICIAN', 'tech-2'],
      ['casey', 'TECHNICIAN', 'tech-3'],
      ['drew', 'TECHNICIAN', 'tech-4'],
      ['manager', 'MANAGER', null],
    ]) {
      if (technicianId && await tx.user.findUnique({ where: { technicianId } })) continue;
      const salt = randomBytes(16).toString('hex');
      const passwordHash = `${salt}:${scryptSync('demo1234', salt, 64).toString('hex')}`;
      await tx.user.upsert({
        where: { username },
        update: {},
        create: { username, role, technicianId, passwordHash },
      });
    }

```

##### Sample jobs and initial assignment (lines 119-160)

Connect each demo order to Electrical via the required-skills relation. Create the initial single-member booking and its event together; leave the other three planned.

```javascript
    for (const [id, summary] of [
      ['booked', 'Existing electrical job'],
      ['conflict', '10:30 conflict request'],
      ['boundary', '11:00 boundary request'],
      ['after-shift', '17:30 after-shift request'],
    ]) {
      const booked = id === 'booked';
      await tx.workOrder.upsert({
        where: { id },
        update: {},
        create: {
          id,
          customerRef: id.toUpperCase(),
          summary,
          requiredSkills: { connect: { id: 'electrical' } },
          priority: 1,
          address: '10 Main Street',
          expectedMinutes: 60,
          status: booked ? 'ASSIGNED' : 'PLANNED',
          ...(booked && {
            assignments: {
              create: { technicianId: 'tech-1', plannedStart: time('10:00'), plannedEnd: time('11:00') },
            },
            events: {
              create: {
                action: 'ASSIGN',
                newValue: {
                  technicianId: 'tech-1',
                  plannedStart: time('10:00').toISOString(),
                  plannedEnd: time('11:00').toISOString(),
                },
              },
            },
          }),
        },
      });
    }
    return varied ? seedVariety(tx) : null;
  });
  if (dates) console.log(`Demo schedule dates (UTC): ${Object.values(dates).join(', ')}. SE-04 baseline: ${date}.`);
}

```

##### Run and clean up (lines 161-164)

Print errors and set a failing process exit code, then disconnect the database client.

```javascript
seed().catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
```

### Server startup and authentication code

#### Annotated: `src/main.ts`

##### Startup imports (lines 1–8)

Loads decorator metadata first, then imports the Nest module and factory, JWT module, Prisma client, and the local controllers and guard.

```typescript
import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { PrismaClient } from '@prisma/client';
import { AuthController, AuthGuard } from './auth';
import { ScheduleController } from './schedule';

```

##### Wire the server dependencies (lines 9–21)

The module registers JWT asynchronously so its factory can read process.env at startup. No secret means startup fails instead of signing with a fallback. The JWT lifetime is eight hours and verification accepts HS256. Nest injects the registered PrismaClient instance and JwtService into the controllers and guard.

```typescript
@Module({
  imports: [JwtModule.registerAsync({
    useFactory: () => {
      const secret = process.env.JWT_SECRET;
      if (!secret) throw new Error('Set JWT_SECRET in .env');
      return { secret, signOptions: { expiresIn: '8h' }, verifyOptions: { algorithms: ['HS256'] } };
    },
  })],
  controllers: [AuthController, ScheduleController],
  providers: [AuthGuard, { provide: PrismaClient, useFactory: () => new PrismaClient() }],
})
export class AppModule {}

```

##### Start the server only when executed directly (lines 22–27)

Nest creates the HTTP application and listens on loopback port 3001. require.main is true when npm start executes the compiled file, but false when a test imports AppModule to start its own instance.

```typescript
async function main() {
  const app = await NestFactory.create(AppModule);
  await app.listen(3001, '127.0.0.1');
}

if (require.main === module) void main();
```

#### Annotated: `src/auth.ts`

##### Auth types, role tagging and password hashing (lines 1–17)

The role decorator adds endpoint metadata. AuthUser describes the signed JWT claims. The shared password helper generates a random salt and stores salt and scrypt hash as hex so login can recompute the hash later.

```typescript
import {
  Body, CanActivate, Controller, ExecutionContext, ForbiddenException, HttpCode,
  Injectable, Post, SetMetadata, UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { PrismaClient, Role } from '@prisma/client';
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

export type AuthUser = { sub: string; role: Role; technicianId: string | null; sessionVersion?: number };
export const Roles = (...roles: Role[]) => SetMetadata('roles', roles);

export function hashPassword(password: string) {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${scryptSync(password, salt, 64).toString('hex')}`;
}

```

##### Check JWT, role and technician session (lines 18–51)

Verify the token and role, then check that the technician is active and their session version matches the token. Deactivation increments it so old sessions remain revoked after reactivation.

```typescript
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(private readonly jwt: JwtService, private readonly reflector: Reflector, private readonly db: PrismaClient) {}

  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<{
      headers: { authorization?: string };
      user?: AuthUser;
    }>();
    const token = /^Bearer (\S+)$/i.exec(request.headers.authorization ?? '')?.[1];
    if (!token) throw new UnauthorizedException();

    let user: AuthUser;
    try {
      user = await this.jwt.verifyAsync<AuthUser>(token);
    } catch {
      throw new UnauthorizedException();
    }

    const roles = this.reflector.get<Role[]>('roles', context.getHandler());
    if (!roles?.includes(user.role)) throw new ForbiddenException();
    if (user.role === 'TECHNICIAN') {
      const technician = user.technicianId && await this.db.technician.findUnique({
        where: { id: user.technicianId }, select: { active: true, sessionVersion: true },
      });
      if (!technician || !technician.active || technician.sessionVersion !== user.sessionVersion) {
        throw new UnauthorizedException();
      }
    }
    request.user = user;
    return true;
  }
}

```

##### Login (lines 52–80)

Accept existing usernames and internal IDs as well as the public technician ID. Inactive technicians cannot sign in.

```typescript
@Controller('auth')
export class AuthController {
  constructor(private readonly db: PrismaClient, private readonly jwt: JwtService) {}

  @Post('login')
  @HttpCode(200)
  async login(@Body() body: { username?: unknown; password?: unknown } | undefined) {
    const { username, password } = body ?? {};
    if (typeof username !== 'string' || typeof password !== 'string') {
      throw new UnauthorizedException('Invalid credentials');
    }

    const login = username.trim();
    const user = await this.db.user.findUnique({ where: { username: login }, include: { technician: true } }) ??
      await this.db.user.findUnique({ where: { technicianId: login }, include: { technician: true } }) ??
      await this.db.user.findFirst({ where: { technician: { publicId: login.toUpperCase() } }, include: { technician: true } });
    if (!user || (user.role === 'TECHNICIAN' && !user.technician?.active)) throw new UnauthorizedException('Invalid credentials');

    const [salt, hash] = user.passwordHash.split(':');
    const expected = Buffer.from(hash, 'hex');
    if (!timingSafeEqual(scryptSync(password, salt, expected.length), expected)) {
      throw new UnauthorizedException('Invalid credentials');
    }

    const payload: AuthUser = { sub: user.username, role: user.role, technicianId: user.technicianId,
      ...(user.role === 'TECHNICIAN' && { sessionVersion: user.technician?.sessionVersion }) };
    return { accessToken: await this.jwt.signAsync(payload), role: user.role };
  }
}
```

### Scheduling API

#### Annotated: `src/schedule.ts`

##### Imports (lines 1–8)

Nest supplies routes and HTTP errors. Prisma supplies models and transactional access. Auth supplies role metadata, identity, and password hashing.

```typescript
import {
  BadRequestException, Body, ConflictException, Controller, ForbiddenException,
  Delete, Get, Header, NotFoundException, Param, Patch, Post, Query, Req, UseGuards,
} from '@nestjs/common';
import { Prisma, PrismaClient, ScheduleAssignment, Status } from '@prisma/client';
import { AuthGuard, AuthUser, hashPassword, Roles } from './auth';
import { randomBytes } from 'node:crypto';

```

##### Input helpers (lines 9–36)

Trim required text, check integer values, normalize a nonempty ID list, and reject impossible or malformed calendar dates. Deduplicating IDs prevents duplicate memberships and required skills.

```typescript
function text(value: unknown, field: string) {
  if (typeof value !== 'string' || !value.trim()) throw new BadRequestException(`${field} is required`);
  return value.trim();
}

function integer(value: unknown, field: string, min = -2147483648) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > 2147483647) {
    throw new BadRequestException(`${field} must be ${min === 1 ? 'a positive' : 'an'} integer`);
  }
  return value;
}

function ids(value: unknown, field: string) {
  if (!Array.isArray(value) || !value.length) throw new BadRequestException(`Select at least one ${field}`);
  return [...new Set(value.map((id) => text(id, field)))];
}

function day(value: unknown) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new BadRequestException('Use a date in YYYY-MM-DD format');
  }
  const date = new Date(`${value}T00:00:00Z`);
  if (!Number.isFinite(+date) || date.toISOString().slice(0, 10) !== value) {
    throw new BadRequestException('Invalid date');
  }
  return date;
}

```

##### Parse and compare slots (lines 37–56)

Require timezone-qualified timestamps and a strictly positive range. The overlap query uses strict comparisons so back-to-back slots are valid.

```typescript
function slot(start: unknown, end: unknown) {
  function parse(value: unknown) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
      throw new BadRequestException('Use ISO timestamps with a time zone for start and end');
    }
    day(value.slice(0, 10));
    const parsed = new Date(value);
    if (!Number.isFinite(+parsed)) throw new BadRequestException('Invalid timestamp');
    return parsed;
  }
  const plannedStart = parse(start);
  const plannedEnd = parse(end);
  if (plannedStart >= plannedEnd) throw new BadRequestException('Start must be before end');
  return { plannedStart, plannedEnd };
}

function overlap(start: Date, end: Date) {
  return { plannedStart: { lt: end }, plannedEnd: { gt: start } };
}

```

##### Effective daily shifts (lines 57–84)

Use a saved shift or day off first. Without an override, fall back to 09:00–17:00 UTC Monday–Saturday. Validate overrides as same-day UTC times.

```typescript
const hourMs = 3_600_000;
const dayMs = 24 * hourMs;
const minuteMs = 60_000;

function midnightUtc(date: Date) {
  return new Date(new Date(date).setUTCHours(0, 0, 0, 0));
}

type ShiftWindow = { start: Date; end: Date };

function workingShift(date: Date, override?: ShiftWindow & { dayOff: boolean }) {
  if (override) return override.dayOff ? null : { start: override.start, end: override.end };
  if (date.getUTCDay() === 0) return null;
  const midnight = +midnightUtc(date);
  return { start: new Date(midnight + 9 * hourMs), end: new Date(midnight + 17 * hourMs) };
}

function containsSlot(shift: ShiftWindow | null, start: Date, end: Date) {
  return shift !== null && shift.start <= start && end <= shift.end;
}

function shiftTime(date: Date, value: unknown) {
  if (typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) {
    throw new BadRequestException('Use HH:MM UTC for shift times');
  }
  return new Date(`${date.toISOString().slice(0, 10)}T${value}:00Z`);
}

```

##### Audit serialization, skills and locking (lines 85–162)

Serialize booking history and apply skill and staffing rules. Lock the order before rereading it. Acquire shared technician locks in internal ID order so booking, roster and assigned-order edits cannot validate against stale qualifications.

```typescript
function assignmentValue(assignment: Pick<ScheduleAssignment, 'technicianId' | 'plannedStart' | 'plannedEnd'>) {
  const { technicianId, plannedStart, plannedEnd } = assignment;
  return { technicianId, plannedStart: plannedStart.toISOString(), plannedEnd: plannedEnd.toISOString() };
}

type TeamMember = { skills: { id: string }[] };
type Requirements = { requiredSkills: { id: string }[]; skillCounts: Prisma.JsonValue };

function requirements(order: Requirements) {
  const counts = order.skillCounts as Record<string, number>;
  return order.requiredSkills.map(({ id }) => ({ id, count: Object.hasOwn(counts, id) ? counts[id] : 1 }));
}

function coversSkills(order: Requirements, team: TeamMember[]) {
  return requirements(order).every(({ id, count }) =>
    team.filter((tech) => tech.skills.some((skill) => skill.id === id)).length >= count);
}

function contributes(order: Requirements, tech: TeamMember) {
  return tech.skills.some(({ id }) => order.requiredSkills.some((skill) => skill.id === id));
}

function skillCounts(value: unknown, ids: string[]) {
  if (value === undefined) return Object.fromEntries(ids.map((id) => [id, 1]));
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new BadRequestException('skillCounts must map each required skill to its technician count');
  }
  const counts = value as Record<string, unknown>;
  if (Object.keys(counts).length !== ids.length || ids.some((id) => !Object.hasOwn(counts, id))) {
    throw new BadRequestException('Enter a technician count for each required skill');
  }
  return Object.fromEntries(ids.map((id) => [id, integer(counts[id], `Technicians needed for ${id}`, 1)]));
}

const searchDays = 30;

function freeTime(date: Date, shift: ShiftWindow | null, jobs: { plannedStart: Date; plannedEnd: Date }[]) {
  const freeSlots: ShiftWindow[] = [];
  if (!shift) return freeSlots;
  const end = Math.min(+date + dayMs, +shift.end);
  let cursor = Math.max(+date, +shift.start);
  for (const job of jobs) {
    if (+job.plannedEnd <= cursor) continue;
    if (+job.plannedStart >= end) break;
    if (+job.plannedStart > cursor) freeSlots.push({ start: new Date(cursor), end: job.plannedStart });
    cursor = Math.min(end, +job.plannedEnd);
  }
  if (cursor < end) freeSlots.push({ start: new Date(cursor), end: new Date(end) });
  return freeSlots;
}

function dailyAvailability(order: Requirements & { expectedMinutes: number }, roster: (TeamMember & { freeSlots: ShiftWindow[] })[]) {
  const duration = order.expectedMinutes * minuteMs;
  const candidates = roster.filter((tech) => contributes(order, tech)).map((tech) => ({
    ...tech, freeSlots: tech.freeSlots.filter(({ start, end }) => +end - +start >= duration),
  })).filter((tech) => tech.freeSlots.length > 0);
  if (!candidates.length) return 'none';
  // If a whole team fits, its first possible start is a free-interval start for one member.
  for (const tech of candidates) for (const { start } of tech.freeSlots) {
    const available = candidates.filter((member) => member.freeSlots.some((slot) => slot.start <= start && +slot.end >= +start + duration));
    if (coversSkills(order, available)) return 'full';
  }
  return 'partial';
}

async function lockedOrder(tx: Prisma.TransactionClient, id: string) {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "WorkOrder" WHERE "id" = ${id} FOR UPDATE`;
  if (!rows.length) throw new NotFoundException('Work order not found');
  return tx.workOrder.findUniqueOrThrow({ where: { id }, include: { assignments: true, requiredSkills: true } });
}

async function lockTechnicians(tx: Prisma.TransactionClient, ids: string[]) {
  if (!ids.length) return;
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Technician"
    WHERE "id" IN (${Prisma.join(ids)}) ORDER BY "id" FOR UPDATE`;
  if (rows.length !== ids.length) throw new NotFoundException('Technician not found');
}

```

##### Skill catalog and ID validation (lines 163–180)

Expose selectable skills to dispatchers and managers. Verify all supplied IDs exist before connecting them to a technician or order.

```typescript
@Controller()
@UseGuards(AuthGuard)
export class ScheduleController {
  constructor(private readonly db: PrismaClient) {}

  @Get('skills')
  @Roles('DISPATCHER', 'MANAGER')
  skills() {
    return this.db.skill.findMany({ orderBy: { name: 'asc' } });
  }

  private async requiredSkills(db: Prisma.TransactionClient, value: unknown) {
    const skillIds = ids(value, 'skill');
    const skills = await db.skill.findMany({ where: { id: { in: skillIds } } });
    if (skills.length !== skillIds.length) throw new BadRequestException('Unknown skill');
    return skills;
  }

```

##### Find matching and available technicians (lines 181–212)

Filter active technicians by skill, expected duration, overlaps, and each person’s effective shift. Exclude the current order for rescheduling. This preview does not reserve time.

```typescript
  @Get('technicians')
  @Roles('DISPATCHER', 'MANAGER')
  async technicians(@Query('skill') skill?: string, @Query('start') start?: string, @Query('end') end?: string,
    @Query('workOrderId') workOrderId?: string) {
    if (skill !== undefined && typeof skill !== 'string') throw new BadRequestException('Use a single skill');
    if (workOrderId !== undefined && typeof workOrderId !== 'string') throw new BadRequestException('Use a single work order');
    const window = start !== undefined || end !== undefined ? slot(start, end) : undefined;
    const order = workOrderId ? await this.db.workOrder.findUnique({ where: { id: workOrderId }, include: { requiredSkills: true } }) : null;
    if (workOrderId && !order) throw new NotFoundException('Work order not found');
    if (window && order && +window.plannedEnd - +window.plannedStart < order.expectedMinutes * minuteMs) return [];
    const date = window ? midnightUtc(window.plannedStart) : undefined;
    const candidates = await this.db.technician.findMany({
      where: {
        active: true,
        AND: [
          ...(skill ? [{ skills: { some: { OR: [{ id: skill }, { name: { equals: skill, mode: 'insensitive' as const } }] } } }] : []),
          ...(order ? [{ skills: { some: { id: { in: order.requiredSkills.map(({ id }) => id) } } } }] : []),
        ],
        ...(window && {
          assignments: { none: {
            ...overlap(window.plannedStart, window.plannedEnd), workOrder: { status: { not: 'CANCELLED' } },
            ...(workOrderId && { workOrderId: { not: workOrderId } }),
          } },
        }),
      },
      include: { skills: true, user: { select: { username: true } }, shifts: date ? { where: { date } } : false },
      orderBy: { name: 'asc' },
    });
    return candidates.filter(({ shifts }) => !window || containsSlot(workingShift(date!, shifts[0]), window.plannedStart, window.plannedEnd))
      .map(({ shifts, ...tech }) => tech);
  }

```

##### List the roster and add a technician account (lines 213–235)

The manager-only roster includes inactive technicians; the scheduling endpoint still returns only active candidates. Create the technician and credential record atomically and return the generated password only on creation.

```typescript
  @Get('technicians/roster')
  @Roles('MANAGER')
  roster() {
    return this.db.technician.findMany({ include: { skills: true }, orderBy: [{ name: 'asc' }, { id: 'asc' }] });
  }

  @Post('technicians')
  @Roles('MANAGER')
  @Header('Cache-Control', 'no-store')
  async addTechnician(@Body() body: Record<string, unknown> = {}) {
    const name = text(body.name, 'name');
    const skills = await this.requiredSkills(this.db, body.skillIds);
    const password = randomBytes(18).toString('base64url');
    const passwordHash = hashPassword(password);
    return this.db.$transaction(async (tx) => {
      const technician = await tx.technician.create({ data: { name, skills: { connect: skills.map(({ id }) => ({ id })) } },
        include: { skills: true } });
      const user = await tx.user.create({ data: { username: technician.publicId, technicianId: technician.id, role: 'TECHNICIAN', passwordHash },
        select: { username: true } });
      return { ...technician, user, initialPassword: password };
    });
  }

```

##### Edit technician details and active status (lines 236–275)

Lock the technician, validate the replacement skill list, and check open bookings before removing any required skill or deactivating the account. Preserve the ID, credentials and work history. Increment the session version when deactivating.

```typescript
  @Delete('technicians/:id')
  @Roles('MANAGER')
  deactivateTechnician(@Param('id') id: string) {
    return this.changeTechnician(id, { active: false });
  }

  @Patch('technicians/:id')
  @Roles('MANAGER')
  editTechnician(@Param('id') id: string, @Body() body: Record<string, unknown> = {}) {
    const { name, active, skillIds } = body;
    if (active !== undefined && typeof active !== 'boolean') throw new BadRequestException('active must be a boolean');
    if (name === undefined && active === undefined && skillIds === undefined) {
      throw new BadRequestException('Provide a name, skill list or active status');
    }
    return this.changeTechnician(id, { name: name === undefined ? undefined : text(name, 'name'), active, skillIds });
  }

  private changeTechnician(id: string, { name, active, skillIds }: { name?: string; active?: boolean; skillIds?: unknown }) {
    return this.db.$transaction(async (tx) => {
      await lockTechnicians(tx, [id]);
      const technician = await tx.technician.findUniqueOrThrow({ where: { id }, include: { skills: true } });
      const skills = skillIds === undefined ? undefined : await this.requiredSkills(tx, skillIds);
      const lostSkills = skills ? technician.skills.filter(({ id }) => !skills.some((skill) => skill.id === id)).map(({ id }) => id) : [];
      const deactivating = active === false && technician.active;
      if (deactivating || lostSkills.length) {
        const open = await tx.scheduleAssignment.findFirst({ where: { technicianId: id, workOrder: {
          status: { in: ['ASSIGNED', 'IN_PROGRESS'] },
          ...(!deactivating && { requiredSkills: { some: { id: { in: lostSkills } } } }),
        } } });
        if (open) throw new ConflictException(deactivating
          ? 'Reassign, cancel, or finish this technician’s open work before deactivating them'
          : 'Cannot remove a skill required by this technician’s open work. Reassign, cancel, or finish it first.');
      }
      return tx.technician.update({ where: { id }, data: { name, active,
        ...(skills && { skills: { set: skills.map(({ id }) => ({ id })) } }),
        ...(deactivating && { sessionVersion: { increment: 1 } }),
      }, include: { skills: true } });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  }

```

##### Read the technician work history (lines 276–304)

Find current assignments and earlier bookings retained in schedule events, then return the most recent booking per order without requiring the technician to be active.

```typescript
  @Get('technicians/:id/work-history')
  @Roles('MANAGER')
  async technicianWorkHistory(@Param('id') id: string) {
    const tech = await this.db.technician.findUnique({ where: { id }, select: { id: true } });
    if (!tech) throw new NotFoundException('Technician not found');
    const previousTeam: Prisma.ScheduleEventWhereInput = { OR: [
      { action: 'RESCHEDULE', oldValue: { array_contains: [{ technicianId: id }] } },
      { action: { in: ['EDIT', 'REMOVE'] }, oldValue: { path: ['team'], array_contains: [{ technicianId: id }] } },
    ] };
    const orders = await this.db.workOrder.findMany({
      where: { OR: [{ assignments: { some: { technicianId: id } } }, { events: { some: previousTeam } }] },
      select: { id: true, summary: true, customerRef: true, status: true,
        assignments: { where: { technicianId: id }, select: { plannedStart: true, plannedEnd: true, actualStart: true,
          actualEnd: true, actualMinutes: true, incompleteReason: true } },
        events: { where: previousTeam, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 1, select: { oldValue: true } },
      },
    });
    return orders.flatMap(({ assignments, events, ...workOrder }) => {
      if (assignments[0]) return [{ ...assignments[0], workOrder, former: false }];
      const prior = events[0]?.oldValue;
      const team = Array.isArray(prior) ? prior : prior && typeof prior === 'object' ? prior.team : null;
      const booking = Array.isArray(team) ? team.find((member): member is { technicianId: string; plannedStart: string; plannedEnd: string } =>
        member !== null && typeof member === 'object' && !Array.isArray(member) && member.technicianId === id &&
        typeof member.plannedStart === 'string' && typeof member.plannedEnd === 'string') : undefined;
      return booking ? [{ workOrder, former: true, plannedStart: new Date(booking.plannedStart), plannedEnd: new Date(booking.plannedEnd),
        actualStart: null, actualEnd: null, actualMinutes: null, incompleteReason: null }] : [];
    }).sort((a, b) => +b.plannedStart - +a.plannedStart || a.workOrder.id.localeCompare(b.workOrder.id));
  }

```

##### Read and manage date-specific shifts (lines 305–352)

Managers can read, set or restore the effective shift for an active technician and date. Shift changes take the technician lock and reject hours that would strand open bookings.

```typescript
  @Get('technicians/:id/shifts/:date')
  @Roles('MANAGER')
  async dailyShift(@Param('id') id: string, @Param('date') value: string) {
    const date = day(value);
    const tech = await this.db.technician.findFirst({ where: { id, active: true }, include: { shifts: { where: { date } } } });
    if (!tech) throw new NotFoundException('Active technician not found');
    const override = tech.shifts[0];
    return { shift: workingShift(date, override), overridden: !!override };
  }

  @Patch('technicians/:id/shifts/:date')
  @Roles('MANAGER')
  setDailyShift(@Param('id') id: string, @Param('date') value: string, @Body() body: Record<string, unknown> = {}) {
    const date = day(value);
    const dayOff = body.dayOff === true;
    const start = dayOff ? date : shiftTime(date, body.start);
    const end = dayOff ? date : shiftTime(date, body.end);
    if (!dayOff && start >= end) throw new BadRequestException('Shift start must be before end');
    return this.changeDailyShift(id, date, { dayOff, start, end });
  }

  @Delete('technicians/:id/shifts/:date')
  @Roles('MANAGER')
  resetDailyShift(@Param('id') id: string, @Param('date') value: string) {
    return this.changeDailyShift(id, day(value));
  }

  private changeDailyShift(technicianId: string, date: Date, override?: ShiftWindow & { dayOff: boolean }) {
    return this.db.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<{ active: boolean }[]>`SELECT "active" FROM "Technician" WHERE "id" = ${technicianId} FOR UPDATE`;
      if (!rows[0]?.active) throw new NotFoundException('Active technician not found');
      const shift = workingShift(date, override);
      const open = await tx.scheduleAssignment.findMany({ where: {
        technicianId, ...overlap(date, new Date(+date + dayMs)), workOrder: { status: { in: ['ASSIGNED', 'IN_PROGRESS'] } },
      } });
      if (open.some(({ plannedStart, plannedEnd }) => !containsSlot(shift, plannedStart, plannedEnd))) {
        throw new ConflictException('Change would leave an open booking outside the shift');
      }
      if (override) {
        await tx.shift.upsert({ where: { technicianId_date: { technicianId, date } },
          create: { technicianId, date, ...override }, update: override });
      } else {
        await tx.shift.deleteMany({ where: { technicianId, date } });
      }
      return { shift, overridden: !!override };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  }

```

##### List orders and validate new orders (lines 353–381)

Return every order to dispatchers in creation order, including completed and removed work. Validate and save new work orders and their required skills.

```typescript
  private orderFields(body: Record<string, unknown>) {
    return {
      customerRef: text(body.customerRef, 'customerRef'), summary: text(body.summary, 'summary'),
      priority: integer(body.priority, 'priority'), address: text(body.address, 'address'),
      expectedMinutes: integer(body.expectedMinutes, 'expectedMinutes', 1),
    };
  }

  @Get('work-orders')
  @Roles('DISPATCHER')
  orders() {
    return this.db.workOrder.findMany({
      orderBy: [{ createdAt: { sort: 'asc', nulls: 'first' } }, { id: 'asc' }],
      include: { requiredSkills: true, assignments: { orderBy: { technicianId: 'asc' },
        include: { technician: { select: { name: true, publicId: true } } } } },
    });
  }

  @Post('work-orders')
  @Roles('DISPATCHER')
  async create(@Body() body: Record<string, unknown> = {}) {
    const data = this.orderFields(body);
    const skills = await this.requiredSkills(this.db, body.requiredSkillIds ?? [body.requiredSkillId]);
    return this.db.workOrder.create({
      data: { ...data, skillCounts: skillCounts(body.skillCounts, skills.map(({ id }) => id)),
        requiredSkills: { connect: skills.map(({ id }) => ({ id })) } }, include: { requiredSkills: true },
    });
  }

```

##### Edit details or release a team (lines 382–421)

Lock the order and, when keeping the team, lock the assigned technicians before validating skills and staffing. Preserve audit history if releasing the team, and reject duration increases that no longer fit the slot.

```typescript
  @Patch('work-orders/:id')
  @Roles('DISPATCHER')
  update(@Param('id') id: string, @Body() body: Record<string, unknown> = {}) {
    const data = this.orderFields(body);
    return this.db.$transaction(async (tx) => {
      const order = await lockedOrder(tx, id);
      if (order.status !== 'PLANNED' && order.status !== 'ASSIGNED') {
        throw new ConflictException('Only planned or assigned orders can be edited');
      }
      const skills = await this.requiredSkills(tx, body.requiredSkillIds);
      const requiredSkillIds = skills.map(({ id }) => id);
      const counts = body.skillCounts === undefined
        ? Object.fromEntries(requiredSkillIds.map((id) => [id, requirements(order).find((skill) => skill.id === id)?.count ?? 1]))
        : skillCounts(body.skillCounts, requiredSkillIds);
      const required = { requiredSkills: skills, skillCounts: counts };
      const releaseTeam = order.status === 'ASSIGNED' && body.releaseTeam === true;
      if (releaseTeam) {
        await tx.scheduleAssignment.deleteMany({ where: { workOrderId: id } });
      } else if (order.status === 'ASSIGNED') {
        const teamIds = order.assignments.map(({ technicianId }) => technicianId);
        await lockTechnicians(tx, teamIds);
        const team = await tx.technician.findMany({ where: { id: { in: teamIds } }, include: { skills: true } });
        if (!coversSkills(required, team) || !team.every((tech) => contributes(required, tech))) {
          throw new ConflictException('The current team does not match these skills or staffing counts. Release the team when saving to book a new one.');
        }
        if (order.assignments.some(({ plannedStart, plannedEnd }) => +plannedEnd - +plannedStart < data.expectedMinutes * minuteMs)) {
          throw new ConflictException('The existing slot is too short. Reschedule or release the team before increasing the duration.');
        }
      }
      const oldFields = this.orderFields(order);
      return tx.workOrder.update({ where: { id }, data: {
        ...data, skillCounts: counts, requiredSkills: { set: skills.map(({ id }) => ({ id })) }, version: { increment: 1 },
        ...(releaseTeam && { status: 'PLANNED' }),
        events: { create: { action: 'EDIT', oldValue: { ...oldFields, skillCounts: order.skillCounts as Prisma.InputJsonValue, requiredSkillIds: order.requiredSkills.map(({ id }) => id),
          ...(releaseTeam && { status: order.status, team: order.assignments.map(assignmentValue) }) },
          newValue: { ...data, requiredSkillIds, skillCounts: counts, ...(releaseTeam && { status: 'PLANNED', team: [] }) } } },
      }, include: { requiredSkills: true } });
    });
  }

```

##### Assign and reschedule entry points (lines 422–445)

Parse the team and UTC window. Lock the order and enforce the required status and minimum booking duration before checking technicians.

```typescript
  @Post('work-orders/:id/assign')
  @Roles('DISPATCHER')
  assign(@Param('id') id: string, @Body() body: Record<string, unknown> = {}) {
    return this.schedule(id, body, 'ASSIGN');
  }

  @Post('work-orders/:id/reschedule')
  @Roles('DISPATCHER')
  reschedule(@Param('id') id: string, @Body() body: Record<string, unknown> = {}) {
    return this.schedule(id, body, 'RESCHEDULE');
  }

  private schedule(id: string, body: Record<string, unknown>, action: 'ASSIGN' | 'RESCHEDULE') {
    const selections = ids(body.technicianIds ?? [body.technicianId], 'technician');
    const { plannedStart, plannedEnd } = slot(body.plannedStart, body.plannedEnd);
    return this.db.$transaction(async (tx) => {
      const order = await lockedOrder(tx, id);
      if (order.status !== (action === 'ASSIGN' ? 'PLANNED' : 'ASSIGNED')) {
        throw new ConflictException(action === 'ASSIGN' ? 'Job must be planned' : 'Only assigned jobs can be rescheduled');
      }
      if (+plannedEnd - +plannedStart < order.expectedMinutes * minuteMs) {
        throw new BadRequestException(`Planned slot must be at least ${order.expectedMinutes} minutes`);
      }

```

##### Lock and validate the whole team (lines 446–471)

Lock members in ID order, then check active status, collective skill coverage, every member’s effective shift and overlaps. Any conflict blocks the entire booking.

```typescript
      const identities = await tx.technician.findMany({ where: { OR: [{ id: { in: selections } },
        { publicId: { in: selections.map((value) => value.toUpperCase()) } }] }, select: { id: true, publicId: true } });
      if (selections.some((value) => !identities.some((tech) => value === tech.id || value.toUpperCase() === tech.publicId))) {
        throw new NotFoundException('Technician not found');
      }
      const technicianIds = identities.map(({ id }) => id);
      await lockTechnicians(tx, technicianIds);
      const date = midnightUtc(plannedStart);
      const team = await tx.technician.findMany({
        where: { id: { in: technicianIds } },
        include: { skills: true, shifts: { where: { date } } },
      });
      if (team.some((tech) => !tech.active)) throw new BadRequestException('A technician is inactive');
      if (!coversSkills(order, team) || !team.every((tech) => contributes(order, tech))) {
        throw new BadRequestException('The team must meet every required skill and staffing count; each technician must contribute a required skill');
      }
      if (team.some(({ shifts }) => !containsSlot(workingShift(date, shifts[0]), plannedStart, plannedEnd))) {
        throw new BadRequestException('Slot is outside the shift for one or more technicians');
      }
      if (await tx.scheduleAssignment.findFirst({ where: {
        technicianId: { in: technicianIds }, workOrderId: { not: id }, ...overlap(plannedStart, plannedEnd),
        workOrder: { status: { not: 'CANCELLED' } },
      } })) {
        throw new ConflictException('Slot overlaps an existing job');
      }

```

##### Save the team and event atomically (lines 472–488)

Replace the old planned rows only during rescheduling. Insert the new rows and update order status and audit within the same transaction. With READ COMMITTED, another booking that waited on a lock sees the committed rows before it checks overlaps.

```typescript
      const assignments = technicianIds.map((technicianId) => ({ workOrderId: id, technicianId, plannedStart, plannedEnd }));
      if (action === 'RESCHEDULE') await tx.scheduleAssignment.deleteMany({ where: { workOrderId: id } });
      await tx.scheduleAssignment.createMany({ data: assignments });
      return tx.workOrder.update({
        where: { id },
        data: {
          status: 'ASSIGNED', version: { increment: 1 },
          events: { create: {
            action, oldValue: order.assignments.length ? order.assignments.map(assignmentValue) : undefined,
            newValue: assignments.map(assignmentValue),
          } },
        },
        include: { assignments: true },
      });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  }

```

##### Cancel before work begins (lines 489–507)

Only Planned or Assigned work may be cancelled. Keep assignment rows for history and remove cancelled time from availability and utilisation.

```typescript
  @Post('work-orders/:id/cancel')
  @Roles('DISPATCHER')
  cancel(@Param('id') id: string) {
    return this.db.$transaction(async (tx) => {
      const order = await lockedOrder(tx, id);
      if (order.status !== 'PLANNED' && order.status !== 'ASSIGNED') {
        throw new ConflictException('Only planned or assigned jobs can be cancelled');
      }
      // Keep the planned slot for display, but cancelled jobs never block it.
      return tx.workOrder.update({
        where: { id },
        data: {
          status: 'CANCELLED', version: { increment: 1 },
          events: { create: { action: 'CANCEL', oldValue: { status: order.status }, newValue: { status: 'CANCELLED' } } },
        },
      });
    });
  }

```

##### Remove unstarted orders and release bookings (lines 508–526)

Lock the order, release all of its assignments, and mark it Removed in the same transaction. Preserve the former team and slot in the audit.

```typescript
  @Delete('work-orders/:id')
  @Roles('DISPATCHER')
  removeOrder(@Param('id') id: string) {
    return this.db.$transaction(async (tx) => {
      const order = await lockedOrder(tx, id);
      if (order.status !== 'PLANNED' && order.status !== 'ASSIGNED') {
        throw new ConflictException('Only planned or assigned jobs can be removed');
      }
      if (order.assignments.length) await tx.scheduleAssignment.deleteMany({ where: { workOrderId: id } });
      return tx.workOrder.update({
        where: { id },
        data: { status: 'REMOVED', version: { increment: 1 }, events: { create: {
          action: 'REMOVE', oldValue: { status: order.status, team: order.assignments.map(assignmentValue) },
          newValue: { status: 'REMOVED', team: [] },
        } } },
      });
    });
  }

```

##### Technician endpoints (lines 527–544)

Start or retry assigned work. Completing requires nonblank notes and a positive whole number of minutes; marking incomplete requires a reason.

```typescript
  @Post('work-orders/:id/start')
  @Roles('TECHNICIAN')
  start(@Param('id') id: string, @Req() request: { user: AuthUser }) {
    return this.progress(id, request.user, 'START');
  }

  @Post('work-orders/:id/complete')
  @Roles('TECHNICIAN')
  complete(@Param('id') id: string, @Req() request: { user: AuthUser }, @Body() body: Record<string, unknown> = {}) {
    return this.progress(id, request.user, 'COMPLETE', text(body.notes, 'notes'), integer(body.actualMinutes, 'actualMinutes', 1));
  }

  @Post('work-orders/:id/incomplete')
  @Roles('TECHNICIAN')
  incomplete(@Param('id') id: string, @Req() request: { user: AuthUser }, @Body() body: Record<string, unknown> = {}) {
    return this.progress(id, request.user, 'INCOMPLETE', text(body.reason, 'reason'));
  }

```

##### Record member progress (lines 545–583)

Lock the order and verify assignment ownership and status. Record technician-reported minutes at completion and calculate elapsed time for an incomplete attempt. Keep retry history in the audit.

```typescript
  private progress(id: string, user: AuthUser, action: 'START' | 'COMPLETE' | 'INCOMPLETE', detail?: string, completionMinutes?: number) {
    return this.db.$transaction(async (tx) => {
      const order = await lockedOrder(tx, id);
      const member = order.assignments.find((assignment) => assignment.technicianId === user.technicianId);
      if (!member) throw new ForbiddenException();
      const canStart = member.actualStart === null || member.incompleteReason !== null;
      const running = member.actualStart !== null && member.actualEnd === null;
      if ((order.status !== 'ASSIGNED' && order.status !== 'IN_PROGRESS') || (action === 'START' ? !canStart : !running)) {
        throw new ConflictException('Invalid job status for this action');
      }
      const now = new Date();
      const actual = action === 'START'
        ? { actualStart: now, actualEnd: null, incompleteReason: null }
        : {
            actualEnd: now,
            actualMinutes: integer((member.actualMinutes ?? 0) + (completionMinutes ?? Math.max(1, Math.ceil((+now - +member.actualStart!) / minuteMs))), 'total actualMinutes', 1),
            ...(action === 'COMPLETE' ? { notes: detail } : { incompleteReason: detail }),
          };
      const assignment = await tx.scheduleAssignment.update({
        where: { workOrderId_technicianId: { workOrderId: id, technicianId: member.technicianId } }, data: actual,
      });
      const completed = action === 'COMPLETE' && order.assignments.every((other) =>
        other.technicianId === member.technicianId || (other.actualEnd !== null && other.incompleteReason === null));
      const status: Status = completed ? 'COMPLETED' : 'IN_PROGRESS';
      const workOrder = await tx.workOrder.update({
        where: { id },
        data: {
          status, version: { increment: 1 },
          events: { create: { action, oldValue: { status: order.status },
             newValue: { status, technicianId: member.technicianId, at: now.toISOString(),
                ...(action !== 'START' && { actualStart: member.actualStart!.toISOString(), actualMinutes: assignment.actualMinutes }),
                ...(action === 'COMPLETE' && { completionMinutes }),
               ...(action === 'INCOMPLETE' && { reason: assignment.incompleteReason }) } } },
        },
      });
      return { ...assignment, workOrder };
    });
  }

```

##### Query workload by UTC date (lines 584–612)

A technician sees only their own rows. Dispatchers and managers see active technicians plus historical bookings for inactive members on the selected day. Sort intersecting jobs by start and retrieve the planned queue for non-technicians.

```typescript
  @Get('workload')
  @Roles('DISPATCHER', 'TECHNICIAN', 'MANAGER')
  async workload(@Query('date') date: string, @Req() request: { user: AuthUser }) {
    const start = day(date);
    const end = new Date(+start + dayMs);
    const own = request.user.role === 'TECHNICIAN';
    const horizon = own ? end : new Date(+end + searchDays * dayMs);
    if (own && !request.user.technicianId) throw new ForbiddenException();
    const [technicians, unassigned] = await Promise.all([
      this.db.technician.findMany({
        where: own ? { id: request.user.technicianId!, active: true } : {
          OR: [{ active: true }, { assignments: { some: overlap(start, end) } }],
        },
        orderBy: { name: 'asc' },
        include: {
          skills: true,
          shifts: { where: { date: { gte: start, lt: horizon } } },
          assignments: {
            where: overlap(start, horizon), orderBy: { plannedStart: 'asc' },
            include: { workOrder: { include: { requiredSkills: true } } },
          },
        },
      }),
      own ? [] : this.db.workOrder.findMany({
        where: { status: 'PLANNED', assignments: { none: {} } },
        orderBy: [{ createdAt: { sort: 'asc', nulls: 'first' } }, { id: 'asc' }], include: { requiredSkills: true },
      }),
    ]);

```

##### Free-time calculation (lines 613–640)

Compute free intervals using effective shifts, subtracting noncancelled bookings; prepare cached daily capacity for the look-ahead.

```typescript
    const roster = technicians.map(({ shifts, assignments, ...tech }) => ({
      tech, shifts: new Map(shifts.map((shift) => [+shift.date, shift])), assignments,
      busy: assignments.filter(({ workOrder }) => workOrder.status !== 'CANCELLED'),
    }));
    const rowsAt = (date: Date) => roster.map(({ tech, shifts: overrides, busy, assignments }) => {
      const override = overrides.get(+date);
      const shift = tech.active ? workingShift(date, override) : null;
      const freeSlots = freeTime(date, shift, busy);
      return { tech, override, shift, freeSlots, assignments };
    });
    const today = rowsAt(start);
    const rows = today.map(({ tech, override, shift, freeSlots, assignments }) => {
      const shifts = shift ? [{ ...shift, date: start, technicianId: tech.id, id: override?.id ?? `${tech.id}:${date}` }] : [];
      const shiftMs = shift ? +shift.end - +shift.start : 0;
      const freeMs = freeSlots.reduce((sum, free) => sum + (+free.end - +free.start), 0);
      return {
        ...tech, shifts, jobs: assignments.filter((job) => job.plannedEnd > start && job.plannedStart < end),
        freeSlots, shiftMinutes: shiftMs / minuteMs, freeMinutes: freeMs / minuteMs,
        utilisation: shiftMs ? Math.round(100 * (shiftMs - freeMs) / shiftMs) : 0,
      };
    });
    const capacity = (entries: typeof today) => entries.filter(({ tech }) => tech.active)
      .map(({ tech, freeSlots }) => ({ skills: tech.skills, freeSlots }));
    const calendar = unassigned.length ? Array.from({ length: searchDays + 1 }, (_, offset) => {
      const day = new Date(+start + offset * dayMs);
      return { date: day.toISOString().slice(0, 10), capacity: capacity(offset ? rowsAt(day) : today) };
    }) : [];

```

##### Find solo or shared availability (lines 641–653)

Return full, partial or no availability, a reason if not full, and the first date on which every count fits a shared slot.

```typescript
    return {
      date, technicians: rows,
      unassigned: unassigned.map((order) => {
        const availability = dailyAvailability(order, calendar[0].capacity);
        const nextAvailableDate = availability === 'full' ? date : calendar.slice(1)
          .find((entry) => dailyAvailability(order, entry.capacity) === 'full')?.date ?? null;
        const fullyStaffed = coversSkills(order, rows.filter(({ active }) => active));
        return { ...order, availability, nextAvailableDate, reason: availability === 'full' ? null : fullyStaffed ?
          'No qualified team has a long enough shared free slot' : 'Active technicians do not meet all skill and staffing requirements' };
      }),
    };
  }
}
```

### Next.js and the browser UI

#### Annotated: `web/package.json`

##### Frontend scripts and runtime libraries (lines 1–14)

The app uses Next.js plus React and React DOM. dev starts the development server, build creates the production output, and start serves that output. The address is restricted to 127.0.0.1.

```json
{
  "name": "work-schedule-web",
  "private": true,
  "scripts": {
    "dev": "next dev --hostname 127.0.0.1",
    "build": "next build",
    "start": "next start --hostname 127.0.0.1"
  },
  "dependencies": {
    "next": "16.5.3",
    "react": "19.3.1",
    "react-dom": "19.3.1"
  }
}
```

#### Annotated: `web/next.config.js`

##### Frontend build root and API forwarding (lines 1–6)

The local directory is the Turbopack root. The rewrite maps the browser’s /api prefix to the same path at NestJS without that prefix. This lets the browser stay on the same origin and still reach backend authentication and scheduling.

```javascript
module.exports = {
  turbopack: { root: __dirname },
  async rewrites() {
    return [{ source: '/api/:path*', destination: 'http://127.0.0.1:3001/:path*' }];
  },
};
```

#### Annotated: `web/api.js`

##### Shared display values (lines 1-8)

Define the demo date, status labels, UTC time formatter, and a helper to collect distinct skills.

```javascript
export const demoDate = '2026-01-15';
export const statuses = {
  PLANNED: 'Planned', ASSIGNED: 'Assigned', IN_PROGRESS: 'In progress',
  COMPLETED: 'Completed', CANCELLED: 'Cancelled', REMOVED: 'Removed',
};
export const time = (iso) => iso.slice(11, 16);
export const skillsOf = (rows) => [...new Map(rows.flatMap((row) => row.skills.map((skill) => [skill.id, skill]))).values()];

```

##### Role navigation and logout (lines 9-21)

The role helper sends unauthenticated or disallowed users to sign-in. Logout clears token and role before navigating. Server-side route checks remain authoritative.

```javascript
export function requireRole(router, ...roles) {
  const role = sessionStorage.getItem('role');
  if (sessionStorage.getItem('token') && roles.includes(role)) return role;
  void router.replace('/');
  return null;
}

export function logout() {
  sessionStorage.removeItem('token');
  sessionStorage.removeItem('role');
  window.location.replace('/');
}

```

##### Call the API (lines 22-36)

Use GET without a body and POST with one by default, or supply PATCH or DELETE. Add JSON and bearer headers as needed. Surface server errors; a protected 401 clears the browser session.

```javascript
export async function api(path, body, method = body === undefined ? 'GET' : 'POST') {
  const token = sessionStorage.getItem('token');
  const response = await fetch(`/api${path}`, {
    method,
    headers: {
      ...(body !== undefined && { 'Content-Type': 'application/json' }),
      ...(token && path !== '/auth/login' && { Authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify(body),
  });
  if (response.status === 401 && path !== '/auth/login') logout();
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.message || `API request failed (${response.status})`);
  return data;
}
```

#### Annotated: `web/pages/_app.js`

##### Render the shared header and current page (lines 1–12)

The Pages Router calls this wrapper for every page. It loads the stylesheet once, sets the browser title, displays the shared Work Schedule header, and renders the selected page component with its props.

```jsx
import Head from 'next/head';
import '../styles.css';

export default function App({ Component, pageProps }) {
  return <>
    <Head><title>Work Schedule</title></Head>
    <header className="site-header">
      <div className="shell">Work Schedule</div>
    </header>
    <Component {...pageProps} />
  </>;
}
```

#### Annotated: `web/pages/index.js`

##### Router and form state (lines 1-11)

The page uses Next’s router for redirects and two React state values to show an error or disable the submit button while the request is in flight.

```jsx
import { useRouter } from 'next/router';
import { useEffect, useState } from 'react';
import { api } from '../api';

export default function Login() {
  const router = useRouter();
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [ready, setReady] = useState(false);
  useEffect(() => { setReady(true); }, []);

```

##### Submit credentials and navigate after login (lines 12-28)

Stop the browser’s default submission. FormData reads the username and password by input name; the API helper sends them to the login endpoint. Save the returned token and role in sessionStorage and route technicians to My jobs, others to the board. catch renders the error and finally clears the pending state.

```jsx
  async function login(event) {
    event.preventDefault();
    setError('');
    setPending(true);
    try {
      const fields = new FormData(event.currentTarget);
      const { accessToken, role } = await api('/auth/login', Object.fromEntries(fields));
      sessionStorage.setItem('token', accessToken);
      sessionStorage.setItem('role', role);
      await router.push(role === 'TECHNICIAN' ? '/jobs' : role === 'DISPATCHER' ? '/assign' : '/board');
    } catch (error) {
      setError(error.message);
    } finally {
      setPending(false);
    }
  }

```

##### Render the login form and error state (lines 29-40)

Native required inputs handle basic form validation. Password type masks entry and autocomplete identifies the fields to password managers. role=alert exposes a server error to assistive technology, and the submit label indicates when sign-in is pending.

```jsx
  return <main className="shell login-page">
    <section className="panel login-panel" aria-labelledby="login-title">
      <h1 id="login-title">Sign in</h1>
      {error && <p className="message error" role="alert">{error}</p>}
      <form className="stack" method="post" onSubmit={login}>
        <label>Username or technician ID <input name="username" autoComplete="username" required /></label>
        <label>Password <input name="password" type="password" autoComplete="current-password" required /></label>
        <button disabled={!ready || pending}>{pending ? 'Signing in…' : 'Log in'}</button>
      </form>
    </section>
  </main>;
}
```

#### Annotated: `web/board-status.mjs`

##### Booking badges and expiry (lines 1-12)

Derive a display status for each booking without writing to the database. Preserve recorded outcomes; only an unclosed booking whose slot ended is expired.

```javascript
export const boardStatuses = {
  PLANNED: 'Not assigned', ASSIGNED: 'Pending start', IN_PROGRESS: 'In progress',
  INCOMPLETE: 'Incomplete', EXPIRED: 'Expired', COMPLETED: 'Completed', CANCELLED: 'Cancelled',
};

export function bookingStatus({ workOrder, incompleteReason, actualStart, actualEnd, plannedEnd }, now) {
  if (workOrder.status === 'CANCELLED') return 'CANCELLED';
  if (incompleteReason) return 'INCOMPLETE';
  if (actualEnd) return 'COMPLETED';
  if (now != null && Date.parse(plannedEnd) <= now) return 'EXPIRED';
  return actualStart ? 'IN_PROGRESS' : 'ASSIGNED';
}
```

#### Annotated: `web/components/ScheduleNav.js`

##### Share the top navigation (lines 1-11)

Use the same button styles, active-page state and selected UTC date across the manager tabs.

```javascript
import Link from 'next/link';
import { logout } from '../api';

export default function ScheduleNav({ page, date, role }) {
  return <nav className="actions schedule-nav" aria-label="Schedule navigation">
    {role === 'DISPATCHER' && <Link className="button" href={{ pathname: '/assign', query: { date } }} aria-current={page === 'orders' ? 'page' : undefined}>Work orders</Link>}
    {role && <Link className="button" href={{ pathname: '/board', query: { date } }} aria-current={page === 'board' ? 'page' : undefined}>Capacity board</Link>}
    {role === 'MANAGER' && <Link className="button" href={{ pathname: '/technicians', query: { date } }} aria-current={page === 'technicians' ? 'page' : undefined}>Manage technicians</Link>}
    <button type="button" onClick={logout}>Log out</button>
  </nav>;
}
```

#### Annotated: `web/pages/board.js`

##### Load and scope the board (lines 1-44)

Authorize the role, load workload for the selected UTC date, and repeat the load on Refresh. Periodically update the display clock and check it when the tab regains focus.

```jsx
import Link from 'next/link';
import { useRouter } from 'next/router';
import { useEffect, useState } from 'react';
import { api, demoDate, requireRole, skillsOf, time } from '../api';
import { boardStatuses, bookingStatus } from '../board-status.mjs';
import { availabilityLabels } from '../order-list.mjs';
import DatePicker from '../components/DatePicker';
import ScheduleNav from '../components/ScheduleNav';

const bookingStatuses = Object.entries(boardStatuses);

export default function Board() {
  const router = useRouter();
  const date = typeof router.query.date === 'string' ? router.query.date : demoDate;
  const [role, setRole] = useState(null);
  const [board, setBoard] = useState(null);
  const [skill, setSkill] = useState('');
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [now, setNow] = useState(null);
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    const tick = () => setNow(Date.now());
    tick();
    const timer = window.setInterval(tick, 15_000);
    window.addEventListener('focus', tick);
    return () => { window.clearInterval(timer); window.removeEventListener('focus', tick); };
  }, []);

  useEffect(() => {
    if (!router.isReady) return;
    const role = requireRole(router, 'DISPATCHER', 'MANAGER');
    if (!role) return;
    setRole(role);
    setBoard(null);
    setError('');
    let ignore = false;
    api(`/workload?date=${encodeURIComponent(date)}`).then((data) => {
      if (!ignore) setBoard(data);
    }).catch((error) => { if (!ignore) setError(error.message); });
    return () => { ignore = true; };
  }, [router.isReady, date, refresh]);

```

##### Build filters and links (lines 45-57)

Filter rows by skill and bookings by the selected technician-level badge. Retain normal capacity totals, and preserve the selected date in dispatcher links.

```jsx
  const rows = board?.technicians ?? [];
  const unassigned = board?.unassigned ?? [];
  const skills = skillsOf([...rows, ...unassigned.map(({ requiredSkills }) => ({ skills: requiredSkills }))]);
  const hasSkill = (job) => !skill || job.requiredSkills.some(({ id }) => id === skill);
  const visibleUnassigned = unassigned.filter(hasSkill);
  const visibleRows = rows.filter((row) => !skill || row.skills.some((item) => item.id === skill)).map((row) => ({
    ...row,
    jobs: row.jobs.filter(({ workOrder }) => hasSkill(workOrder)).map((job) => ({ ...job, displayStatus: bookingStatus(job, now) }))
      .filter(({ displayStatus }) => !status || status === displayStatus),
  })).filter((row) => !status || row.jobs.length);
  const dispatcher = role === 'DISPATCHER';
  const assignLink = (id) => ({ pathname: '/assign', query: { date, ...(id && { id }) } });

```

##### Board header and controls (lines 58-78)

Use shared navigation, then render the date, skill, status, and refresh controls within the technician schedule panel.

```jsx
  return <main className="shell page">
    <header className="page-header">
      <h1>Capacity board</h1>
      <ScheduleNav page="board" date={date} role={role} />
    </header>
    {error && <p className="message error" role="alert">{error}</p>}
    <section className="panel" aria-labelledby="schedule-heading">
        <h2 className="panel-heading" id="schedule-heading">Technician schedule</h2>
        <div className="filters filter-bar" role="group" aria-label="Capacity filters">
          <DatePicker date={date} onChange={(date) => void router.replace({ pathname: '/board', query: { date } }, undefined, { scroll: false })} />
          <label>Skill <select value={skill} onChange={(event) => setSkill(event.target.value)}>
            <option value="">All skills</option>
            {skills.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select></label>
          <label>Status <select value={status} onChange={(event) => setStatus(event.target.value)}>
            <option value="">All statuses</option>
            {bookingStatuses.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select></label>
          <button type="button" onClick={() => setRefresh((value) => value + 1)}>Refresh</button>
        </div>
        {!board && !error && <p className="pad muted" role="status">Loading schedule…</p>}
```

##### Render technician rows (lines 79-123)

Show jobs, skills, free time and utilisation. For managers, the technician name opens a profile for the same UTC date.

```jsx
        {board && status !== 'PLANNED' && (visibleRows.length ? <div className="table-scroll" role="region" aria-label="Technician schedule table" tabIndex={0}>
          <table className="responsive-table" role="table">
            <thead role="rowgroup"><tr role="row"><th role="columnheader">Technician</th><th role="columnheader">Skills</th><th role="columnheader">Jobs (UTC)</th><th role="columnheader">Free time (UTC)</th><th role="columnheader">Utilisation</th></tr></thead>
            <tbody role="rowgroup">{visibleRows.map(({ jobs, ...row }) => <tr role="row" key={row.id}>
                <th role="rowheader" scope="row">{role === 'MANAGER' && row.active
                  ? <Link className="touch-link" aria-label={`View profile for ${row.name}`} href={{ pathname: '/technicians', query: { date, profile: row.id } }}>{row.name}</Link>
                  : row.name}<div className="field-note">{row.publicId}{!row.active && ' · Inactive'}</div></th>
                <td role="cell" data-label="Skills">{row.skills.map((skill) => skill.name).join(', ')}</td>
                <td role="cell" data-label="Jobs (UTC)">{jobs.length ? <div className="job-list">{jobs.map(({ workOrder: job, plannedStart, plannedEnd, actualStart, incompleteReason, displayStatus }) => <div className="job-item" key={job.id}>
                  <div className="job-title">{job.summary}</div>
                  <div className="inline">
                    <span className="muted time">{time(plannedStart)}–{time(plannedEnd)}</span>
                    <span className="badge" data-status={displayStatus}>{boardStatuses[displayStatus]}</span>
                    {dispatcher && ['ASSIGNED', 'IN_PROGRESS'].includes(job.status) && <Link className="touch-link" href={assignLink(job.id)}>Manage</Link>}
                  </div>
                  {displayStatus === 'EXPIRED' && <div className="field-note">{actualStart ? 'Not closed' : 'Not started'}</div>}
                  {displayStatus === 'INCOMPLETE' && <div><strong>Reason:</strong> {incompleteReason}</div>}
                </div>)}</div> : <span className="muted">—</span>}</td>
                <td role="cell" data-label="Free time (UTC)"><span className="time">{row.freeMinutes} min</span>{row.freeSlots.map((slot) => <div className="muted time" key={slot.start}>{time(slot.start)}–{time(slot.end)}</div>)}</td>
                <td role="cell" data-label="Utilisation" className="time">{row.utilisation}%</td>
              </tr>)}</tbody>
          </table>
        </div> : <p className="pad muted">{status ? 'No bookings match these filters.' : 'No technicians match this skill.'}</p>)}
    </section>
    {board && (!status || status === 'PLANNED') && <section className="panel unassigned-panel" aria-labelledby="unassigned-heading">
      <h2 className="panel-heading" id="unassigned-heading">Unassigned work</h2>
      {visibleUnassigned.length ? <div className="table-scroll" role="region" aria-label="Unassigned work table" tabIndex={0}>
        <table className="responsive-table" role="table">
          <thead role="rowgroup"><tr role="row"><th role="columnheader">Job</th><th role="columnheader">Required skills</th><th role="columnheader">Priority</th><th role="columnheader">Minutes</th><th role="columnheader">Availability</th>{dispatcher && <th role="columnheader">Action</th>}</tr></thead>
          <tbody role="rowgroup">{visibleUnassigned.map((job) => <tr role="row" key={job.id}>
            <th role="rowheader" scope="row">{job.summary}</th>
            <td role="cell" data-label="Required skills">{job.requiredSkills.map(({ id, name }) => `${job.skillCounts?.[id] ?? 1} × ${name}`).join(', ')}</td>
            <td role="cell" data-label="Priority">{job.priority}</td>
            <td role="cell" data-label="Minutes">{job.expectedMinutes}</td>
            <td role="cell" data-label="Availability">{availabilityLabels[job.availability]}
              {job.reason && <div className="field-note">{job.reason}</div>}
              <div className="field-note">{job.nextAvailableDate ? `First full opening: ${job.nextAvailableDate}` : 'No full opening in the next 30 days'}</div>
            </td>
            {dispatcher && <td role="cell" data-label="Action"><Link className="touch-link" href={assignLink(job.id)}>Assign</Link></td>}
          </tr>)}</tbody>
        </table>
      </div> : <p className="pad muted">No unassigned jobs match.</p>}
    </section>}
  </main>;
}
```

#### Annotated: `web/order-list.mjs`

##### Derive order statuses and filter results (lines 1-34)

Summarize open bookings and filter and sort rows without changing the stored priority.

```javascript
import { bookingStatus } from './board-status.mjs';

export const availabilityLabels = {
  full: 'Fully available', partial: 'Partially available', none: 'Not available',
};

export function orderStatus(order, now) {
  if (!['ASSIGNED', 'IN_PROGRESS'].includes(order.status)) return order.status;
  const members = order.assignments.map((assignment) => bookingStatus({ ...assignment, workOrder: order }, now));
  if (members.includes('INCOMPLETE')) return 'INCOMPLETE';
  if (members.includes('EXPIRED')) return 'EXPIRED';
  return order.status;
}

function byAdded(a, b) {
  return (a.createdAt ?? '').localeCompare(b.createdAt ?? '') || a.id.localeCompare(b.id);
}

export function filterOrders(orders, { sort, priority, added, status, availability, scheduled, technicians = [] }) {
  const selected = new Set(technicians);
  return orders.filter((order) =>
    (!priority || String(order.priority) === priority) &&
    (!added || order.createdAt?.slice(0, 10) === added) &&
    (!status || order.displayStatus === status) &&
    (!availability || order.availability === availability) &&
    (!scheduled || order.assignments?.some(({ plannedStart }) => plannedStart.slice(0, 10) === scheduled)) &&
    (!selected.size || order.assignments?.some(({ technicianId }) => selected.has(technicianId))),
  ).sort((a, b) => {
    if (sort === 'newest') return byAdded(b, a);
    if (sort === 'priority-high') return b.priority - a.priority || byAdded(a, b);
    if (sort === 'priority-low') return a.priority - b.priority || byAdded(a, b);
    return byAdded(a, b);
  });
}
```

#### Annotated: `web/components/DatePicker.js`

##### Browse dates (lines 1-29)

Keep the native calendar and offer one-day navigation with buttons or arrow keys while the group is focused.

```javascript
import { useId } from 'react';

export default function DatePicker({ date, onChange, label = 'Date (UTC)', allowEmpty = false }) {
  const inputId = useId();
  function move(amount) {
    const current = date ? new Date(`${date}T00:00:00Z`) : new Date();
    if (Number.isNaN(+current)) return;
    current.setUTCDate(current.getUTCDate() + amount);
    const next = current.toISOString().split('T')[0];
    if (/^\d{4}-\d{2}-\d{2}$/.test(next) && !next.startsWith('0000-')) onChange(next);
  }

  return <div className="date-picker" role="group" aria-label={label} tabIndex={0} onKeyDown={(event) => {
    if (event.target.tagName === 'INPUT' || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      move(event.key === 'ArrowLeft' ? -1 : 1);
    }
  }}>
    <label htmlFor={inputId}>{label}</label>
    <div className="date-picker-controls">
      <button type="button" className="small" aria-label="Previous day" onClick={() => move(-1)}>←</button>
      <input id={inputId} type="date" value={date} onChange={(event) => {
        if (allowEmpty || event.target.value) onChange(event.target.value);
      }} />
      <button type="button" className="small" aria-label="Next day" onClick={() => move(1)}>→</button>
    </div>
  </div>;
}
```

#### Annotated: `web/components/OrderTable.js`

##### Render and filter the main order table (lines 1-109)

Display public technician IDs or daily availability and the first full opening. Independently filter by scheduled date, date added and any selected technician. The searchable technician picker sits below the other filters, preserves selections between searches, and scrolls within a bounded area.

```javascript
import Link from 'next/link';
import { useState } from 'react';
import { time } from '../api';
import { availabilityLabels, filterOrders } from '../order-list.mjs';
import DatePicker from './DatePicker';

function TechnicianFilter({ technicians, selected, setSelected }) {
  const [query, setQuery] = useState('');
  const picked = new Set(selected);
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matches = technicians.filter(({ name, publicId }) => {
    const text = `${name} ${publicId}`.toLowerCase();
    return terms.every((term) => text.includes(term));
  });

  return <details className="technician-filter">
    <summary>Technicians{selected.length ? ` (${selected.length} selected)` : ''}</summary>
    <div className="technician-filter-panel">
      <label>Search by name or ID <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} /></label>
      <div className="inline">
        <button type="button" disabled={!selected.length} onClick={() => setSelected([])}>Clear selection</button>
      </div>
      <p className="field-note" role="status">{matches.length} of {technicians.length} technicians shown.</p>
      {matches.length ? <fieldset className="choices technician-filter-list" aria-label="Filter by technicians">
        {matches.map(({ id, publicId, name }) => <label key={id} className="technician-option">
          <input type="checkbox" checked={picked.has(id)} onChange={(event) => {
            const checked = event.target.checked;
            setSelected((current) => checked ? [...current, id] : current.filter((value) => value !== id));
          }} /><span>{name} · {publicId}</span>
        </label>)}
      </fieldset> : <p className="field-note">No technicians match your search.</p>}
    </div>
  </details>;
}

export default function OrderTable({ orders, technicians, statusLabels, date, orderLink, onDateChange, onRefresh, createButton, children }) {
  const [sort, setSort] = useState('oldest');
  const [priority, setPriority] = useState('');
  const [added, setAdded] = useState('');
  const [status, setStatus] = useState('');
  const [availability, setAvailability] = useState('');
  const [scheduled, setScheduled] = useState('');
  const [selected, setSelected] = useState([]);
  const [technicianFilterKey, setTechnicianFilterKey] = useState(0);
  const visible = filterOrders(orders, { sort, priority, added, status, availability, scheduled, technicians: selected });

  return <section className="panel" aria-labelledby="orders-heading">
    <div className="panel-heading panel-toolbar">
      <h2 id="orders-heading">All work orders</h2>
      {createButton}
    </div>
    {children}
    <div className="filter-bar" aria-label="Work order filters" role="group">
      <div className="filters primary-order-filters">
        <label>Sort by <select value={sort} onChange={(event) => setSort(event.target.value)}>
          <option value="oldest">Date added: oldest first</option>
          <option value="newest">Date added: newest first</option>
          <option value="priority-high">Priority: high to low</option>
          <option value="priority-low">Priority: low to high</option>
        </select></label>
        <label>Priority <select value={priority} onChange={(event) => setPriority(event.target.value)}>
          <option value="">All priorities</option>
          {[...new Set(orders.map((order) => order.priority))].sort((a, b) => a - b).map((value) => <option key={value}>{value}</option>)}
        </select></label>
        <DatePicker date={added} label="Date added (UTC)" onChange={setAdded} allowEmpty />
        <DatePicker date={scheduled} label="Scheduled date (UTC)" onChange={setScheduled} allowEmpty />
        <label>Status <select value={status} onChange={(event) => setStatus(event.target.value)}>
          <option value="">All statuses</option>
          {Object.entries(statusLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select></label>
        <div className="filters availability-filters" role="group" aria-label="Daily availability">
          <DatePicker date={date} label="Availability date (UTC)" onChange={onDateChange} />
          <label>Availability <select value={availability} onChange={(event) => setAvailability(event.target.value)}>
            <option value="">All availability</option>
            {Object.entries(availabilityLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select></label>
        </div>
        <button type="button" onClick={() => {
          setSort('oldest'); setPriority(''); setAdded(''); setStatus(''); setAvailability(''); setScheduled('');
          setSelected([]); setTechnicianFilterKey((key) => key + 1);
        }}>Clear filters</button>
        <button type="button" onClick={onRefresh}>Refresh</button>
      </div>
      <TechnicianFilter key={technicianFilterKey} technicians={technicians} selected={selected} setSelected={setSelected} />
    </div>
    <p className="pad field-note" role="status">Showing {visible.length} of {orders.length} orders.</p>
    {!!visible.length && <div className="table-scroll">
      <table className="responsive-table" role="table">
         <thead role="rowgroup"><tr role="row">{['Order', 'Date added', 'Priority', 'Status', 'Technician IDs / availability', 'Scheduled (UTC)', 'Action'].map((label) =>
          <th key={label} role="columnheader" scope="col">{label}</th>)}</tr></thead>
        <tbody role="rowgroup">{visible.map((order) => {
          const slot = order.assignments[0];
          const action = order.status === 'PLANNED' ? 'Assign' : order.status === 'ASSIGNED' ? 'Manage' : 'View';
          return <tr key={order.id} role="row">
            <th role="rowheader" scope="row">{order.summary}<div className="field-note">{order.customerRef}</div></th>
            <td role="cell" data-label="Date added">{order.createdAt?.slice(0, 10) ?? 'Unknown'}</td>
            <td role="cell" data-label="Priority">{order.priority}</td>
            <td role="cell" data-label="Status"><span className="badge" data-status={order.displayStatus}>{statusLabels[order.displayStatus]}</span></td>
            <td role="cell" data-label="Technician IDs / availability">{slot ? order.assignments.map(({ technician }) => technician.publicId).join(', ')
              : order.availability ? <>{availabilityLabels[order.availability]}<div className="field-note">{order.nextAvailableDate
                ? `First full opening: ${order.nextAvailableDate}` : 'No full opening in the next 30 days'}</div></> : '—'}</td>
            <td role="cell" data-label="Scheduled (UTC)">{slot ? `${slot.plannedStart.slice(0, 10)} · ${time(slot.plannedStart)}–${time(slot.plannedEnd)}` : '—'}</td>
            <td role="cell" data-label="Action"><Link className="touch-link" aria-label={`${action} ${order.summary}`} href={orderLink(order.id)} scroll={false}>{action}</Link></td>
          </tr>;
        })}</tbody>
      </table>
    </div>}
  </section>;
}
```

#### Annotated: `web/pages/assign.js`

##### Serialize order details (lines 1-24)

Read native form values, preserve all checked skill IDs, normalize numbers, and send the explicit release checkbox value.

```jsx
import Link from 'next/link';
import { useRouter } from 'next/router';
import { useEffect, useRef, useState } from 'react';
import { api, demoDate, requireRole, time } from '../api';
import { boardStatuses, bookingStatus } from '../board-status.mjs';
import { orderStatus } from '../order-list.mjs';
import OrderTable from '../components/OrderTable';
import ScheduleNav from '../components/ScheduleNav';

const toUtc = (value) => new Date(`${value}Z`).toISOString();
const orderLabels = { ...boardStatuses, ASSIGNED: 'Assigned', REMOVED: 'Removed' };
const datedTime = (value) => value ? `${value.slice(0, 10)} · ${time(value)}` : '—';

function orderDetails(form) {
  const fields = new FormData(form);
  const requiredSkillIds = fields.getAll('requiredSkillIds');
  return {
    customerRef: fields.get('customerRef'), summary: fields.get('summary'), address: fields.get('address'), requiredSkillIds,
    skillCounts: Object.fromEntries(requiredSkillIds.map((id) => [id, Number(fields.get(`count:${id}`))])),
    priority: Number(fields.get('priority')), expectedMinutes: Number(fields.get('expectedMinutes')),
    releaseTeam: fields.has('releaseTeam'),
  };
}

```

##### Shared order form fields (lines 25-47)

Use the same fields for creation and editing. Preselect existing required skills and prefill editable details when an order is supplied.

```jsx
function SkillRequirement({ skill, order }) {
  const [checked, setChecked] = useState(() => !!order?.requiredSkills.some(({ id }) => id === skill.id));
  return <div className="skill-requirement">
    <label><input type="checkbox" name="requiredSkillIds" value={skill.id} checked={checked} onChange={(event) => setChecked(event.target.checked)} />{skill.name}</label>
    {checked && <label>Technicians needed <input aria-label={`Technicians needed for ${skill.name}`} name={`count:${skill.id}`} type="number"
      min="1" max="2147483647" step="1" defaultValue={order?.skillCounts?.[skill.id] ?? 1} required /></label>}
  </div>;
}

function OrderFields({ order, skills, skillKey }) {
  return <>
    <label>Customer reference <input name="customerRef" defaultValue={order?.customerRef} required /></label>
    <label>Priority <input name="priority" type="number" step="1" defaultValue={order?.priority ?? 1} required /></label>
    <label className="full">Summary <input name="summary" defaultValue={order?.summary} required /></label>
    <label className="full">Address <input name="address" defaultValue={order?.address} required /></label>
    <fieldset className="full choices" key={skillKey}>
      <legend>Required skills</legend>
      {skills.map((skill) => <SkillRequirement key={skill.id} skill={skill} order={order} />)}
    </fieldset>
    <label>Expected minutes <input name="expectedMinutes" type="number" min="1" defaultValue={order?.expectedMinutes} required /></label>
  </>;
}

```

##### Load team availability and daily bookings (lines 48-85)

Prefill the booked team and times, check minimum duration, and load the matching roster and bookings for the proposed start date. Ignore stale lookup responses.

```jsx
function TeamForm({ order, board, date, pending, save }) {
  const [start, setStart] = useState(order.assignments[0]?.plannedStart.slice(0, 16) ?? '');
  const [end, setEnd] = useState(order.assignments[0]?.plannedEnd.slice(0, 16) ?? '');
  const [selected, setSelected] = useState(order.assignments.map(({ technicianId }) => technicianId));
  const [matching, setMatching] = useState(null);
  const [schedule, setSchedule] = useState(null);
  const bookingDate = start ? start.slice(0, 10) : date;
  const orderedSlot = start && end && start < end;
  const tooShort = orderedSlot && Date.parse(`${end}Z`) - Date.parse(`${start}Z`) < order.expectedMinutes * 60_000;
  const lookup = orderedSlot && !tooShort ? new URLSearchParams({ workOrderId: order.id, start: `${start}Z`, end: `${end}Z` }).toString() : '';

  useEffect(() => {
    if (bookingDate === date) return;
    let ignore = false;
    api(`/workload?date=${encodeURIComponent(bookingDate)}`).then((data) => {
      if (!ignore) setSchedule({ date: bookingDate, rows: data.technicians });
    }).catch((error) => { if (!ignore) setSchedule({ date: bookingDate, error: error.message }); });
    return () => { ignore = true; };
  }, [bookingDate, date]);

  useEffect(() => {
    if (!lookup) return;
    let ignore = false;
    api(`/technicians?${lookup}`).then((rows) => {
      if (!ignore) setMatching({ lookup, ids: new Set(rows.map(({ id }) => id)) });
    }).catch((error) => { if (!ignore) setMatching({ lookup, error: error.message }); });
    return () => { ignore = true; };
  }, [lookup]);

  const availability = lookup && matching?.lookup === lookup ? matching : null;
  const bookingSchedule = bookingDate === date ? { rows: board.technicians } : schedule?.date === bookingDate ? schedule : null;
  const technicians = bookingSchedule?.rows ?? board.technicians;
  const qualified = technicians.filter((tech) => tech.active && tech.skills.some((skill) => order.requiredSkills.some(({ id }) => id === skill.id)));
  const availableTeam = qualified.filter((tech) => selected.includes(tech.id) && availability?.ids?.has(tech.id));
  const coverage = order.requiredSkills.map((skill) => ({ ...skill, needed: order.skillCounts?.[skill.id] ?? 1,
    covered: availableTeam.filter((tech) => tech.skills.some(({ id }) => id === skill.id)).length }));
  const teamReady = availableTeam.length === selected.length && coverage.every(({ needed, covered }) => covered >= needed);

```

##### Render team selection and existing work (lines 86-124)

Show matching technicians, current bookings and covered versus required counts; disable saving until every requirement is met.

```jsx
  return <form className="form-grid" onSubmit={(event) => save(event, selected, start, end)}>
    <label>Start (UTC) <input type="datetime-local" value={start} onChange={(event) => setStart(event.target.value)} required /></label>
    <label>End (UTC) <input type="datetime-local" value={end} onChange={(event) => setEnd(event.target.value)} required /></label>
    <fieldset className="full choices">
      <legend>Technicians · {bookingDate}</legend>
      {!bookingSchedule && <p className="field-note" role="status">Loading bookings…</p>}
      {bookingSchedule?.error && <p className="field-note" role="alert">{bookingSchedule.error}</p>}
      {!qualified.length && <p className="field-note">No active technicians match this order.</p>}
      {qualified.map((tech) => {
        const checked = selected.includes(tech.id);
        const unavailable = availability?.ids && !availability.ids.has(tech.id);
        const jobs = tech.jobs.filter(({ workOrder }) => workOrder.id !== order.id && workOrder.status !== 'CANCELLED');
        return <div className="candidate" key={tech.id}>
          <label>
          <input type="checkbox" checked={checked} disabled={!!pending || (!checked && unavailable)}
            onChange={(event) => {
              const checked = event.target.checked;
              setSelected((ids) => checked ? [...ids, tech.id] : ids.filter((id) => id !== tech.id));
            }} />
          {tech.name} · {tech.publicId} ({tech.skills.map(({ name }) => name).join(', ')}){unavailable ? ' — unavailable in this slot' : ''}
          </label>
          {bookingSchedule?.rows && <div className="field-note">
            {tech.shifts.length ? `Shift: ${time(tech.shifts[0].start)}–${time(tech.shifts[0].end)}` : 'No shift'}
            {!!jobs.length && <ul>{jobs.map(({ plannedStart, plannedEnd, workOrder }) => <li key={workOrder.id}>
              {time(plannedStart)}–{time(plannedEnd)} · {workOrder.summary}
            </li>)}</ul>}
          </div>}
        </div>;
      })}
    </fieldset>
    <p className="full field-note" aria-live="polite">{coverage.map(({ name, needed, covered }) => `${name} ${covered}/${needed}`).join(' · ')}</p>
    {start && end && !orderedSlot && <p className="full field-note">Start must be before end.</p>}
    {tooShort && <p className="full field-note">Planned slot must be at least {order.expectedMinutes} minutes.</p>}
    {lookup && !availability && <p className="full field-note" role="status">Checking availability…</p>}
    {availability?.error && <p className="full field-note" role="alert">{availability.error}</p>}
    <div className="full"><button disabled={!!pending || !teamReady}>{pending === 'save' ? 'Saving…' : order.assignments.length ? 'Reschedule' : 'Assign'}</button></div>
  </form>;
}

```

##### Load orders and date-specific capacity (lines 125-178)

Pair the full dispatcher order list with the unassigned availability for the selected date, and derive visible statuses.

```jsx
export default function Assign() {
  const router = useRouter();
  const date = typeof router.query.date === 'string' ? router.query.date : demoDate;
  const id = router.query.id;
  const [board, setBoard] = useState(null);
  const [orders, setOrders] = useState(null);
  const [skills, setSkills] = useState([]);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [pending, setPending] = useState('');
  const [showCreate, setShowCreate] = useState(false);
  const [skillKey, setSkillKey] = useState(0);
  const [now, setNow] = useState(null);
  const details = useRef(null);
  const orderLink = (id) => ({ pathname: '/assign', query: { date, ...(id && { id }) } });

  useEffect(() => {
    if (!router.isReady || !requireRole(router, 'DISPATCHER')) return;
    setError('');
    let ignore = false;
    Promise.all([api(`/workload?date=${encodeURIComponent(date)}`), api('/skills'), api('/work-orders')]).then(([data, skills, orders]) => {
      if (!ignore) {
        setBoard(data);
        setSkills(skills);
        setOrders(orders);
      }
    }).catch((error) => { if (!ignore) setError(error.message); });
    return () => { ignore = true; };
  }, [router.isReady, date, revision]);

  useEffect(() => {
    const tick = () => setNow(Date.now());
    tick();
    const timer = window.setInterval(tick, 15_000);
    return () => window.clearInterval(timer);
  }, []);

  const daily = new Map((board?.date === date ? board.unassigned : []).map((job) => [job.id, job]));
  const listed = (orders ?? []).map((order) => ({ ...order, availability: daily.get(order.id)?.availability,
    nextAvailableDate: daily.get(order.id)?.nextAvailableDate, displayStatus: orderStatus(order, now) }));
  const filterRoster = new Map((board?.technicians ?? []).map((tech) => [tech.id, tech]));
  for (const order of orders ?? []) for (const { technicianId, technician } of order.assignments) {
    filterRoster.set(technicianId, { ...technician, id: technicianId });
  }
  const technicians = [...filterRoster.values()].sort((a, b) => a.name.localeCompare(b.name) || a.publicId.localeCompare(b.publicId));
  const order = listed.find((order) => order.id === id);
  const totalActualMinutes = order?.assignments.reduce((total, { actualMinutes }) =>
    actualMinutes == null ? total : (total ?? 0) + actualMinutes, null);
  const selectedId = order?.id;
  const canManage = order?.status === 'PLANNED' || order?.status === 'ASSIGNED';

  useEffect(() => { if (selectedId) details.current?.focus(); }, [selectedId]);

```

##### Create and edit handlers (lines 179-208)

Clear the create form after saving and refresh the table without closing the form. Edits refresh the order and its booking.

```jsx
  async function create(event) {
    event.preventDefault();
    setError('');
    setNotice('');
    setPending('create');
    const form = event.currentTarget;
    try {
      const job = await api('/work-orders', orderDetails(form));
      form.reset();
      setSkillKey((key) => key + 1);
      setOrders((orders) => [...orders, { ...job, assignments: [] }]);
      setRevision((value) => value + 1);
      setNotice(`Created ${job.summary}. You can add another order.`);
      form.elements.namedItem('customerRef')?.focus();
    } catch (error) { setError(error.message); }
    finally { setPending(''); }
  }

  async function edit(event) {
    event.preventDefault();
    setError('');
    setPending('edit');
    try {
      await api(`/work-orders/${order.id}`, orderDetails(event.currentTarget), 'PATCH');
      setRevision((revision) => revision + 1);
      setNotice(`Updated ${order.summary}.`);
    } catch (error) { setError(error.message); }
    finally { setPending(''); }
  }

```

##### Book, reschedule, or remove (lines 209-240)

Submit a new booking or reschedule an existing one. Cancel and Remove are separate actions; both release capacity, while cancellation keeps the planned booking for display.

```jsx
  async function save(event, technicianIds, start, end) {
    event.preventDefault();
    setError('');
    setPending('save');
    try {
      const action = order.assignments.length ? 'reschedule' : 'assign';
      const plannedStart = toUtc(start);
      await api(`/work-orders/${order.id}/${action}`, {
        technicianIds, plannedStart, plannedEnd: toUtc(end),
      });
      setRevision((value) => value + 1);
      setNotice(`${order.summary} ${action === 'assign' ? 'assigned' : 'rescheduled'}.`);
    } catch (error) { setError(error.message); }
    finally { setPending(''); }
  }

  async function closeOrder(event, action) {
    event.preventDefault();
    const removing = action === 'remove';
    if (!window.confirm(`${removing ? 'Remove' : 'Cancel'} “${order.summary}”? Any booked time will be released.`)) return;
    setError('');
    setNotice('');
    setPending(action);
    try {
      const closed = removing ? await api(`/work-orders/${order.id}`, undefined, 'DELETE') : await api(`/work-orders/${order.id}/cancel`, {});
      setOrders((orders) => orders.map((item) => item.id === order.id ? { ...item, ...closed, assignments: removing ? [] : item.assignments } : item));
      setRevision((value) => value + 1);
      setNotice(`${removing ? 'Removed' : 'Cancelled'} ${order.summary}.`);
    } catch (error) { setError(error.message); }
    finally { setPending(''); }
  }

```

##### Page navigation and messages (lines 241-249)

Render shared navigation, notifications, and the order workspace. The order table below hosts the repeat-entry form.

```jsx
  return <main className="shell page">
    <header className="page-header">
      <h1>Work orders</h1>
      <ScheduleNav page="orders" date={date} role="DISPATCHER" />
    </header>
    {error && <p className="message error" role="alert">{error}</p>}
    {notice && <p className="message" role="status">{notice}</p>}
    {!orders && !error && <p className="message" role="status">Loading work orders…</p>}
    {orders && <div className="stack">
```

##### Order details and main table (lines 250-314)

Show the order facts and planned slot separately from each technician ID’s progress, actual timing, and notes.

```jsx
      {order && <div className="forms">
        <section className="panel" ref={details} tabIndex={-1} aria-labelledby="selected-order-heading">
          <h2 className="panel-heading" id="selected-order-heading">{order.summary}</h2>
          <div className="pad stack">
            <dl className="order-facts">
              <div><dt>Status</dt><dd><span className="badge" data-status={order.displayStatus}>{orderLabels[order.displayStatus]}</span></dd></div>
              <div><dt>Customer reference</dt><dd>{order.customerRef}</dd></div>
              <div><dt>Service address</dt><dd>{order.address}</dd></div>
              <div><dt>Priority</dt><dd>{order.priority}</dd></div>
              <div><dt>Required skills</dt><dd>{order.requiredSkills.map(({ id, name }) => `${order.skillCounts?.[id] ?? 1} × ${name}`).join(', ')}</dd></div>
              <div><dt>Estimated duration</dt><dd>{order.expectedMinutes} min</dd></div>
              <div><dt>Planned start (UTC)</dt><dd>{datedTime(order.assignments[0]?.plannedStart)}</dd></div>
              <div><dt>Planned end (UTC)</dt><dd>{datedTime(order.assignments[0]?.plannedEnd)}</dd></div>
              <div><dt>Total actual labour</dt><dd>{totalActualMinutes == null ? '—' : `${totalActualMinutes} min`}</dd></div>
            </dl>
            {!!order.assignments.length && <section className="stack" aria-label="Technician reports">
              <h3>Technician reports</h3>
              {order.assignments.map((assignment) => {
                const status = bookingStatus({ ...assignment, workOrder: order }, now);
                return <article className="technician-report stack" key={assignment.technicianId} aria-label={assignment.technician.publicId}>
                  <div className="inline"><strong>{assignment.technician.name} · {assignment.technician.publicId}</strong><span className="badge" data-status={status}>{boardStatuses[status]}</span></div>
                  <dl className="order-facts">
                    <div><dt>Actual start (UTC)</dt><dd>{datedTime(assignment.actualStart)}</dd></div>
                    <div><dt>Actual end (UTC)</dt><dd>{datedTime(assignment.actualEnd)}</dd></div>
                    <div><dt>Actual duration</dt><dd>{assignment.actualMinutes == null ? '—' : `${assignment.actualMinutes} min`}</dd></div>
                  </dl>
                  {assignment.notes && <div><strong>Completion notes</strong><p className="report-notes">{assignment.notes}</p></div>}
                  {assignment.incompleteReason && <div><strong>Incomplete reason</strong><p className="report-notes">{assignment.incompleteReason}</p></div>}
                </article>;
              })}
            </section>}
            {canManage && board?.date === date && <TeamForm key={`${order.id}:${order.version}`} order={order} board={board} date={date} pending={pending} save={save} />}
            {canManage && <div className="inline">
              <form onSubmit={(event) => closeOrder(event, 'cancel')}><button className="danger small" disabled={!!pending}>{pending === 'cancel' ? 'Cancelling…' : 'Cancel order'}</button></form>
              <form onSubmit={(event) => closeOrder(event, 'remove')}><button className="danger small" disabled={!!pending}>{pending === 'remove' ? 'Removing…' : 'Remove order'}</button></form>
            </div>}
            <Link href={orderLink()} scroll={false}>Close order details</Link>
          </div>
        </section>
        {canManage && <section className="panel">
          <h2 className="panel-heading">Edit work order</h2>
          <form className="pad form-grid" key={`${order.id}:${order.version}`} onSubmit={edit}>
            <OrderFields order={order} skills={skills} />
            {!!order.assignments.length && <fieldset className="full choices"><legend>Scheduled team</legend>
              <label><input type="checkbox" name="releaseTeam" />Release the team and return this order to unassigned</label>
            </fieldset>}
            <div className="full"><button disabled={!!pending}>{pending === 'edit' ? 'Saving…' : 'Save changes'}</button></div>
          </form>
        </section>}
      </div>}
      {id && !order && <p className="message">Work order not found.</p>}
       <OrderTable orders={listed} technicians={technicians} statusLabels={orderLabels} date={date} orderLink={orderLink}
        onDateChange={(next) => void router.replace({ pathname: '/assign', query: { date: next, ...(id && { id }) } }, undefined, { scroll: false })}
        onRefresh={() => setRevision((value) => value + 1)}
        createButton={<button type="button" aria-expanded={showCreate} aria-controls="create-order" onClick={() => setShowCreate((value) => !value)}>{showCreate ? 'Close create form' : 'Create order'}</button>}>
        <div id="create-order" hidden={!showCreate}>
          {showCreate && <form className="pad form-grid filter-bar" aria-label="Create a work order" onSubmit={create}>
             <OrderFields skills={skills} skillKey={skillKey} />
            <div className="full"><button disabled={!!pending}>{pending === 'create' ? 'Saving…' : 'Save order'}</button></div>
          </form>}
        </div>
      </OrderTable>
    </div>}
  </main>;
}
```

#### Annotated: `web/pages/jobs.js`

##### Load the signed-in technician’s work (lines 1-23)

Use the selected date and protected workload route. The server identifies the technician from the verified token.

```jsx
import { useRouter } from 'next/router';
import { useEffect, useState } from 'react';
import { api, demoDate, logout, requireRole, statuses, time } from '../api';
import DatePicker from '../components/DatePicker';

export default function Jobs() {
  const router = useRouter();
  const [date, setDate] = useState(demoDate);
  const [jobs, setJobs] = useState(null);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(null);

  useEffect(() => {
    if (!router.isReady || !requireRole(router, 'TECHNICIAN')) return;
    setJobs(null);
    setError('');
    let ignore = false;
    api(`/workload?date=${encodeURIComponent(date)}`).then((data) => {
      if (!ignore) setJobs(data.technicians.flatMap((row) => row.jobs));
    }).catch((error) => { if (!ignore) setError(error.message); });
    return () => { ignore = true; };
  }, [router.isReady, date]);

```

##### Update personal progress (lines 24-36)

Submit notes and actual minutes for completion, or a reason to stop an incomplete attempt. Refresh the affected row using the returned assignment.

```jsx
  async function progress(event, id, action) {
    event.preventDefault();
    setError('');
    setPending(id);
    const fields = new FormData(event.currentTarget);
    const body = action === 'complete' ? { notes: fields.get('notes'), actualMinutes: Number(fields.get('actualMinutes')) } : action === 'incomplete' ? { reason: fields.get('reason') } : {};
    try {
      const { workOrder, ...assignment } = await api(`/work-orders/${id}/${action}`, body);
      setJobs((jobs) => jobs?.map((row) => row.workOrder.id === id ? { ...assignment, workOrder: { ...row.workOrder, ...workOrder } } : row));
    } catch (error) { setError(error.message); }
    finally { setPending(null); }
  }

```

##### Display personal status and actions (lines 37-85)

Show the planned slot separately from actual minutes. Expose the actions permitted for the worker’s current status and require both completion fields.

```jsx
  return <main className="shell page">
    <header className="page-header">
      <h1>My jobs</h1>
      <nav aria-label="Page actions"><button type="button" className="small" onClick={logout}>Log out</button></nav>
    </header>
    <div className="filters">
      <DatePicker date={date} onChange={setDate} />
    </div>
    {error && <p className="message error" role="alert">{error}</p>}
    {!jobs && !error && <p className="message" role="status">Loading your jobs…</p>}
    {jobs?.length === 0 && <p className="message">No jobs for this date.</p>}
    {!!jobs?.length && <section className="panel">
      <h2 className="panel-heading" id="jobs-heading">Your schedule</h2>
      <div className="table-scroll" role="region" aria-labelledby="jobs-heading" tabIndex={0}>
        <table className="responsive-table" role="table">
          <thead role="rowgroup"><tr role="row"><th role="columnheader">Job</th><th role="columnheader">Address</th><th role="columnheader">Planned (UTC)</th><th role="columnheader">My status</th><th role="columnheader">Actual minutes</th><th role="columnheader">Notes / reason</th><th role="columnheader">Action</th></tr></thead>
          <tbody role="rowgroup">{jobs.map(({ workOrder: job, plannedStart, plannedEnd, actualStart, actualEnd, actualMinutes, notes, incompleteReason }) => {
            const status = job.status === 'CANCELLED' ? 'CANCELLED' : incompleteReason ? 'INCOMPLETE' : actualEnd ? 'COMPLETED' : actualStart ? 'IN_PROGRESS' : 'ASSIGNED';
            return <tr role="row" key={job.id}>
            <th role="rowheader" scope="row">{job.summary}</th><td role="cell" data-label="Address">{job.address}</td>
            <td role="cell" data-label="Planned (UTC)" className="time">{time(plannedStart)}–{time(plannedEnd)}</td>
            <td role="cell" data-label="My status"><span className="badge" data-status={status}>{status === 'INCOMPLETE' ? 'Incomplete' : statuses[status]}</span></td>
            <td role="cell" data-label="Actual minutes">{actualMinutes ?? '—'}</td>
            <td role="cell" data-label="Notes / reason">{incompleteReason || notes || <span className="muted">—</span>}</td>
            <td role="cell" data-label={['ASSIGNED', 'INCOMPLETE', 'IN_PROGRESS'].includes(status) ? 'Action' : undefined}>{['ASSIGNED', 'INCOMPLETE'].includes(status) && <form onSubmit={(event) => progress(event, job.id, 'start')}>
              <button className="small" disabled={!!pending}>{pending === job.id ? 'Starting…' : status === 'INCOMPLETE' ? 'Retry' : 'Start'}</button>
            </form>}
              {status === 'IN_PROGRESS' && <div className="stack">
                <form className="compact-form" onSubmit={(event) => progress(event, job.id, 'complete')}>
                  <label>Notes <textarea name="notes" required /></label>
                  <label>{actualMinutes ? 'Actual minutes (this attempt)' : 'Actual minutes'} <input name="actualMinutes" type="number" min="1" max="2147483647" step="1" required /></label>
                  <button className="small" disabled={!!pending}>Complete</button>
                </form>
                <details>
                  <summary>Mark incomplete</summary>
                  <form className="compact-form" onSubmit={(event) => progress(event, job.id, 'incomplete')}>
                    <label>Reason <textarea name="reason" required /></label>
                    <button className="small" disabled={!!pending}>Save as incomplete</button>
                  </form>
                </details>
              </div>}
            </td>
          </tr>;
          })}</tbody>
        </table>
      </div>
    </section>}
  </main>;
}
```

#### Annotated: `web/pages/technicians.js`

##### Technician profile and daily shift form (lines 1–165)

Show the profile, daily workload for active technicians, and cross-date history for every technician. Manage one dated shift override at a time.

```jsx
import Link from 'next/link';
import { useRouter } from 'next/router';
import { useEffect, useState } from 'react';
import { api, demoDate, requireRole, time } from '../api';
import { boardStatuses, bookingStatus } from '../board-status.mjs';
import DatePicker from '../components/DatePicker';
import ScheduleNav from '../components/ScheduleNav';

const orderLabels = { ...boardStatuses, PLANNED: 'Planned', ASSIGNED: 'Assigned', REMOVED: 'Removed' };

function TechnicianWorkHistory({ technicianId }) {
  const [jobs, setJobs] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let ignore = false;
    api(`/technicians/${encodeURIComponent(technicianId)}/work-history`).then((jobs) => {
      if (!ignore) setJobs(jobs);
    }).catch((error) => { if (!ignore) setError(error.message); });
    return () => { ignore = true; };
  }, [technicianId]);

  const now = Date.now();
  return <section aria-labelledby="work-history-heading" className="stack">
    <div>
      <h2 id="work-history-heading">All work orders</h2>
      <p className="field-note">All dates, newest booking first. Includes orders previously assigned to this technician.</p>
    </div>
    {error && <p className="message error" role="alert">{error}</p>}
    {!jobs && !error && <p role="status">Loading work history…</p>}
    {jobs?.length === 0 && <p className="field-note">No work orders assigned yet.</p>}
    {!!jobs?.length && <div className="table-scroll">
      <table className="responsive-table" role="table">
        <thead role="rowgroup"><tr role="row">{['Work order', 'Booked slot (UTC)', 'Technician status', 'Order status', 'Actual minutes'].map((label) =>
          <th key={label} role="columnheader" scope="col">{label}</th>)}</tr></thead>
        <tbody role="rowgroup">{jobs.map((job) => {
          const { workOrder, former, plannedStart, plannedEnd, actualMinutes } = job;
          const status = former ? null : bookingStatus(job, now);
          return <tr key={workOrder.id} role="row">
            <th role="rowheader" scope="row">{workOrder.summary}<div className="field-note">{workOrder.customerRef}</div></th>
            <td role="cell" data-label="Booked slot (UTC)">{plannedStart.slice(0, 10)} · {time(plannedStart)}–{time(plannedEnd)}{former && <div className="field-note">Former booking</div>}</td>
            <td role="cell" data-label="Technician status"><span className="badge" data-status={status}>{former ? 'No longer assigned' : boardStatuses[status]}</span></td>
            <td role="cell" data-label="Order status"><span className="badge" data-status={workOrder.status}>{orderLabels[workOrder.status]}</span></td>
            <td role="cell" data-label="Actual minutes">{actualMinutes ?? '—'}</td>
          </tr>;
        })}</tbody>
      </table>
    </div>}
  </section>;
}

function DailyWorkload({ technicianId, date, onDateChange }) {
  const [workload, setWorkload] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let ignore = false;
    api(`/workload?date=${encodeURIComponent(date)}`).then(({ technicians }) => {
      if (ignore) return;
      const row = technicians.find(({ id }) => id === technicianId);
      if (row) setWorkload(row);
      else setError('No schedule is available for this technician. Refresh to check the roster.');
    }).catch((error) => { if (!ignore) setError(error.message); });
    return () => { ignore = true; };
  }, [date, technicianId]);

  const shift = workload?.shifts[0];
  const now = Date.now();
  return <section className="stack" aria-labelledby="daily-workload-heading">
      <h2 id="daily-workload-heading">Daily workload</h2>
      <div className="inline"><DatePicker date={date} label="Profile date (UTC)" onChange={onDateChange} /></div>
      {error && <p className="message error" role="alert">{error}</p>}
      {!workload && !error && <p role="status">Loading daily workload…</p>}
      {workload && <>
        <dl className="order-facts">
          <div><dt>Effective shift (UTC)</dt><dd>{shift ? `${time(shift.start)}–${time(shift.end)}` : 'Day off'}</dd></div>
          <div><dt>Free time</dt><dd>{workload.freeMinutes} min</dd></div>
          <div><dt>Planned utilisation</dt><dd>{workload.utilisation}%</dd></div>
          <div><dt>Free slots (UTC)</dt><dd>{workload.freeSlots.map(({ start, end }) => `${time(start)}–${time(end)}`).join(', ') || 'None'}</dd></div>
        </dl>
        <div>
          <h2>Jobs for {date}</h2>
          {workload.jobs.length ? <ul>{workload.jobs.map((job) => {
            const status = bookingStatus(job, now);
            return <li key={job.workOrder.id}>
              <strong>{job.workOrder.summary}</strong> · {time(job.plannedStart)}–{time(job.plannedEnd)} UTC · {boardStatuses[status]}
              {job.actualMinutes != null && ` · ${job.actualMinutes} actual min`}
            </li>;
          })}</ul> : <p className="field-note">No bookings for this date.</p>}
        </div>
      </>}
  </section>;
}

function TechnicianProfile({ technician, date, revision, onDateChange, closeHref }) {
  return <section className="panel profile-panel" aria-labelledby="technician-profile-heading">
    <div className="panel-heading panel-toolbar">
      <h2 id="technician-profile-heading">{technician.name} — technician profile</h2>
      <Link className="touch-link" href={closeHref} scroll={false}>Close profile</Link>
    </div>
    <div className="pad stack">
      <dl className="order-facts">
        <div><dt>Technician ID</dt><dd>{technician.publicId}</dd></div>
        <div><dt>Status</dt><dd>{technician.active ? 'Active' : 'Inactive'}</dd></div>
        <div><dt>Skills</dt><dd>{technician.skills.map(({ name }) => name).join(', ')}</dd></div>
        <div><dt>Default hours (UTC)</dt><dd>Mon–Sat, 09:00–17:00</dd></div>
      </dl>
       {technician.active ? <DailyWorkload key={`${date}:${revision}`} technicianId={technician.id} date={date} onDateChange={onDateChange} />
         : <p className="field-note">Inactive technicians do not receive new work. Their booking history is still available below.</p>}
      <TechnicianWorkHistory technicianId={technician.id} />
    </div>
  </section>;
}

function ShiftForm({ path, onSaved }) {
  const [schedule, setSchedule] = useState(null);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [dayOff, setDayOff] = useState(false);

  useEffect(() => {
    let ignore = false;
    api(path).then((data) => {
      if (!ignore) { setSchedule(data); setDayOff(!data.shift); }
    }).catch((error) => { if (!ignore) setError(error.message); });
    return () => { ignore = true; };
  }, [path]);

  async function save(method, body) {
    setError('');
    setPending(true);
    try {
      const data = await api(path, body, method);
      setSchedule(data);
      setDayOff(!data.shift);
      onSaved();
    } catch (error) { setError(error.message); }
    finally { setPending(false); }
  }

  return <>
    {error && <p className="message error" role="alert">{error}</p>}
    {!schedule && !error && <p role="status">Loading shift…</p>}
    {schedule && <form className="stack" key={JSON.stringify(schedule)} onSubmit={(event) => {
      event.preventDefault();
      const fields = new FormData(event.currentTarget);
      void save('PATCH', { dayOff, start: fields.get('start'), end: fields.get('end') });
    }}>
      <p className="field-note" role="status">{schedule.overridden ? 'Custom shift' : 'Default schedule'}: {schedule.shift ? `${time(schedule.shift.start)}–${time(schedule.shift.end)} UTC` : 'Day off'}</p>
      <fieldset className="choices" disabled={pending}>
        <legend>Availability</legend>
        <label><input type="checkbox" checked={dayOff} onChange={(event) => setDayOff(event.target.checked)} />Day off</label>
      </fieldset>
      <div className="form-grid">
        <label>Shift start (UTC) <input type="time" name="start" defaultValue={schedule.shift ? time(schedule.shift.start) : '09:00'} disabled={dayOff || pending} required /></label>
        <label>Shift end (UTC) <input type="time" name="end" defaultValue={schedule.shift ? time(schedule.shift.end) : '17:00'} disabled={dayOff || pending} required /></label>
      </div>
      <div className="inline">
        <button disabled={pending}>Save shift</button>
        <button type="button" disabled={pending || !schedule.overridden} onClick={() => void save('DELETE')}>Restore default</button>
      </div>
    </form>}
  </>;
}

```

##### Manager-only page and roster load (lines 166–198)

Load both active and inactive roster entries, maintain the selected profile and date, and restrict shift editing to active technicians.

```jsx
export default function Technicians() {
  const router = useRouter();
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [shiftTech, setShiftTech] = useState('');
  const [profileRevision, setProfileRevision] = useState(0);
  const [role, setRole] = useState(null);
  const [credentials, setCredentials] = useState(null);
  const [editingId, setEditingId] = useState('');
  const [notice, setNotice] = useState('');
  const date = typeof router.query.date === 'string' ? router.query.date : demoDate;
  const profileId = typeof router.query.profile === 'string' ? router.query.profile : '';
  const profile = data?.technicians.find(({ id }) => id === profileId);
  const editing = data?.technicians.find(({ id }) => id === editingId);
  const rosterLink = (profile, day = date) => ({ pathname: '/technicians', query: { date: day, ...(profile && { profile }) } });
  const setDate = (day) => { if (day) void router.replace(rosterLink(profileId, day), undefined, { scroll: false }); };
  const activeRoster = data?.technicians.filter(({ active }) => active) ?? [];
  const selected = activeRoster.find(({ id }) => id === shiftTech) ?? (profile?.active ? profile : activeRoster[0]);
  const shiftPath = selected && date ? `/technicians/${encodeURIComponent(selected.id)}/shifts/${encodeURIComponent(date)}` : '';

  useEffect(() => { setShiftTech(''); }, [profileId]);

  useEffect(() => {
    if (!router.isReady || !requireRole(router, 'MANAGER')) return;
    setRole('MANAGER');
    let ignore = false;
    Promise.all([api('/technicians/roster'), api('/skills')]).then(([technicians, skills]) => {
      if (!ignore) setData({ technicians, skills });
    }).catch((error) => { if (!ignore) setError(error.message); });
    return () => { ignore = true; };
  }, [router.isReady]);

```

##### Update the roster and add an account (lines 199–221)

Replace only the edited row and preserve name ordering. Account creation shows the generated credentials once.

```jsx
  function updateRoster(tech) {
    setData((current) => ({ ...current, technicians: [...current.technicians.filter(({ id }) => id !== tech.id), tech]
      .sort((a, b) => a.name.localeCompare(b.name) || a.publicId.localeCompare(b.publicId)) }));
  }

  async function add(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    setError('');
    setNotice('');
    setPending(true);
    try {
      const { initialPassword, ...tech } = await api('/technicians', {
        name: fields.get('name'), skillIds: fields.getAll('skillIds'),
      });
      updateRoster(tech);
      setCredentials({ id: tech.publicId, password: initialPassword });
      form.reset();
    } catch (error) { setError(error.message); }
    finally { setPending(false); }
  }

```

##### Save technician changes (lines 222–240)

Send the edited name, skill tags and active state in one PATCH. Leave the form open on error and refresh the displayed profile on success.

```jsx
  async function saveTechnician(event) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    setNotice('');
    setError('');
    setPending(true);
    try {
      const tech = await api(`/technicians/${encodeURIComponent(editingId)}`, {
        name: fields.get('name'), skillIds: fields.getAll('skillIds'), active: fields.has('active'),
      }, 'PATCH');
      updateRoster(tech);
      if (!tech.active) setCredentials((current) => current?.id === tech.publicId ? null : current);
      setProfileRevision((revision) => revision + 1);
      setEditingId('');
      setNotice(`Saved ${tech.name} (${tech.active ? 'active' : 'inactive'}).`);
    } catch (error) { setError(error.message); }
    finally { setPending(false); }
  }

```

##### Roster, edit form, shifts, and account creation (lines 241–322)

Show status, an edit action and a profile link for each technician. Use the separate edit form to maintain the account; the shift picker lists active technicians only.

```jsx
  return <main className="shell page">
    <header className="page-header">
      <h1>Manage technicians</h1>
      <ScheduleNav page="technicians" date={date} role={role} />
    </header>
    {error && <p className="message error" role="alert">{error}</p>}
    {notice && <p className="message" role="status">{notice}</p>}
    {!data && !error && <p className="message" role="status">Loading technicians…</p>}
    {profile && <TechnicianProfile key={profile.id} technician={profile} date={date} revision={profileRevision} onDateChange={setDate} closeHref={rosterLink()} />}
    {data && profileId && !profile && <p className="message" role="status">Technician not found.</p>}
    {data && <div className="forms">
      <div className="stack">
      <section className="panel">
        <h2 className="panel-heading">Technician roster</h2>
        <div className="table-scroll">
          <table className="responsive-table" role="table">
            <thead role="rowgroup"><tr role="row"><th role="columnheader">Name</th><th role="columnheader">Technician ID</th><th role="columnheader">Skills</th><th role="columnheader">Status</th><th role="columnheader">Action</th></tr></thead>
            <tbody role="rowgroup">{data.technicians.map((tech) => <tr role="row" key={tech.id}>
              <th role="rowheader" scope="row">{tech.name}</th><td role="cell" data-label="Technician ID">{tech.publicId}</td>
               <td role="cell" data-label="Skills">{tech.skills.map(({ name }) => name).join(', ')}</td>
               <td role="cell" data-label="Status">{tech.active ? 'Active' : 'Inactive'}</td>
              <td role="cell" data-label="Action"><div className="inline">
                <Link className="touch-link" aria-label={`View profile for ${tech.name}`} href={rosterLink(tech.id)}>View profile</Link>
                 <button type="button" className="small" aria-label={`Edit ${tech.name}`} disabled={pending}
                   onClick={() => { setEditingId(tech.id); setError(''); setNotice(''); }}>Edit</button>
              </div></td>
            </tr>)}</tbody>
          </table>
          {!data.technicians.length && <p className="pad muted">No technicians yet.</p>}
        </div>
        {editing && <form className="pad stack" key={editing.id} aria-label="Edit technician" onSubmit={saveTechnician}>
          <h3>Edit {editing.name} · {editing.publicId}</h3>
          <label>Name <input name="name" defaultValue={editing.name} required disabled={pending} /></label>
          <fieldset className="choices" disabled={pending}>
            <legend>Skills</legend>
            {data.skills.map((skill) => <label key={skill.id}><input type="checkbox" name="skillIds" value={skill.id}
              defaultChecked={editing.skills.some(({ id }) => id === skill.id)} />{skill.name}</label>)}
          </fieldset>
          <label><input type="checkbox" name="active" defaultChecked={editing.active} disabled={pending} /> Active</label>
          <p className="field-note">Inactive technicians cannot sign in or receive new work. Their ID and work history are kept.</p>
          <div className="inline">
            <button disabled={pending}>Save technician</button>
            <button type="button" disabled={pending} onClick={() => { setEditingId(''); setError(''); }}>Cancel edit</button>
          </div>
        </form>}
      </section>
      <section className="panel">
        <h2 className="panel-heading">Daily shifts</h2>
        <div className="pad stack">
          <p className="field-note">Default: Monday–Saturday, 09:00–17:00 UTC. Set a different shift or day off for one technician and date.</p>
          {selected && <div className="form-grid">
            <label>Technician <select value={selected.id} onChange={(event) => setShiftTech(event.target.value)}>
               {activeRoster.map(({ id, publicId, name }) => <option key={id} value={id}>{name} · {publicId}</option>)}
            </select></label>
            <label>Shift date <input type="date" value={date} onChange={(event) => setDate(event.target.value)} /></label>
          </div>}
           {shiftPath && <ShiftForm key={shiftPath} path={shiftPath} onSaved={() => {
             if (selected.id === profileId) setProfileRevision((revision) => revision + 1);
           }} />}
        </div>
      </section>
      </div>
      <section className="panel">
        <h2 className="panel-heading">Add technician</h2>
        <form className="pad stack" onSubmit={add}>
          <label>Name <input name="name" required /></label>
          <fieldset className="choices">
            <legend>Skills</legend>
            {data.skills.map((skill) => <label key={skill.id}><input type="checkbox" name="skillIds" value={skill.id} />{skill.name}</label>)}
          </fieldset>
          <div><button disabled={pending}>Add technician</button></div>
        </form>
        {credentials && <div className="pad stack" aria-label="New technician credentials" role="region">
          <p>Copy these credentials now. The password won’t be shown again after you close this.</p>
          <label>Technician ID <input value={credentials.id} readOnly onFocus={(event) => event.target.select()} /></label>
          <label>Generated password <input value={credentials.password} readOnly onFocus={(event) => event.target.select()} /></label>
          <div><button type="button" onClick={() => setCredentials(null)}>Done</button></div>
        </div>}
      </section>
    </div>}
  </main>;
}
```

#### Annotated: `web/styles.css`

##### Color, typography and layout (lines 1-31)

Shared neutral colors and a bounded container keep the admin UI compact. Native controls inherit the font and retain visible keyboard focus.

```css
:root {
  --ink: #222831;
  --muted: #555f6c;
  --line: #d9dee5;
  --paper: #fff;
  --blue: #245ca6;
  --blue-dark: #1b4780;
  --danger: #912a35;
}

*, *::before, *::after { box-sizing: border-box; }
body {
  margin: 0;
  background: #f7f8fa;
  color: var(--ink);
  font: 14px/1.5 system-ui, sans-serif;
}

h1, h2, p { margin: 0; }
h1 { font-size: 1.5rem; line-height: 1.25; }
h2 { font-size: 1rem; line-height: 1.35; }
a { color: var(--blue-dark); }
button, input, select, textarea { font: inherit; }
:focus-visible { outline: 2px solid var(--blue); outline-offset: 2px; }

.shell { width: min(100% - 2rem, 1120px); margin-inline: auto; }
.site-header { background: var(--paper); border-bottom: 1px solid var(--line); padding-block: .8rem; font-weight: 650; }
.page { padding-block: 1.4rem; }
.page-header { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: .75rem; margin-bottom: 1rem; }
.actions { display: flex; gap: .9rem; flex-wrap: wrap; align-items: center; }

```

##### Buttons and form layouts (lines 32-80)

Style ordinary and destructive buttons differently, and share bordered panels, wrapping filters, and two-column form grids.

```css
.button, button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 34px;
  padding: .3rem .7rem;
  border: 1px solid transparent;
  border-radius: 4px;
  background: var(--blue);
  color: white;
  cursor: pointer;
  font-weight: 600;
  text-decoration: none;
}
.button:hover, button:hover { background: var(--blue-dark); }
.danger { color: var(--danger); background: var(--paper); border-color: #d6b4b8; }
.danger:hover { background: #fff0f2; }
.small { min-height: 30px; padding: .2rem .55rem; }
button:disabled { opacity: .6; cursor: wait; }
.schedule-nav { gap: .5rem; }
.schedule-nav .button, .schedule-nav button { background: var(--paper); color: var(--blue-dark); border-color: #b9c2ce; }
.schedule-nav .button:hover, .schedule-nav button:hover { background: #eef4fc; }
.schedule-nav .button[aria-current="page"] { background: var(--blue); color: white; border-color: var(--blue); }

.panel, .message {
  background: var(--paper);
  border: 1px solid var(--line);
  border-radius: 4px;
}
.panel { min-width: 0; }
.unassigned-panel { margin-top: 1rem; }
.profile-panel { margin-bottom: 1rem; }
.pad { padding: .9rem; }
.panel-heading { padding: .6rem .9rem; border-bottom: 1px solid var(--line); }
.panel-toolbar { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: .75rem; }
.filters { display: flex; flex-wrap: wrap; align-items: end; gap: .7rem; margin-bottom: 1rem; }
.filters label { min-width: 9rem; }
.date-picker { display: grid; gap: .25rem; min-width: 0; }
.date-picker-controls { display: flex; align-items: center; gap: .3rem; }
.date-picker-controls input { width: auto; }
.date-picker-controls button { min-width: 36px; min-height: 36px; background: var(--paper); color: var(--ink); border-color: #b9c2ce; }
.date-picker-controls button:hover { background: #f0f2f5; }
.filter-bar { padding: .85rem; border-bottom: 1px solid var(--line); margin-bottom: 0; }
.availability-filters { min-width: 0; margin-bottom: 0; }
.stack { display: grid; gap: 1rem; }
.forms { display: grid; grid-template-columns: 1fr 1fr; align-items: start; gap: 1rem; }
.form-grid { display: grid; grid-template-columns: 1fr 1fr; gap: .85rem; }
.full { grid-column: 1 / -1; }

```

##### Native inputs and checkbox groups (lines 81-119)

Style inputs and compact job forms. Give grouped checkboxes a natural width and size rather than treating them as full-width text inputs.

```css
label { display: grid; min-width: 0; gap: .25rem; font-weight: 600; }
input, select, textarea {
  min-width: 0;
  width: 100%;
  min-height: 36px;
  padding: .3rem .5rem;
  border: 1px solid #b9c2ce;
  border-radius: 4px;
  background: var(--paper);
  color: var(--ink);
  font-size: 1em;
  font-weight: 400;
}
textarea { min-height: 72px; resize: vertical; }
.field-note, .muted { color: var(--muted); }
.order-facts { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 10rem), 1fr)); gap: .65rem; margin: 0; }
.order-facts dt { color: var(--muted); font-size: .88rem; }
.order-facts dd { margin: .15rem 0 0; overflow-wrap: anywhere; }
.technician-report { border: 1px solid var(--line); border-radius: .45rem; padding: .75rem; overflow-wrap: anywhere; }
.report-notes { white-space: pre-wrap; }
.compact-form { display: grid; gap: .65rem; min-width: 10rem; }
.compact-form button { justify-self: start; }
.choices { min-width: 0; border: 1px solid var(--line); border-radius: 4px; }
.choices label { display: flex; align-items: center; gap: .45rem; padding-block: .15rem; font-weight: 400; }
.choices input[type="checkbox"] { flex: none; width: 1rem; height: 1rem; min-height: 0; }
.skill-requirement { display: flex; flex-wrap: wrap; align-items: center; gap: 0 .7rem; }
.skill-requirement input[type="number"] { width: 5rem; }
.primary-order-filters { margin-bottom: 0; }
.technician-filter { margin-top: .75rem; max-width: 40rem; border-top: 1px solid var(--line); }
.technician-filter summary { cursor: pointer; padding: .55rem .25rem; font-weight: 600; }
.technician-filter-panel { display: grid; gap: .55rem; padding-bottom: .25rem; }
.technician-filter-panel p { margin: 0; }
.technician-filter-list { max-height: min(15rem, 40vh); overflow-y: auto; margin: 0; }
.technician-option { display: flex; align-items: center; gap: .45rem; overflow-wrap: anywhere; }
.technician-option input[type="checkbox"] { flex: none; width: 1.2rem; height: 1.2rem; min-height: 0; }
.candidate + .candidate { border-top: 1px solid var(--line); margin-top: .4rem; padding-top: .4rem; }
.candidate > .field-note { padding-left: 1.3rem; }
.candidate ul { padding-left: 1.1rem; margin: .25rem 0; }

```

##### Tables and messages (lines 120-152)

Use scroll wrappers without changing table semantics. Render readable status badges and visually distinct errors.

```css
.table-scroll { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; text-align: left; }
th, td { padding: .55rem .85rem; vertical-align: top; }
thead { background: #eef1f5; border-bottom: 1px solid var(--line); }
thead th { font-weight: 600; white-space: nowrap; }
tbody tr + tr { border-top: 1px solid var(--line); }
tbody tr:hover { background: #f9fafb; }
tbody th { font-weight: 600; }
.job-list { display: grid; gap: .55rem; }
.job-item { min-width: 10rem; }
.job-title { font-weight: 600; }
.inline { display: flex; align-items: center; flex-wrap: wrap; gap: .4rem; }
.time { white-space: nowrap; font-variant-numeric: tabular-nums; }
.badge {
  display: inline-block;
  padding: .05rem .32rem;
  border-radius: 3px;
  background: #edf0f3;
  color: #465160;
  font-size: .75rem;
  font-weight: 600;
  white-space: nowrap;
}
.badge[data-status="ASSIGNED"] { background: #e1edff; color: #22528a; }
.badge[data-status="IN_PROGRESS"] { background: #fff0d1; color: #794918; }
.badge[data-status="COMPLETED"] { background: #def3e7; color: #20604a; }
.badge[data-status="CANCELLED"] { background: #fce7eb; color: #8c3245; }
.badge[data-status="REMOVED"] { background: #edf0f3; color: #465160; }
.badge[data-status="EXPIRED"] { background: #fce7eb; color: #8c3245; }
.badge[data-status="INCOMPLETE"] { background: #ffe9d8; color: #823a15; }
.message { padding: .6rem .8rem; margin-bottom: .85rem; color: var(--muted); }
.message.error { color: var(--danger); background: #fff0f2; border-color: #edcad0; }

```

##### Login and narrow screens (lines 153-186)

Constrain the login form. On narrow screens, stack form columns and table rows without removing their accessible headers. Use labels, full-width text inputs, and 44-pixel touch targets.

```css
.login-page { padding-block: clamp(1.5rem, 6vw, 3.5rem); }
.login-panel { max-width: 360px; margin-inline: auto; padding: 1.25rem; }
.login-panel form { margin-top: 1rem; }
.login-panel button { justify-self: start; }
.login-panel .message { margin: 1rem 0 0; }

@media (max-width: 700px) {
  .shell { width: calc(100% - 1.25rem); }
  .page { padding-block: 1rem; }
  .page-header { align-items: flex-start; }
  .forms, .form-grid { grid-template-columns: minmax(0, 1fr); }
  .filters label { flex: 1 1 8rem; min-width: 0; }
  button, .button, .small, .touch-link, .page nav a, input, select, .choices label, .technician-option, summary { min-height: 44px; }
  .date-picker-controls button { min-width: 44px; min-height: 44px; }
  .page nav a, .touch-link { display: inline-flex; align-items: center; }
  input, select, textarea { font-size: 16px; max-width: 100%; }
  .choices input[type="checkbox"] { width: 1.2rem; height: 1.2rem; flex-shrink: 0; }
  summary { padding-block: .65rem; }
  .responsive-table, .responsive-table tbody, .responsive-table tbody tr,
  .responsive-table tbody th, .responsive-table td { display: block; }
  .responsive-table thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  .responsive-table tbody tr { padding: .65rem .85rem; overflow-wrap: anywhere; }
  .responsive-table tbody th { padding: .2rem 0 .45rem; font-size: 1.05rem; }
  .responsive-table td { padding: .25rem 0; }
  .responsive-table td:empty { padding: 0; }
  .responsive-table td[data-label]::before {
    content: attr(data-label) / "";
    display: block;
    color: var(--muted);
    font-size: .78rem;
    font-weight: 600;
  }
  .job-item, .compact-form { min-width: 0; }
}
```

### Integration test suite

#### Annotated: `test/board-status.test.mjs`

##### Test the status rules (lines 1-28)

Verify that expiry starts at the exact planned end, does not replace recorded outcomes, and does not inherit a teammate’s start.

```javascript
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bookingStatus } from '../web/board-status.mjs';

const plannedEnd = '2026-01-15T11:00:00Z';
const scheduledEnd = Date.parse(plannedEnd);
const actualStart = '2026-01-15T10:05:00Z';
const assigned = { workOrder: { status: 'ASSIGNED' }, plannedEnd };
const active = { ...assigned, workOrder: { status: 'IN_PROGRESS' }, actualStart };

test('a booking expires at its planned end if the technician has not closed it', () => {
  assert.equal(bookingStatus(assigned, scheduledEnd - 1), 'ASSIGNED');
  assert.equal(bookingStatus(active, scheduledEnd - 1), 'IN_PROGRESS');
  assert.equal(bookingStatus(assigned, scheduledEnd), 'EXPIRED');
  assert.equal(bookingStatus(active, scheduledEnd), 'EXPIRED');
});

test('incomplete, completed and cancelled outcomes take precedence over expiry', () => {
  const afterEnd = scheduledEnd + 60_000;
  const closed = { ...active, actualEnd: '2026-01-15T10:55:00Z' };
  assert.equal(bookingStatus(closed, afterEnd), 'COMPLETED');
  assert.equal(bookingStatus({ ...closed, incompleteReason: 'Missing part' }, afterEnd), 'INCOMPLETE');
  assert.equal(bookingStatus({ ...assigned, workOrder: { status: 'CANCELLED' } }, afterEnd), 'CANCELLED');
});

test('a pending technician does not inherit a teammate’s active status', () => {
  assert.equal(bookingStatus({ ...active, actualStart: null }, scheduledEnd - 1), 'ASSIGNED');
});
```

#### Annotated: `test/order-list.test.mjs`

##### Test sorting, filters and derived statuses (lines 1-42)

Check date ordering, optional numeric priority ordering, combined filters, and preservation of removal.

```javascript
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { filterOrders, orderStatus } from '../web/order-list.mjs';

const orders = [
  { id: 'c', createdAt: '2026-01-26T00:00:01.000Z', priority: 8, displayStatus: 'PLANNED', availability: 'partial' },
  { id: 'a', createdAt: null, priority: 2, displayStatus: 'REMOVED' },
  { id: 'b', createdAt: '2026-01-15T01:23:45.000Z', priority: 1, displayStatus: 'PLANNED', availability: 'full' },
];
const ids = (filters) => filterOrders(orders, filters).map(({ id }) => id);

test('order list defaults to added order and changes sort only when selected', () => {
  assert.deepEqual(ids({}), ['a', 'b', 'c']);
  assert.deepEqual(ids({ sort: 'newest' }), ['c', 'b', 'a']);
  assert.deepEqual(ids({ sort: 'priority-high' }), ['c', 'a', 'b']);
  assert.deepEqual(ids({ sort: 'priority-low' }), ['b', 'a', 'c']);
});

test('date, numeric priority, status and availability filters can be combined', () => {
  assert.deepEqual(ids({ added: '2026-01-26', priority: '8', status: 'PLANNED', availability: 'partial' }), ['c']);
  assert.deepEqual(ids({ added: '2026-01-15', availability: 'partial' }), []);
  assert.deepEqual(ids({ status: 'REMOVED' }), ['a']);
});

test('scheduled date is independent of date added; technician selections match any teammate', () => {
  const booked = (id, date, technicians) => ({ id, createdAt: '2026-01-01', displayStatus: 'COMPLETED',
    assignments: technicians.map((technicianId) => ({ technicianId, plannedStart: `${date}T11:00:00Z` })) });
  const all = [booked('a', '2026-01-15', ['alex']), booked('b', '2026-01-15', ['blair', 'casey']),
    booked('c', '2026-01-16', ['blair']), booked('d', '2026-01-15', ['casey']), ...orders.slice(0, 1)];
  const matched = (filters) => filterOrders(all, filters).map(({ id }) => id);
  assert.deepEqual(matched({ scheduled: '2026-01-15', technicians: ['alex', 'blair'] }), ['a', 'b']);
  assert.deepEqual(matched({ technicians: ['blair'] }), ['b', 'c']);
  assert.deepEqual(matched({ scheduled: '2026-01-15', added: '2026-01-15' }), []);
});

test('order status preserves removal and identifies incomplete or overdue team work', () => {
  const open = { status: 'IN_PROGRESS', assignments: [{ plannedEnd: '2026-01-15T11:00:00Z' }] };
  const now = Date.parse('2026-01-15T12:00:00Z');
  assert.equal(orderStatus(open, now), 'EXPIRED');
  assert.equal(orderStatus({ ...open, assignments: [{ ...open.assignments[0], incompleteReason: 'Missing part' }] }, now), 'INCOMPLETE');
  assert.equal(orderStatus({ status: 'REMOVED', assignments: [] }, now), 'REMOVED');
});
```

#### Annotated: `test/schedule.test.cjs`

##### Dependencies and isolated schema name (lines 1–16)

Use Node’s test runner and generate a unique PostgreSQL schema name for each run. Import the actual Nest application and Prisma Client.

```javascript
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { dirname, join } = require('node:path');
const { after, before, test } = require('node:test');
const { NestFactory } = require('@nestjs/core');
const { Prisma, PrismaClient } = require('@prisma/client');
const { AppModule } = require('../dist/main');

const date = '2026-01-15';
const time = (hhmm) => `${date}T${hhmm}:00Z`;
const schemaName = `schedule_test_${randomUUID().replaceAll('-', '')}`;
const schema = Prisma.raw(`"${schemaName}"`);
let app, admin, db, base, schemaCreated;
const tokens = {};

```

##### HTTP and job helpers (lines 17–51)

Send actual route requests with the selected role token and parse response JSON before asserting status. Fixtures use the normal create and assign routes.

```javascript
async function post(path, body, username = 'dispatcher') {
  return request('POST', path, body, username);
}

function request(method, path, body, username = 'dispatcher') {
  return fetch(`${base}${path}`, {
    method,
    headers: {
      ...(body !== undefined && { 'Content-Type': 'application/json' }),
      ...(tokens[username] && { Authorization: `Bearer ${tokens[username]}` }),
    },
    body: JSON.stringify(body),
  });
}

async function expectStatus(response, status) {
  const body = await response.json();
  assert.equal(response.status, status, JSON.stringify(body));
  return body;
}

function assign(id, start, end, technicianId = 'tech-1', username = 'dispatcher') {
  return post(`/work-orders/${id}/assign`, {
    technicianId, plannedStart: time(start), plannedEnd: time(end),
  }, username);
}

async function create(summary) {
  const workOrder = await expectStatus(await post('/work-orders', {
    summary, customerRef: summary, requiredSkillId: 'electrical', priority: 1,
    address: '10 Main Street', expectedMinutes: 60,
  }), 201);
  return workOrder.id;
}

```

##### Setup and cleanup (lines 52–90)

Migrate and seed the temporary schema, start an HTTP server on an available port, and sign in as the test roles. Close connections and drop only this test run’s schema.

```javascript
before(async () => {
  if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL in .env before running the tests');
  const url = new URL(process.env.DATABASE_URL);
  admin = new PrismaClient();
  try {
    await admin.$connect();
  } catch (cause) {
    throw new Error('Cannot connect to PostgreSQL. Start the database with docker compose up -d db.', { cause });
  }
  await admin.$executeRaw`CREATE SCHEMA ${schema}`;
  schemaCreated = true;
  url.searchParams.set('schema', schemaName);
  process.env.DATABASE_URL = url.href;
  process.env.JWT_SECRET = 'local-integration-tests';

  const cli = join(dirname(require.resolve('prisma/package.json')), require('prisma/package.json').bin.prisma);
  execFileSync(process.execPath, [cli, 'migrate', 'deploy'], { stdio: 'inherit' });
  execFileSync(process.execPath, ['prisma/seed.cjs'], { stdio: 'inherit' });

  app = await NestFactory.create(AppModule, { logger: ['error'], abortOnError: false });
  db = app.get(PrismaClient);
  await app.listen(0, '127.0.0.1');
  base = await app.getUrl();
  for (const username of ['dispatcher', 'technician', 'manager']) {
    const response = await post('/auth/login', { username, password: 'demo1234' }, username);
    tokens[username] = (await expectStatus(response, 200)).accessToken;
  }
});

after(async () => {
  try {
    await app?.close();
    await db?.$disconnect();
    if (schemaCreated) await admin.$executeRaw`DROP SCHEMA ${schema} CASCADE`;
  } finally {
    await admin?.$disconnect();
  }
});

```

##### Scheduling validation and concurrent booking (lines 91–143)

Test exact boundaries, overlaps, shifts and skills. The concurrent case checks one success and one conflict, and confirms that only the winner wrote assignments and an event.

```javascript
test('11:00 boundary passes', async () => {
  const before = await orderSnapshot('boundary');
  assert.equal(before.status, 'PLANNED');
  assert.equal(before.assignments.length, 0);
  const order = await expectStatus(await assign('boundary', '11:00', '12:00'), 201);
  assert.equal(order.status, 'ASSIGNED');
  const after = await orderSnapshot('boundary');
  assert.equal(after.status, 'ASSIGNED');
  assert.equal(after.assignments[0].plannedStart.toISOString(), new Date(time('11:00')).toISOString());
  assert.deepEqual(after.events.map(({ action }) => action), ['ASSIGN']);
});

test('10:30 overlap fails', async () => {
  const before = await orderSnapshot('conflict');
  await expectStatus(await assign('conflict', '10:30', '11:30'), 409);
  assert.deepEqual(await orderSnapshot('conflict'), before);
});

test('after-shift slot fails', async () => {
  const before = await orderSnapshot('after-shift');
  const error = await expectStatus(await assign('after-shift', '17:30', '18:30'), 400);
  assert.match(error.message, /outside the shift/);
  assert.deepEqual(await orderSnapshot('after-shift'), before);
});

test('wrong skill fails in an otherwise free slot', async () => {
  const id = await create('Wrong skill');
  const before = await orderSnapshot(id);
  const query = new URLSearchParams({ skill: 'electrical', start: time('13:00'), end: time('14:00') });
  const eligible = await expectStatus(await request('GET', `/technicians?${query}`), 200);
  assert.deepEqual(eligible.map((row) => row.id), ['tech-1']);
  const error = await expectStatus(await assign(id, '13:00', '14:00', 'tech-2'), 400);
  assert.match(error.message, /required skill/);
  assert.deepEqual(await orderSnapshot(id), before);
});

test('exactly one of two parallel assignments wins', async () => {
  const ids = [await create('Race A'), await create('Race B')];
  const before = new Map(await Promise.all(ids.map(async (id) => [id, await orderSnapshot(id)])));
  const responses = await Promise.all(ids.map((id) => assign(id, '13:00', '14:00')));
  assert.deepEqual(responses.map((response) => response.status).sort(), [201, 409]);
  await Promise.all(responses.map((response) => response.json()));
  const orders = await db.workOrder.findMany({ where: { id: { in: ids } }, include: { assignments: true, events: true } });
  const winner = orders.find((order) => order.id === ids[responses.findIndex((response) => response.status === 201)]);
  const loser = orders.find((order) => order.id !== winner.id);
  assert.equal(winner.assignments.length, 1);
  assert.equal(winner.status, 'ASSIGNED');
  assert.deepEqual(winner.events.map((event) => event.action), ['ASSIGN']);
  assert.equal(loser.assignments.length, 0);
  assert.deepEqual(loser.events, []);
  assert.deepEqual(loser, before.get(loser.id));
});

```

##### Completion validation (lines 144–162)

A technician must supply notes when completing a job.

```javascript
test('completion requires notes and positive whole minutes, and only the assigned technician can report it', async () => {
  await expectStatus(await post('/work-orders/booked/start', {}, 'technician'), 201);
  const before = await orderSnapshot('booked');
  const error = await expectStatus(await post('/work-orders/booked/complete', { actualMinutes: 25 }, 'technician'), 400);
  assert.match(error.message, /notes/);
  for (const actualMinutes of [undefined, 0, -1, 1.5, '25']) {
    const result = await expectStatus(await post('/work-orders/booked/complete', { notes: 'Test', actualMinutes }, 'technician'), 400);
    assert.match(result.message, /actualMinutes/);
  }
  tokens.blair = (await expectStatus(await post('/auth/login', { username: 'blair', password: 'demo1234' }), 200)).accessToken;
  await expectStatus(await post('/work-orders/booked/complete', { notes: 'Test', actualMinutes: 25 }, 'blair'), 403);
  await expectStatus(await request('GET', `/workload?date=${date}`, undefined, 'anonymous'), 401);
  assert.deepEqual(await orderSnapshot('booked'), before);
});

async function orderSnapshot(id) {
  return db.workOrder.findUniqueOrThrow({ where: { id }, include: { assignments: true, events: { orderBy: { id: 'asc' } } } });
}

```

##### Rejected duration, cancellation, and rescheduling (lines 163–193)

Compare persisted orders, assignments and audit events before and after rejected mutations. Verify a duration can be increased after explicitly releasing the booking.

```javascript
test('short slots and duration increases that no longer fit are rejected without a write', async () => {
  const id = await create('Duration check');
  const initial = await orderSnapshot(id);
  const rejected = await expectStatus(await assign(id, '09:00', '09:15'), 400);
  assert.match(rejected.message, /at least 60 minutes/);
  const query = new URLSearchParams({ workOrderId: id, start: time('09:00'), end: time('09:15') });
  assert.deepEqual(await expectStatus(await request('GET', `/technicians?${query}`), 200), []);
  assert.deepEqual(await orderSnapshot(id), initial);

  await expectStatus(await assign(id, '09:00', '10:00'), 201);
  const booked = await orderSnapshot(id);
  await expectStatus(await post(`/work-orders/${id}/reschedule`, { technicianId: 'tech-1', plannedStart: time('09:00'), plannedEnd: time('09:15') }), 400);
  const fields = { ...initial, requiredSkillIds: ['electrical'], expectedMinutes: 90 };
  await expectStatus(await request('PATCH', `/work-orders/${id}`, fields), 409);
  assert.deepEqual(await orderSnapshot(id), booked);
  await expectStatus(await request('PATCH', `/work-orders/${id}`, { ...fields, releaseTeam: true }), 200);
  const released = await orderSnapshot(id);
  assert.equal(released.expectedMinutes, 90);
  assert.equal(released.status, 'PLANNED');
  assert.equal(released.assignments.length, 0);
});

test('in-progress work cannot be cancelled or rescheduled and retains its actual start and audit history', async () => {
  const before = await orderSnapshot('booked');
  assert.equal(before.status, 'IN_PROGRESS');
  assert.ok(before.assignments[0].actualStart);
  await expectStatus(await post('/work-orders/booked/cancel', {}), 409);
  await expectStatus(await post('/work-orders/booked/reschedule', { technicianId: 'tech-1', plannedStart: time('10:00'), plannedEnd: time('11:00') }), 409);
  assert.deepEqual(await orderSnapshot('booked'), before);
});

```

##### Cancellation and role checks (lines 194–218)

Verify pre-start cancellation releases the slot and a manager cannot assign orders.

```javascript
test('cancelling frees the booked slot', async () => {
  const original = await create('Original');
  const replacement = await create('Replacement');
  await expectStatus(await assign(original, '15:00', '16:00'), 201);
  const freeMinutes = async () => (await expectStatus(await request('GET', `/workload?date=${date}`), 200)).technicians.find(({ id }) => id === 'tech-1').freeMinutes;
  const beforeCancel = await orderSnapshot(original);
  const beforeFree = await freeMinutes();
  const beforeReplacement = await orderSnapshot(replacement);
  await expectStatus(await assign(replacement, '15:00', '16:00'), 409);
  assert.deepEqual(await orderSnapshot(replacement), beforeReplacement);
  await expectStatus(await post(`/work-orders/${original}/cancel`, {}), 201);
  const cancelled = await orderSnapshot(original);
  assert.equal(cancelled.status, 'CANCELLED');
  assert.deepEqual(cancelled.assignments, beforeCancel.assignments);
  assert.deepEqual(cancelled.events.map(({ action }) => action), ['ASSIGN', 'CANCEL']);
  assert.equal(await freeMinutes(), beforeFree + 60);
  await expectStatus(await assign(replacement, '15:00', '16:00'), 201);
  assert.equal(await freeMinutes(), beforeFree);
});

test('manager gets 403 when trying to assign', async () => {
  const id = await create('Role check');
  await expectStatus(await assign(id, '16:00', '17:00', 'tech-1', 'manager'), 403);
});

```

##### Recurring days and closed hours (lines 219–247)

Verify Thursday and Saturday bookings, Saturday free time, and that Sunday and before-opening times are not available.

```javascript
test('recurring hours allow bookings beyond the seeded date, including Saturday', async () => {
  const id = await create('Recurring shift');
  const slot = (day, start, end) => ({ technicianId: 'tech-1', plannedStart: `${day}T${start}:00Z`, plannedEnd: `${day}T${end}:00Z` });
  await expectStatus(await post(`/work-orders/${id}/assign`, slot('2026-12-24', '10:20', '11:20')), 201);
  await expectStatus(await post(`/work-orders/${id}/reschedule`, slot('2026-12-26', '16:00', '17:00')), 201);
  const headers = { Authorization: `Bearer ${tokens.dispatcher}` };
  const board = await expectStatus(await fetch(`${base}/workload?date=2026-12-26`, { headers }), 200);
  assert.equal(board.technicians.length, 4);
  assert.ok(board.technicians.every((row) => row.shiftMinutes === 480));
  assert.equal(board.technicians.find((row) => row.id === 'tech-1').freeMinutes, 420);
  const available = await expectStatus(await fetch(`${base}/technicians?skill=electrical&start=2026-12-26T09:00:00Z&end=2026-12-26T10:00:00Z`, { headers }), 200);
  assert.deepEqual(available.map((row) => row.id), ['tech-1']);
});

test('Sunday and slots starting before working hours are unavailable', async () => {
  const id = await create('Outside recurring hours');
  const headers = { Authorization: `Bearer ${tokens.dispatcher}` };
  for (const [day, start, end] of [['2026-12-27', '10:00', '11:00'], ['2026-12-28', '08:59', '10:00']]) {
    const plannedStart = `${day}T${start}:00Z`;
    const plannedEnd = `${day}T${end}:00Z`;
    await expectStatus(await post(`/work-orders/${id}/assign`, { technicianId: 'tech-1', plannedStart, plannedEnd }), 400);
    const available = await expectStatus(await fetch(`${base}/technicians?start=${plannedStart}&end=${plannedEnd}`, { headers }), 200);
    assert.deepEqual(available, []);
  }
  const board = await expectStatus(await fetch(`${base}/workload?date=2026-12-27`, { headers }), 200);
  assert.equal(board.technicians.length, 4);
  assert.ok(board.technicians.every((row) => row.shiftMinutes === 0 && row.freeSlots.length === 0));
});

```

##### Dated shifts and protection of open work (lines 248–287)

Verify manager-only changes, valid hours, a Sunday override, capacity, rescheduling from the same slot, and safe restore or day off after cancellation.

```javascript
test('manager can set, inspect, close and restore a daily shift without stranding open work', async () => {
  const sunday = '2027-01-03';
  const path = `/technicians/tech-1/shifts/${sunday}`;
  const shift = { start: '10:00', end: '12:00' };
  const options = (method, body) => request(method, path, body, 'manager');
  const persisted = () => db.shift.findUnique({ where: { technicianId_date: { technicianId: 'tech-1', date: new Date(sunday) } } });
  assert.deepEqual(await expectStatus(await options('GET'), 200), { shift: null, overridden: false });
  await expectStatus(await request('PATCH', path, shift), 403);
  await expectStatus(await options('PATCH', { start: '12:00', end: '11:00' }), 400);
  assert.equal(await persisted(), null);

  const custom = await expectStatus(await options('PATCH', shift), 200);
  const saved = await persisted();
  assert.equal(custom.overridden, true);
  assert.equal(saved.start.toISOString(), `${sunday}T10:00:00.000Z`);
  const id = await create('Sunday exception');
  const slot = { technicianId: 'tech-1', plannedStart: `${sunday}T10:00:00Z`, plannedEnd: `${sunday}T11:00:00Z` };
  const query = new URLSearchParams({ workOrderId: id, start: slot.plannedStart, end: slot.plannedEnd });
  const candidates = () => request('GET', `/technicians?${query}`);
  assert.deepEqual((await expectStatus(await candidates(), 200)).map(({ id }) => id), ['tech-1']);
  await expectStatus(await post(`/work-orders/${id}/assign`, slot), 201);
  await expectStatus(await options('PATCH', { dayOff: true }), 409);
  await expectStatus(await options('DELETE'), 409);
  assert.deepEqual(await persisted(), saved);

  const { technicians } = await expectStatus(await request('GET', `/workload?date=${sunday}`), 200);
  const alex = technicians.find(({ id }) => id === 'tech-1');
  assert.equal(alex.shiftMinutes, 120);
  assert.equal(alex.freeMinutes, 60);
  assert.deepEqual(alex.jobs.map(({ workOrderId }) => workOrderId), [id]);
  assert.ok(technicians.filter(({ id }) => id !== 'tech-1').every(({ shiftMinutes }) => shiftMinutes === 0));
  assert.deepEqual((await expectStatus(await candidates(), 200)).map(({ id }) => id), ['tech-1']);
  await expectStatus(await post(`/work-orders/${id}/cancel`, {}), 201);
  await expectStatus(await options('PATCH', { dayOff: true }), 200);
  assert.equal((await persisted()).dayOff, true);
  assert.deepEqual(await expectStatus(await candidates(), 200), []);
  assert.deepEqual(await expectStatus(await options('DELETE'), 200), { shift: null, overridden: false });
  assert.equal(await persisted(), null);
});

```

##### Manager roster permissions and deactivation (lines 288–318)

Verify that duplicate names receive distinct credentials, multiple skills are saved, and deactivation blocks logins and existing tokens.

```javascript
test('manager generates distinct credentials for matching names and deactivation blocks access', async () => {
  const profile = { name: 'Riley', skillIds: ['plumbing', 'electrical'] };
  await expectStatus(await post('/technicians', profile), 403);
  const [tech, duplicate] = await Promise.all([0, 1].map(async () => expectStatus(await post('/technicians', profile, 'manager'), 201)));
  const year = new Date().getUTCFullYear();
  assert.match(tech.publicId, new RegExp(`^RI-${year}-\\d{3,}$`));
  assert.match(duplicate.publicId, new RegExp(`^RI-${year}-\\d{3,}$`));
  assert.match(tech.initialPassword, /^[A-Za-z0-9_-]{24}$/);
  assert.notEqual(duplicate.id, tech.id);
  assert.notEqual(duplicate.publicId, tech.publicId);
  assert.notEqual(duplicate.initialPassword, tech.initialPassword);
  assert.deepEqual(tech.user, { username: tech.publicId });
  assert.deepEqual(tech.skills.map(({ id }) => id).sort(), profile.skillIds.toSorted());
  const login = { username: tech.publicId, password: tech.initialPassword };
  await expectStatus(await post('/auth/login', { ...login, password: duplicate.initialPassword }), 401);
  await expectStatus(await post('/auth/login', { username: 'tech-1', password: 'demo1234' }), 200);
  const alex = await db.technician.findUniqueOrThrow({ where: { id: 'tech-1' } });
  await expectStatus(await post('/auth/login', { username: alex.publicId.toLowerCase(), password: 'demo1234' }), 200);
  tokens.riley = (await expectStatus(await post('/auth/login', login), 200)).accessToken;
  await expectStatus(await request('DELETE', '/technicians/tech-1', undefined, 'manager'), 409);
  await expectStatus(await request('DELETE', `/technicians/${tech.id}`), 403);
  await expectStatus(await request('DELETE', `/technicians/${tech.id}`, undefined, 'manager'), 200);
  await expectStatus(await post('/auth/login', login), 401);
  await expectStatus(await request('GET', `/workload?date=${date}`, undefined, 'riley'), 401);
  const list = await expectStatus(await request('GET', '/technicians', undefined, 'manager'), 200);
  assert.ok(!list.some(({ id }) => id === tech.id));
  assert.ok(list.some(({ id }) => id === duplicate.id));
  assert.ok(list.every((item) => !('initialPassword' in item) && !('passwordHash' in item.user)));
  await expectStatus(await request('DELETE', `/technicians/${duplicate.id}`, undefined, 'manager'), 200);
});

```

##### Roster maintenance and concurrent edit checks (lines 319–394)

Verify name, skill and active-state updates against stored technician and booking records. Confirm old sessions stay revoked after reactivation and incompatible concurrent order and skill edits cannot both succeed.

```javascript
test('manager can maintain a technician without losing history, changing credentials or reviving old tokens', async () => {
  const tech = await expectStatus(await post('/technicians', { name: 'Roster test', skillIds: ['electrical'] }, 'manager'), 201);
  const path = `/technicians/${tech.id}`;
  const edit = (body, role = 'manager') => request('PATCH', path, body, role);
  const persisted = () => db.technician.findUniqueOrThrow({ where: { id: tech.id }, include: { skills: { orderBy: { id: 'asc' } }, user: true } });
  const initial = await persisted();
  await expectStatus(await request('GET', '/technicians/roster'), 403);
  await expectStatus(await edit({ name: 'Not allowed' }, 'dispatcher'), 403);
  await expectStatus(await edit({ skillIds: [] }), 400);
  await expectStatus(await edit({ skillIds: ['unknown'] }), 400);
  await expectStatus(await edit({ active: 'false' }), 400);
  assert.deepEqual(await persisted(), initial);

  const credentials = { username: tech.publicId, password: tech.initialPassword };
  tokens.rosterOld = (await expectStatus(await post('/auth/login', credentials), 200)).accessToken;
  const id = await create('Roster maintenance booking');
  await expectStatus(await assign(id, '09:00', '10:00', tech.id), 201);
  const booking = await orderSnapshot(id);
  const updated = await expectStatus(await edit({ name: '  Updated roster name  ', skillIds: ['electrical', 'hvac'] }), 200);
  assert.equal(updated.name, 'Updated roster name');
  assert.equal(updated.publicId, tech.publicId);
  assert.ok(!('initialPassword' in updated));
  const saved = await persisted();
  assert.equal(saved.name, updated.name);
  assert.deepEqual(saved.skills.map(({ id }) => id), ['electrical', 'hvac']);
  assert.deepEqual(saved.user, initial.user);
  await expectStatus(await edit({ name: 'Do not save', skillIds: ['hvac'] }), 409);
  await expectStatus(await edit({ active: false }), 409);
  assert.deepEqual(await persisted(), saved);
  assert.deepEqual(await orderSnapshot(id), booking);

  await expectStatus(await post(`/work-orders/${id}/cancel`, {}), 201);
  const cancelled = await orderSnapshot(id);
  await expectStatus(await edit({ active: false, skillIds: ['hvac'] }), 200);
  const roster = await expectStatus(await request('GET', '/technicians/roster', undefined, 'manager'), 200);
  assert.equal(roster.find(({ id }) => id === tech.id).active, false);
  assert.equal(roster.find(({ id }) => id === tech.id).user, undefined);
  const candidates = await expectStatus(await request('GET', '/technicians'), 200);
  assert.ok(!candidates.some(({ id }) => id === tech.id));
  await expectStatus(await post('/auth/login', credentials), 401);
  await expectStatus(await request('GET', `/workload?date=${date}`, undefined, 'rosterOld'), 401);
  await expectStatus(await edit({ active: true }), 200);
  await expectStatus(await request('GET', `/workload?date=${date}`, undefined, 'rosterOld'), 401);
  tokens.rosterNew = (await expectStatus(await post('/auth/login', credentials), 200)).accessToken;
  await expectStatus(await request('GET', `/workload?date=${date}`, undefined, 'rosterNew'), 200);
  const restored = await persisted();
  assert.equal(restored.active, true);
  assert.equal(restored.publicId, initial.publicId);
  assert.deepEqual(restored.skills.map(({ id }) => id), ['hvac']);
  assert.deepEqual(restored.user, initial.user);
  assert.deepEqual(await orderSnapshot(id), cancelled);
  await expectStatus(await edit({ active: false }), 200);
});

test('concurrent roster and work-order edits cannot invalidate the booked team', async () => {
  const tech = await expectStatus(await post('/technicians', { name: 'Roster race', skillIds: ['electrical', 'plumbing'] }, 'manager'), 201);
  const id = await create('Roster race');
  await expectStatus(await assign(id, '09:00', '10:00', tech.id), 201);
  const before = await orderSnapshot(id);
  const [roster, order] = await Promise.all([
    request('PATCH', `/technicians/${tech.id}`, { skillIds: ['electrical'] }, 'manager'),
    request('PATCH', `/work-orders/${id}`, { ...before, requiredSkillIds: ['electrical', 'plumbing'], skillCounts: { electrical: 1, plumbing: 1 } }),
  ]);
  const responses = await Promise.all([roster.json(), order.json()]);
  assert.deepEqual([roster.status, order.status].sort(), [200, 409], JSON.stringify(responses));
  const current = await db.workOrder.findUniqueOrThrow({ where: { id }, include: { requiredSkills: true } });
  const saved = await db.technician.findUniqueOrThrow({ where: { id: tech.id }, include: { skills: true } });
  assert.equal(saved.skills.some(({ id }) => id === 'plumbing'), order.ok);
  assert.equal(current.requiredSkills.some(({ id }) => id === 'plumbing'), order.ok);
  const after = await orderSnapshot(id);
  assert.deepEqual(after.assignments, before.assignments);
  if (!order.ok) assert.deepEqual(after, before);
  await expectStatus(await post(`/work-orders/${id}/cancel`, {}), 201);
  await expectStatus(await request('DELETE', `/technicians/${tech.id}`, undefined, 'manager'), 200);
});

```

##### Team edit, assignment and individual completion (lines 395–464)

Verify eligibility and conflicts, required incomplete reasons, reported and cumulative minutes, and only closing the order after the final teammate completes.

```javascript
test('team stores reported actual minutes and incomplete reasons; only the last completion closes the order', async () => {
  const plumber = await expectStatus(await post('/technicians', { name: 'Morgan', skillIds: ['plumbing'] }, 'manager'), 201);
  const credentials = { username: plumber.id, password: plumber.initialPassword };
  tokens[credentials.username] = (await expectStatus(await post('/auth/login', credentials), 200)).accessToken;
  const fields = { customerRef: 'TEAM-001', summary: 'Two-skill job', requiredSkillIds: ['electrical'], priority: 1,
    address: '10 Main Street', expectedMinutes: 60 };
  const { id } = await expectStatus(await post('/work-orders', fields), 201);
  const update = { ...fields, summary: 'Edited team job', requiredSkillIds: ['electrical', 'plumbing'] };
  await expectStatus(await request('PATCH', `/work-orders/${id}`, update, 'manager'), 403);
  const edited = await expectStatus(await request('PATCH', `/work-orders/${id}`, update), 200);
  assert.equal(edited.summary, update.summary);
  assert.equal(edited.requiredSkills.length, 2);

  const eligible = await expectStatus(await request('GET', `/technicians?workOrderId=${id}`), 200);
  assert.deepEqual(eligible.map((member) => member.id), ['tech-1', 'tech-2', plumber.id]);
  const plannedStart = '2026-12-29T11:00:00Z';
  const plannedEnd = '2026-12-29T12:00:00Z';
  const assignTeam = (ids) => post(`/work-orders/${id}/assign`, { technicianIds: ids, plannedStart, plannedEnd });
  await expectStatus(await assignTeam(['tech-1']), 400);
  await expectStatus(await assignTeam(['tech-1', plumber.id, 'tech-3']), 400);
  const assigned = await expectStatus(await assignTeam(['tech-1', plumber.id]), 201);
  assert.equal(assigned.assignments.length, 2);
  await expectStatus(await request('DELETE', `/technicians/${plumber.id}`, undefined, 'manager'), 409);
  await expectStatus(await request('PATCH', `/work-orders/${id}`, { ...update, requiredSkillIds: ['hvac'] }), 409);
  const replacement = await create('Blocked by team');
  await expectStatus(await post(`/work-orders/${replacement}/assign`, { technicianIds: ['tech-1'], plannedStart, plannedEnd }), 409);

  const act = (action, body = {}, user = 'technician') => post(`/work-orders/${id}/${action}`, body, user);
  const backdate = (technicianId, minutes) => db.scheduleAssignment.update({
    where: { workOrderId_technicianId: { workOrderId: id, technicianId } },
    data: { actualStart: new Date(Date.now() - (minutes - 0.5) * 60_000) },
  });
  await expectStatus(await act('incomplete', { reason: 'Not started yet' }), 409);
  await expectStatus(await act('start'), 201);
  await backdate('tech-1', 12);
  const running = await orderSnapshot(id);
  await expectStatus(await act('incomplete', { reason: '   ' }), 400);
  await expectStatus(await act('incomplete', { reason: 'Not allowed' }, 'dispatcher'), 403);
  assert.deepEqual(await orderSnapshot(id), running);
  const incomplete = await expectStatus(await act('incomplete', { reason: 'Missing replacement part' }), 201);
  assert.equal(incomplete.workOrder.status, 'IN_PROGRESS');
  assert.equal(incomplete.incompleteReason, 'Missing replacement part');
  assert.equal(incomplete.actualMinutes, 12);
  const board = await expectStatus(await request('GET', '/workload?date=2026-12-29'), 200);
  assert.equal(board.technicians.find((row) => row.id === 'tech-1').jobs.find((job) => job.workOrderId === id).incompleteReason, incomplete.incompleteReason);
  await expectStatus(await act('complete', { notes: 'Must retry first', actualMinutes: 20 }), 409);

  await expectStatus(await act('start', {}, credentials.username), 201);
  await backdate(plumber.id, 5);
  const first = await expectStatus(await act('complete', { notes: 'Plumbing tested', actualMinutes: 50 }, credentials.username), 201);
  assert.equal(first.actualMinutes, 50);
  assert.equal(first.workOrder.status, 'IN_PROGRESS');

  const retry = await expectStatus(await act('start'), 201);
  assert.equal(retry.incompleteReason, null);
  assert.equal(retry.actualMinutes, 12);
  await backdate('tech-1', 20);
  const last = await expectStatus(await act('complete', { notes: 'Electrical tested', actualMinutes: 33 }), 201);
  assert.equal(last.workOrder.status, 'COMPLETED');
  assert.equal(last.actualMinutes, 45);
  await expectStatus(await act('complete', { notes: 'Already done', actualMinutes: 33 }), 409);
  await expectStatus(await request('DELETE', `/technicians/${plumber.id}`, undefined, 'manager'), 200);
  const history = await orderSnapshot(id);
  assert.deepEqual(history.assignments.map(({ actualMinutes }) => actualMinutes).sort(), [45, 50]);
  assert.ok(history.assignments.every((member) => member.plannedStart.toISOString() === '2026-12-29T11:00:00.000Z'));
  assert.ok(history.assignments.every((member) => member.actualStart && member.actualEnd > member.actualStart && member.notes));
  assert.deepEqual(history.events.filter(({ action }) => action === 'COMPLETE').map(({ newValue }) => newValue.completionMinutes).sort(), [33, 50]);
  assert.equal(history.events.find(({ action }) => action === 'INCOMPLETE').newValue.reason, 'Missing replacement part');
});

```

##### Release the team before replanning (lines 465–478)

Explicitly release a booking while changing skills. The planned rows are removed, and the EDIT event records the old team so the change can be audited.

```javascript
test('dispatcher can release a scheduled team while changing required skills', async () => {
  const { id } = await expectStatus(await post('/work-orders', {
    customerRef: 'REPLAN', summary: 'Change skill', requiredSkillIds: ['electrical'], priority: 1, address: '10 Main Street', expectedMinutes: 60,
  }), 201);
  await expectStatus(await post(`/work-orders/${id}/assign`, { technicianIds: ['tech-1'], plannedStart: '2026-12-30T11:00:00Z', plannedEnd: '2026-12-30T12:00:00Z' }), 201);
  const edited = await expectStatus(await request('PATCH', `/work-orders/${id}`, {
    customerRef: 'REPLAN', summary: 'Change skill', requiredSkillIds: ['plumbing'], priority: 1, address: '10 Main Street', expectedMinutes: 60, releaseTeam: true,
  }), 200);
  assert.equal(edited.status, 'PLANNED');
  assert.equal(await db.scheduleAssignment.count({ where: { workOrderId: id } }), 0);
  const edit = await db.scheduleEvent.findFirst({ where: { workOrderId: id, action: 'EDIT' } });
  assert.equal(edit.oldValue.team[0].technicianId, 'tech-1');
});

```

##### List orders and compare available capacity (lines 479–502)

Verify date-added order, work-order access restrictions, and solo, team, or no suitable capacity.

```javascript
test('dispatcher lists all orders by added date and checks full or no daily availability', async () => {
  const fields = { customerRef: 'QUEUE', summary: 'Older low priority', requiredSkillIds: ['electrical'], priority: 1,
    address: 'Main Street', expectedMinutes: 60 };
  const createOrder = (data) => post('/work-orders', { ...fields, ...data }).then((response) => expectStatus(response, 201));
  const older = await createOrder({});
  const newer = await createOrder({ summary: 'Newer high priority', priority: 9, requiredSkillIds: ['electrical', 'plumbing'] });
  const unavailable = await createOrder({ summary: 'Long order', expectedMinutes: 481 });
  assert.ok(older.createdAt && newer.createdAt);
  const day = '2027-01-04';
  const workload = await expectStatus(await request('GET', `/workload?date=${day}`), 200);
  assert.ok(workload.unassigned.findIndex(({ id }) => id === older.id) < workload.unassigned.findIndex(({ id }) => id === newer.id));
  const availability = (id) => workload.unassigned.find((job) => job.id === id).availability;
  assert.equal(availability(older.id), 'full');
  assert.equal(availability(newer.id), 'full');
  assert.equal(availability(unavailable.id), 'none');
  assert.match(workload.unassigned.find(({ id }) => id === unavailable.id).reason, /long enough shared free slot/);
  assert.equal(workload.unassigned.find(({ id }) => id === unavailable.id).nextAvailableDate, null);
  await expectStatus(await request('GET', '/work-orders', undefined, 'technician'), 403);
  const orders = await expectStatus(await request('GET', '/work-orders'), 200);
  assert.ok(orders.some(({ status }) => status === 'COMPLETED'));
  assert.ok(orders.some(({ id, assignments }) => id === 'booked' && assignments[0].technician.name === 'Alex'));
  assert.ok(orders.findIndex(({ id }) => id === older.id) < orders.findIndex(({ id }) => id === newer.id));
});

```

##### Remove orders without losing history (lines 503–599)

Test removal and verify that the manager history includes current, cancelled and former bookings without exposing other technicians’ work.

```javascript
test('staffing counts require distinct workers per skill and find the first shared day', async () => {
  const primary = await db.technician.findUniqueOrThrow({ where: { id: 'tech-1' } });
  const second = await expectStatus(await post('/technicians', { name: 'Robin', skillIds: ['electrical', 'plumbing'] }, 'manager'), 201);
  const monday = '2027-02-01';
  const tuesday = '2027-02-02';
  const sunday = '2027-01-31';
  for (const [id, start, end] of [[primary.id, '09:00', '12:00'], [second.id, '12:00', '17:00']]) {
    await expectStatus(await request('PATCH', `/technicians/${id}/shifts/${monday}`, { start, end }, 'manager'), 200);
  }
  const fields = { customerRef: 'STAFF', summary: 'Two electricians and plumbing', requiredSkillIds: ['electrical', 'plumbing'],
    skillCounts: { electrical: 2, plumbing: 1 }, priority: 1, address: 'Main Street', expectedMinutes: 60 };
  await expectStatus(await post('/work-orders', { ...fields, skillCounts: { electrical: 0, plumbing: 1 } }), 400);
  await expectStatus(await post('/work-orders', { ...fields, skillCounts: { electrical: 2 } }), 400);
  const order = await expectStatus(await post('/work-orders', fields), 201);
  assert.deepEqual(order.skillCounts, fields.skillCounts);
  const opening = async (date) => {
    const data = await expectStatus(await request('GET', `/workload?date=${date}`), 200);
    const job = data.unassigned.find(({ id }) => id === order.id);
    return [job.availability, job.nextAvailableDate];
  };
  assert.deepEqual(await opening(sunday), ['none', tuesday]);
  assert.deepEqual(await opening(monday), ['partial', tuesday]);
  assert.deepEqual(await opening(tuesday), ['full', tuesday]);
  const booking = (action, technicianIds) => post(`/work-orders/${order.id}/${action}`, { technicianIds,
    plannedStart: `${tuesday}T09:00:00Z`, plannedEnd: `${tuesday}T10:00:00Z` });
  const planned = await orderSnapshot(order.id);
  await expectStatus(await booking('assign', [second.id, second.publicId]), 400);
  assert.deepEqual(await orderSnapshot(order.id), planned);
  await expectStatus(await booking('assign', [primary.publicId, second.publicId]), 201);
  const assigned = await orderSnapshot(order.id);
  await expectStatus(await booking('reschedule', [second.publicId]), 400);
  await expectStatus(await request('PATCH', `/work-orders/${order.id}`, { ...fields, skillCounts: { electrical: 3, plumbing: 1 } }), 409);
  assert.deepEqual(await orderSnapshot(order.id), assigned);
  await expectStatus(await booking('reschedule', [primary.publicId, second.publicId]), 201);
});

test('removal retains the order and audit but releases the entire unstarted team and its slot', async () => {
  const team = ['tech-1', 'tech-2'];
  const { id } = await expectStatus(await post('/work-orders', { customerRef: 'REMOVE', summary: 'Release the team',
    requiredSkillIds: ['electrical', 'plumbing'], priority: 1, address: 'Main Street', expectedMinutes: 60 }), 201);
  const day = '2027-01-05';
  const slot = { technicianIds: team, plannedStart: `${day}T10:00:00Z`, plannedEnd: `${day}T11:00:00Z` };
  await expectStatus(await post(`/work-orders/${id}/assign`, slot), 201);
  const before = await orderSnapshot(id);
  await expectStatus(await request('DELETE', `/work-orders/${id}`, undefined, 'manager'), 403);
  assert.deepEqual(await orderSnapshot(id), before);

  await expectStatus(await request('DELETE', `/work-orders/${id}`), 200);
  const after = await orderSnapshot(id);
  assert.equal(after.status, 'REMOVED');
  assert.equal(after.assignments.length, 0);
  const audit = after.events.find(({ action }) => action === 'REMOVE');
  assert.deepEqual(audit.oldValue.team.map(({ technicianId }) => technicianId).sort(), team);
  assert.equal(audit.oldValue.team[0].plannedStart, new Date(slot.plannedStart).toISOString());
  const orders = await expectStatus(await request('GET', '/work-orders'), 200);
  assert.ok(orders.some((order) => order.id === id && order.status === 'REMOVED'));
  for (const role of ['dispatcher', 'technician']) {
    const board = await expectStatus(await request('GET', `/workload?date=${day}`, undefined, role), 200);
    assert.ok(board.technicians.every((member) => member.jobs.every(({ workOrderId }) => workOrderId !== id)));
    assert.equal(board.technicians.find(({ id }) => id === 'tech-1').freeMinutes, 480);
  }
  const replacement = await create('Rebook released slot');
  await expectStatus(await post(`/work-orders/${replacement}/assign`, { ...slot, technicianIds: ['tech-1'] }), 201);
  const started = await orderSnapshot('booked');
  await expectStatus(await request('DELETE', '/work-orders/booked'), 409);
  assert.deepEqual(await orderSnapshot('booked'), started);
  const unassigned = await create('Remove before assignment');
  await expectStatus(await request('DELETE', `/work-orders/${unassigned}`), 200);
  assert.equal((await orderSnapshot(unassigned)).status, 'REMOVED');
});

test('manager work history spans dates and keeps former bookings without including unrelated work', async () => {
  const path = '/technicians/tech-1/work-history';
  await expectStatus(await request('GET', path, undefined, 'technician'), 403);
  await expectStatus(await request('GET', path), 403);
  await expectStatus(await request('GET', '/technicians/unknown/work-history', undefined, 'manager'), 404);
  const teammate = await expectStatus(await post('/technicians', { name: 'Morgan', skillIds: ['electrical'] }, 'manager'), 201);
  const moved = await create('Moved to another technician');
  const cancelled = await create('Cancelled future work');
  const removed = await create('Removed future work');
  const unrelated = await create('Booked only for Morgan');
  const slot = (date, technicianId = 'tech-1') => ({ technicianId,
    plannedStart: `${date}T09:00:00Z`, plannedEnd: `${date}T10:00:00Z` });
  await expectStatus(await post(`/work-orders/${moved}/assign`, slot('2027-02-08')), 201);
  await expectStatus(await post(`/work-orders/${moved}/reschedule`, slot('2027-02-09', teammate.id)), 201);
  await expectStatus(await post(`/work-orders/${cancelled}/assign`, slot('2027-02-10')), 201);
  await expectStatus(await post(`/work-orders/${cancelled}/cancel`, {}), 201);
  await expectStatus(await post(`/work-orders/${removed}/assign`, slot('2027-02-11')), 201);
  await expectStatus(await request('DELETE', `/work-orders/${removed}`), 200);
  await expectStatus(await post(`/work-orders/${unrelated}/assign`, slot('2027-02-11', teammate.id)), 201);
  const history = await expectStatus(await request('GET', path, undefined, 'manager'), 200);
  assert.deepEqual(history.slice(0, 3).map(({ workOrder, former, plannedStart }) => [workOrder.id, workOrder.status, former, plannedStart.slice(0, 10)]), [
    [removed, 'REMOVED', true, '2027-02-11'], [cancelled, 'CANCELLED', false, '2027-02-10'], [moved, 'ASSIGNED', true, '2027-02-08'],
  ]);
  assert.ok(history.some(({ workOrder }) => workOrder.id === 'booked'));
  assert.ok(!history.some(({ workOrder }) => workOrder.id === unrelated));
});
```

## 10. Source code appendix

Files below are copied from the project. Generated client and build files, installed dependencies, dependency lockfiles, and the local `.env` are not reproduced. Use the project’s lockfiles with `npm ci`; `.env.example` below defines the required local settings.


### Project setup

#### `.gitignore`

```text
node_modules/
.env
dist/
.next/
```

#### `.env.example`

```text
DATABASE_URL=postgresql://scheduler:scheduler@127.0.0.1:5432/scheduler?schema=public
JWT_SECRET=local-demo-only-change-this-secret
```

#### `compose.yaml`

```yaml
services:
  db:
    image: postgres:16
    environment:
      POSTGRES_USER: scheduler
      POSTGRES_PASSWORD: scheduler
      POSTGRES_DB: scheduler
    ports:
      - "127.0.0.1:5432:5432"
    volumes:
      - db-data:/var/lib/postgresql/data

volumes:
  db-data:
```

#### `package.json`

```json
{
  "name": "work-schedule",
  "private": true,
  "scripts": {
    "build": "tsc",
    "start": "node --env-file-if-exists=.env dist/main.js",
    "test": "npm run build && node --env-file-if-exists=.env --test test/schedule.test.cjs test/board-status.test.mjs test/order-list.test.mjs",
    "db:setup": "prisma migrate deploy && prisma generate && prisma db seed",
    "db:reset": "prisma migrate reset --force",
    "db:replace-demo": "node --env-file-if-exists=.env prisma/seed.cjs --replace-local-demo"
  },
  "prisma": {
    "seed": "node prisma/seed.cjs --varied"
  },
  "dependencies": {
    "@nestjs/common": "12.7.6",
    "@nestjs/core": "12.7.6",
    "@nestjs/jwt": "12.0.6",
    "@nestjs/platform-express": "12.7.6",
    "@prisma/client": "6.19.0",
    "reflect-metadata": "^0.2.2",
    "rxjs": "^7.8.2"
  },
  "devDependencies": {
    "@types/node": "^22.0.0",
    "prisma": "6.19.0",
    "typescript": "5.9.3"
  }
}
```

#### `tsconfig.json`

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "commonjs",
    "outDir": "dist",
    "strict": true,
    "experimentalDecorators": true,
    "emitDecoratorMetadata": true,
    "skipLibCheck": true
  },
  "include": ["src/**/*.ts"]
}
```

### Prisma and database

#### `prisma/schema.prisma`

```prisma
generator client {
  provider = "prisma-client-js"
}

datasource db {
  provider = "postgresql"
  url      = env("DATABASE_URL")
}

enum Role {
  DISPATCHER
  TECHNICIAN
  MANAGER
}

enum Status {
  PLANNED
  ASSIGNED
  IN_PROGRESS
  COMPLETED
  CANCELLED
  REMOVED
}

model User {
  username     String      @id
  passwordHash String
  role         Role
  technicianId String?     @unique
  technician    Technician? @relation(fields: [technicianId], references: [id])
}

model TechnicianIdCounter {
  year       Int @id
  lastNumber Int
}

model Technician {
  id          String               @id @default(cuid())
  publicId    String               @unique @default(dbgenerated())
  name        String
  active      Boolean              @default(true)
  sessionVersion Int               @default(0)
  skills      Skill[]
  shifts      Shift[]
  assignments ScheduleAssignment[]
  user        User?
}

model Skill {
  id          String       @id @default(cuid())
  name        String       @unique
  technicians Technician[]
  workOrders  WorkOrder[] @relation("RequiredSkills")
}

model Shift {
  id           String     @id @default(cuid())
  technicianId String
  technician   Technician @relation(fields: [technicianId], references: [id])
  date         DateTime   @db.Date
  start        DateTime   @db.Timestamptz(3)
  end          DateTime   @db.Timestamptz(3)
  dayOff       Boolean    @default(false)

  @@unique([technicianId, date])
}

model WorkOrder {
  id              String              @id @default(cuid())
  customerRef     String
  summary         String
  requiredSkills  Skill[]             @relation("RequiredSkills")
  skillCounts     Json                @default("{}")
  priority        Int
  address         String
  expectedMinutes Int
  status          Status              @default(PLANNED)
  version         Int                 @default(1)
  createdAt       DateTime?           @default(now()) @db.Timestamptz(3)
  assignments     ScheduleAssignment[]
  events          ScheduleEvent[]
}

model ScheduleAssignment {
  workOrderId   String
  workOrder     WorkOrder  @relation(fields: [workOrderId], references: [id])
  technicianId String
  technician    Technician @relation(fields: [technicianId], references: [id])
  plannedStart  DateTime   @db.Timestamptz(3)
  plannedEnd    DateTime   @db.Timestamptz(3)
  actualStart   DateTime?  @db.Timestamptz(3)
  actualEnd     DateTime?  @db.Timestamptz(3)
  actualMinutes Int?
  notes         String?
  incompleteReason String?

  @@id([workOrderId, technicianId])
  @@index([technicianId, plannedStart])
}

model ScheduleEvent {
  id          String    @id @default(cuid())
  workOrderId String
  workOrder   WorkOrder @relation(fields: [workOrderId], references: [id])
  action      String
  oldValue    Json?
  newValue    Json?
  createdAt   DateTime  @default(now()) @db.Timestamptz(3)
}
```

#### `prisma/migrations/migration_lock.toml`

```toml
provider = "postgresql"
```

#### `prisma/migrations/20260115000000_init/migration.sql`

```sql
CREATE TYPE "Role" AS ENUM ('DISPATCHER', 'TECHNICIAN', 'MANAGER');
CREATE TYPE "Status" AS ENUM ('PLANNED', 'ASSIGNED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED');

CREATE TABLE "User" (
    "username" TEXT NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "role" "Role" NOT NULL,
    "technicianId" TEXT,
    CONSTRAINT "User_pkey" PRIMARY KEY ("username")
);

CREATE TABLE "Technician" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    CONSTRAINT "Technician_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "Skill" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    CONSTRAINT "Skill_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "Shift" (
    "id" TEXT NOT NULL,
    "technicianId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "start" TIMESTAMPTZ(3) NOT NULL,
    "end" TIMESTAMPTZ(3) NOT NULL,
    CONSTRAINT "Shift_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "WorkOrder" (
    "id" TEXT NOT NULL,
    "customerRef" TEXT NOT NULL,
    "summary" TEXT NOT NULL,
    "requiredSkillId" TEXT NOT NULL,
    "priority" INTEGER NOT NULL,
    "address" TEXT NOT NULL,
    "expectedMinutes" INTEGER NOT NULL,
    "actualMinutes" INTEGER,
    "actualStart" TIMESTAMPTZ(3),
    "actualEnd" TIMESTAMPTZ(3),
    "notes" TEXT,
    "status" "Status" NOT NULL DEFAULT 'PLANNED',
    "version" INTEGER NOT NULL DEFAULT 1,
    CONSTRAINT "WorkOrder_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ScheduleAssignment" (
    "workOrderId" TEXT NOT NULL,
    "technicianId" TEXT NOT NULL,
    "plannedStart" TIMESTAMPTZ(3) NOT NULL,
    "plannedEnd" TIMESTAMPTZ(3) NOT NULL,
    CONSTRAINT "ScheduleAssignment_pkey" PRIMARY KEY ("workOrderId")
);

CREATE TABLE "ScheduleEvent" (
    "id" TEXT NOT NULL,
    "workOrderId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "oldValue" JSONB,
    "newValue" JSONB,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ScheduleEvent_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "_SkillToTechnician" (
    "A" TEXT NOT NULL,
    "B" TEXT NOT NULL,
    CONSTRAINT "_SkillToTechnician_AB_pkey" PRIMARY KEY ("A", "B")
);

CREATE UNIQUE INDEX "User_technicianId_key" ON "User"("technicianId");
CREATE UNIQUE INDEX "Skill_name_key" ON "Skill"("name");
CREATE INDEX "Shift_technicianId_date_idx" ON "Shift"("technicianId", "date");
CREATE INDEX "ScheduleAssignment_technicianId_plannedStart_idx" ON "ScheduleAssignment"("technicianId", "plannedStart");
CREATE INDEX "_SkillToTechnician_B_index" ON "_SkillToTechnician"("B");

ALTER TABLE "User" ADD CONSTRAINT "User_technicianId_fkey" FOREIGN KEY ("technicianId") REFERENCES "Technician"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Shift" ADD CONSTRAINT "Shift_technicianId_fkey" FOREIGN KEY ("technicianId") REFERENCES "Technician"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "WorkOrder" ADD CONSTRAINT "WorkOrder_requiredSkillId_fkey" FOREIGN KEY ("requiredSkillId") REFERENCES "Skill"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ScheduleAssignment" ADD CONSTRAINT "ScheduleAssignment_workOrderId_fkey" FOREIGN KEY ("workOrderId") REFERENCES "WorkOrder"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ScheduleAssignment" ADD CONSTRAINT "ScheduleAssignment_technicianId_fkey" FOREIGN KEY ("technicianId") REFERENCES "Technician"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ScheduleEvent" ADD CONSTRAINT "ScheduleEvent_workOrderId_fkey" FOREIGN KEY ("workOrderId") REFERENCES "WorkOrder"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "_SkillToTechnician" ADD CONSTRAINT "_SkillToTechnician_A_fkey" FOREIGN KEY ("A") REFERENCES "Skill"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "_SkillToTechnician" ADD CONSTRAINT "_SkillToTechnician_B_fkey" FOREIGN KEY ("B") REFERENCES "Technician"("id") ON DELETE CASCADE ON UPDATE CASCADE;
```

#### `prisma/migrations/20261231000000_team_assignments/migration.sql`

```sql
BEGIN;

CREATE TABLE "_RequiredSkills" (
    "A" TEXT NOT NULL REFERENCES "Skill"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "B" TEXT NOT NULL REFERENCES "WorkOrder"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "_RequiredSkills_AB_pkey" PRIMARY KEY ("A", "B")
);
CREATE INDEX "_RequiredSkills_B_index" ON "_RequiredSkills"("B");
INSERT INTO "_RequiredSkills" ("A", "B") SELECT "requiredSkillId", "id" FROM "WorkOrder";

ALTER TABLE "ScheduleAssignment"
    DROP CONSTRAINT "ScheduleAssignment_pkey",
    ADD CONSTRAINT "ScheduleAssignment_pkey" PRIMARY KEY ("workOrderId", "technicianId"),
    ADD COLUMN "actualStart" TIMESTAMPTZ(3),
    ADD COLUMN "actualEnd" TIMESTAMPTZ(3),
    ADD COLUMN "actualMinutes" INTEGER,
    ADD COLUMN "notes" TEXT;

UPDATE "ScheduleAssignment" AS a
SET "actualStart" = w."actualStart", "actualEnd" = w."actualEnd",
    "actualMinutes" = w."actualMinutes", "notes" = w."notes"
FROM "WorkOrder" AS w WHERE a."workOrderId" = w."id";

ALTER TABLE "WorkOrder"
    DROP COLUMN "requiredSkillId",
    DROP COLUMN "actualStart",
    DROP COLUMN "actualEnd",
    DROP COLUMN "actualMinutes",
    DROP COLUMN "notes";

COMMIT;
```

#### `prisma/migrations/20261231010000_daily_shifts/migration.sql`

```sql
BEGIN;

ALTER TABLE "Shift" ADD COLUMN "dayOff" BOOLEAN NOT NULL DEFAULT false;
CREATE UNIQUE INDEX "Shift_technicianId_date_key" ON "Shift"("technicianId", "date");
DROP INDEX "Shift_technicianId_date_idx";

COMMIT;
```

#### `prisma/migrations/20261231020000_technician_incomplete/migration.sql`

```sql
ALTER TABLE "ScheduleAssignment" ADD COLUMN "incompleteReason" TEXT;
```

#### `prisma/migrations/20261231030000_order_created_at/migration.sql`

```sql
BEGIN;

-- Existing orders do not have a reliable creation timestamp. Leave those dates unknown.
ALTER TABLE "WorkOrder" ADD COLUMN "createdAt" TIMESTAMPTZ(3);
ALTER TABLE "WorkOrder" ALTER COLUMN "createdAt" SET DEFAULT CURRENT_TIMESTAMP;
ALTER TYPE "Status" ADD VALUE 'REMOVED';

COMMIT;
```

#### `prisma/migrations/20261231040000_staffing_and_technician_ids/migration.sql`

```sql
ALTER TABLE "WorkOrder" ADD COLUMN "skillCounts" JSONB NOT NULL DEFAULT '{}';
ALTER TABLE "Technician" ADD COLUMN "publicId" TEXT;

CREATE TABLE "TechnicianIdCounter" (
  "year" INTEGER PRIMARY KEY,
  "lastNumber" INTEGER NOT NULL
);

CREATE FUNCTION next_technician_public_id(technician_name TEXT) RETURNS TEXT
LANGUAGE plpgsql AS $$
DECLARE
  issued_year INTEGER := EXTRACT(YEAR FROM CURRENT_TIMESTAMP AT TIME ZONE 'UTC');
  serial_number INTEGER;
  prefix TEXT := rpad(left(regexp_replace(upper(normalize(technician_name, NFKD)), '[^A-Z]', '', 'g'), 2), 2, 'X');
BEGIN
  INSERT INTO "TechnicianIdCounter" ("year", "lastNumber") VALUES (issued_year, 1)
  ON CONFLICT ("year") DO UPDATE SET "lastNumber" = "TechnicianIdCounter"."lastNumber" + 1
  RETURNING "lastNumber" INTO serial_number;
  RETURN prefix || '-' || issued_year || '-' || lpad(serial_number::text, greatest(3, length(serial_number::text)), '0');
END;
$$;

DO $$
DECLARE tech RECORD;
BEGIN
  FOR tech IN SELECT "id", "name" FROM "Technician" ORDER BY "id" LOOP
    UPDATE "Technician" SET "publicId" = next_technician_public_id(tech."name") WHERE "id" = tech."id";
  END LOOP;
END;
$$;

CREATE FUNCTION set_technician_public_id() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."publicId" IS NULL THEN
    NEW."publicId" := next_technician_public_id(NEW."name");
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "Technician_publicId_insert" BEFORE INSERT ON "Technician" FOR EACH ROW EXECUTE FUNCTION set_technician_public_id();
ALTER TABLE "Technician" ALTER COLUMN "publicId" SET NOT NULL;
CREATE UNIQUE INDEX "Technician_publicId_key" ON "Technician"("publicId");
```

#### `prisma/migrations/20270101000000_technician_session_version/migration.sql`

```sql
ALTER TABLE "Technician" ADD COLUMN "sessionVersion" INTEGER NOT NULL DEFAULT 0;
```

#### `prisma/seed.cjs`

```javascript
const { randomBytes, scryptSync } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();
const date = '2026-01-15';
const time = (hhmm) => new Date(`${date}T${hhmm}:00Z`);
const replace = process.argv.includes('--replace-local-demo');
const varied = replace || process.argv.includes('--varied');

function workday(offset) {
  const day = new Date();
  const direction = Math.sign(offset);
  for (let remaining = Math.abs(offset); remaining;) {
    day.setUTCDate(day.getUTCDate() + direction);
    if (day.getUTCDay() !== 0) remaining--;
  }
  return day.toISOString().slice(0, 10);
}

async function seedVariety(tx) {
  const past = workday(-1), earlier = workday(-2), next = workday(1), later = workday(2);
  const fixtures = [
    // Key, summary, skills, priority, estimate, status, date, slot, assignment reports.
    ['panel', 'Replace workshop panel', ['electrical'], 3, 60, 'COMPLETED', earlier, '09:00', '10:00', [
      ['tech-1', '09:02', '09:47', 45, 'Replaced the breaker and tested both circuits.']]],
    ['pump', 'Repair pump and control circuit', ['electrical', 'plumbing'], 4, 90, 'COMPLETED', past, '13:00', '14:30', [
      ['tech-1', '13:01', '14:08', 67, 'Rewired the control relay and tested the interlock.'],
      ['tech-2', '13:00', '14:15', 75, 'Replaced the pump seal; no leaks on test.']]],
    ['filter', 'Replace air intake filter', ['hvac'], 2, 45, 'ASSIGNED', past, '10:00', '10:45', [['tech-3']]],
    ['switch', 'Trace warehouse switch outage', ['networking'], 5, 60, 'IN_PROGRESS', past, '14:00', '15:00', [['tech-4', '14:04']]],
    ['valve', 'Inspect loading bay shutoff valve', ['plumbing'], 3, 60, 'IN_PROGRESS', earlier, '11:00', '12:00', [
      ['tech-2', '11:05', '11:24', 19, null, 'Replacement valve did not match the fitting.']]],
    ['sensor', 'Fit cold room temperature sensor', ['hvac'], 4, 60, 'ASSIGNED', next, '09:30', '10:30', [['tech-3']]],
    ['wifi', 'Survey office Wi-Fi coverage', ['networking'], 2, 90, 'ASSIGNED', later, '14:00', '15:30', [['tech-4']]],
    ['meter', 'Inspect electrical meter cabinet', ['electrical'], 2, 60, 'CANCELLED', next, '15:00', '16:00', [['tech-1']]],
    ['drain', 'Check kitchen drain', ['plumbing'], 1, 30, 'PLANNED', past],
    ['rebuild', 'Full plant rewiring', ['electrical'], 5, 510, 'PLANNED', earlier],
  ];
  for (const [key, summary, skills, priority, expectedMinutes, status, day, start, end, reports = []] of fixtures) {
    const at = (clock) => new Date(`${day}T${clock}:00Z`);
    const events = [];
    const assignments = reports.map(([technicianId, began, finished, actualMinutes, notes, incompleteReason]) => {
      if (began) events.push({ action: 'START', createdAt: at(began), newValue: { technicianId } });
      if (finished) events.push({ action: incompleteReason ? 'INCOMPLETE' : 'COMPLETE', createdAt: at(finished), newValue: {
        technicianId, actualMinutes, ...(incompleteReason ? { reason: incompleteReason } : { completionMinutes: actualMinutes }),
      } });
      return { technicianId, plannedStart: at(start), plannedEnd: at(end), actualStart: began ? at(began) : null,
        actualEnd: finished ? at(finished) : null, actualMinutes, notes, incompleteReason };
    });
    const createdAt = at('07:00');
    if (assignments.length) events.unshift({ action: 'ASSIGN', createdAt: at('07:10'), newValue: {
      technicianIds: reports.map(([id]) => id), plannedStart: at(start).toISOString(), plannedEnd: at(end).toISOString(),
    } });
    if (status === 'CANCELLED') events.push({ action: 'CANCEL', createdAt: at('07:30'), newValue: { status } });
    const id = `demo-${key}`;
    await tx.workOrder.upsert({ where: { id }, update: {}, create: {
      id, customerRef: `DEMO-${key.toUpperCase()}`, summary, address: `${priority * 10} Example Avenue`, priority,
      expectedMinutes, status, version: 1 + events.length,
      createdAt: day > past ? new Date(`${past}T07:00:00Z`) : createdAt,
      requiredSkills: { connect: skills.map((id) => ({ id })) }, assignments: { create: assignments }, events: { create: events },
    } });
  }
  return { earlier, past, next, later };
}

async function seed() {
  if (replace) {
    const url = new URL(process.env.DATABASE_URL);
    if (url.hostname !== '127.0.0.1' || url.port !== '5432' || url.pathname !== '/scheduler' || url.searchParams.get('schema') !== 'public') {
      throw new Error('Replacement is restricted to the local scheduler/public demo database.');
    }
  }
  const dates = await prisma.$transaction(async (tx) => {
    if (replace) {
      await tx.scheduleEvent.deleteMany();
      await tx.scheduleAssignment.deleteMany();
      await tx.workOrder.deleteMany();
      await tx.user.deleteMany();
      await tx.shift.deleteMany();
      await tx.technician.deleteMany();
      await tx.skill.deleteMany();
    }
    for (const [id, name, skill] of [
      ['tech-1', 'Alex', 'Electrical'],
      ['tech-2', 'Blair', 'Plumbing'],
      ['tech-3', 'Casey', 'HVAC'],
      ['tech-4', 'Drew', 'Networking'],
    ]) {
      await tx.technician.upsert({
        where: { id },
        update: {},
        create: {
          id,
          name,
          skills: { create: { id: skill.toLowerCase(), name: skill } },
          shifts: { create: { date: time('00:00'), start: time('09:00'), end: time('17:00') } },
        },
      });
    }

    for (const [username, role, technicianId] of [
      ['dispatcher', 'DISPATCHER', null],
      ['technician', 'TECHNICIAN', 'tech-1'],
      ['blair', 'TECHNICIAN', 'tech-2'],
      ['casey', 'TECHNICIAN', 'tech-3'],
      ['drew', 'TECHNICIAN', 'tech-4'],
      ['manager', 'MANAGER', null],
    ]) {
      if (technicianId && await tx.user.findUnique({ where: { technicianId } })) continue;
      const salt = randomBytes(16).toString('hex');
      const passwordHash = `${salt}:${scryptSync('demo1234', salt, 64).toString('hex')}`;
      await tx.user.upsert({
        where: { username },
        update: {},
        create: { username, role, technicianId, passwordHash },
      });
    }

    for (const [id, summary] of [
      ['booked', 'Existing electrical job'],
      ['conflict', '10:30 conflict request'],
      ['boundary', '11:00 boundary request'],
      ['after-shift', '17:30 after-shift request'],
    ]) {
      const booked = id === 'booked';
      await tx.workOrder.upsert({
        where: { id },
        update: {},
        create: {
          id,
          customerRef: id.toUpperCase(),
          summary,
          requiredSkills: { connect: { id: 'electrical' } },
          priority: 1,
          address: '10 Main Street',
          expectedMinutes: 60,
          status: booked ? 'ASSIGNED' : 'PLANNED',
          ...(booked && {
            assignments: {
              create: { technicianId: 'tech-1', plannedStart: time('10:00'), plannedEnd: time('11:00') },
            },
            events: {
              create: {
                action: 'ASSIGN',
                newValue: {
                  technicianId: 'tech-1',
                  plannedStart: time('10:00').toISOString(),
                  plannedEnd: time('11:00').toISOString(),
                },
              },
            },
          }),
        },
      });
    }
    return varied ? seedVariety(tx) : null;
  });
  if (dates) console.log(`Demo schedule dates (UTC): ${Object.values(dates).join(', ')}. SE-04 baseline: ${date}.`);
}

seed().catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
```

### NestJS API

#### `src/main.ts`

```typescript
import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { PrismaClient } from '@prisma/client';
import { AuthController, AuthGuard } from './auth';
import { ScheduleController } from './schedule';

@Module({
  imports: [JwtModule.registerAsync({
    useFactory: () => {
      const secret = process.env.JWT_SECRET;
      if (!secret) throw new Error('Set JWT_SECRET in .env');
      return { secret, signOptions: { expiresIn: '8h' }, verifyOptions: { algorithms: ['HS256'] } };
    },
  })],
  controllers: [AuthController, ScheduleController],
  providers: [AuthGuard, { provide: PrismaClient, useFactory: () => new PrismaClient() }],
})
export class AppModule {}

async function main() {
  const app = await NestFactory.create(AppModule);
  await app.listen(3001, '127.0.0.1');
}

if (require.main === module) void main();
```

#### `src/auth.ts`

```typescript
import {
  Body, CanActivate, Controller, ExecutionContext, ForbiddenException, HttpCode,
  Injectable, Post, SetMetadata, UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { PrismaClient, Role } from '@prisma/client';
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

export type AuthUser = { sub: string; role: Role; technicianId: string | null; sessionVersion?: number };
export const Roles = (...roles: Role[]) => SetMetadata('roles', roles);

export function hashPassword(password: string) {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${scryptSync(password, salt, 64).toString('hex')}`;
}

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(private readonly jwt: JwtService, private readonly reflector: Reflector, private readonly db: PrismaClient) {}

  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<{
      headers: { authorization?: string };
      user?: AuthUser;
    }>();
    const token = /^Bearer (\S+)$/i.exec(request.headers.authorization ?? '')?.[1];
    if (!token) throw new UnauthorizedException();

    let user: AuthUser;
    try {
      user = await this.jwt.verifyAsync<AuthUser>(token);
    } catch {
      throw new UnauthorizedException();
    }

    const roles = this.reflector.get<Role[]>('roles', context.getHandler());
    if (!roles?.includes(user.role)) throw new ForbiddenException();
    if (user.role === 'TECHNICIAN') {
      const technician = user.technicianId && await this.db.technician.findUnique({
        where: { id: user.technicianId }, select: { active: true, sessionVersion: true },
      });
      if (!technician || !technician.active || technician.sessionVersion !== user.sessionVersion) {
        throw new UnauthorizedException();
      }
    }
    request.user = user;
    return true;
  }
}

@Controller('auth')
export class AuthController {
  constructor(private readonly db: PrismaClient, private readonly jwt: JwtService) {}

  @Post('login')
  @HttpCode(200)
  async login(@Body() body: { username?: unknown; password?: unknown } | undefined) {
    const { username, password } = body ?? {};
    if (typeof username !== 'string' || typeof password !== 'string') {
      throw new UnauthorizedException('Invalid credentials');
    }

    const login = username.trim();
    const user = await this.db.user.findUnique({ where: { username: login }, include: { technician: true } }) ??
      await this.db.user.findUnique({ where: { technicianId: login }, include: { technician: true } }) ??
      await this.db.user.findFirst({ where: { technician: { publicId: login.toUpperCase() } }, include: { technician: true } });
    if (!user || (user.role === 'TECHNICIAN' && !user.technician?.active)) throw new UnauthorizedException('Invalid credentials');

    const [salt, hash] = user.passwordHash.split(':');
    const expected = Buffer.from(hash, 'hex');
    if (!timingSafeEqual(scryptSync(password, salt, expected.length), expected)) {
      throw new UnauthorizedException('Invalid credentials');
    }

    const payload: AuthUser = { sub: user.username, role: user.role, technicianId: user.technicianId,
      ...(user.role === 'TECHNICIAN' && { sessionVersion: user.technician?.sessionVersion }) };
    return { accessToken: await this.jwt.signAsync(payload), role: user.role };
  }
}
```

#### `src/schedule.ts`

```typescript
import {
  BadRequestException, Body, ConflictException, Controller, ForbiddenException,
  Delete, Get, Header, NotFoundException, Param, Patch, Post, Query, Req, UseGuards,
} from '@nestjs/common';
import { Prisma, PrismaClient, ScheduleAssignment, Status } from '@prisma/client';
import { AuthGuard, AuthUser, hashPassword, Roles } from './auth';
import { randomBytes } from 'node:crypto';

function text(value: unknown, field: string) {
  if (typeof value !== 'string' || !value.trim()) throw new BadRequestException(`${field} is required`);
  return value.trim();
}

function integer(value: unknown, field: string, min = -2147483648) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > 2147483647) {
    throw new BadRequestException(`${field} must be ${min === 1 ? 'a positive' : 'an'} integer`);
  }
  return value;
}

function ids(value: unknown, field: string) {
  if (!Array.isArray(value) || !value.length) throw new BadRequestException(`Select at least one ${field}`);
  return [...new Set(value.map((id) => text(id, field)))];
}

function day(value: unknown) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new BadRequestException('Use a date in YYYY-MM-DD format');
  }
  const date = new Date(`${value}T00:00:00Z`);
  if (!Number.isFinite(+date) || date.toISOString().slice(0, 10) !== value) {
    throw new BadRequestException('Invalid date');
  }
  return date;
}

function slot(start: unknown, end: unknown) {
  function parse(value: unknown) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
      throw new BadRequestException('Use ISO timestamps with a time zone for start and end');
    }
    day(value.slice(0, 10));
    const parsed = new Date(value);
    if (!Number.isFinite(+parsed)) throw new BadRequestException('Invalid timestamp');
    return parsed;
  }
  const plannedStart = parse(start);
  const plannedEnd = parse(end);
  if (plannedStart >= plannedEnd) throw new BadRequestException('Start must be before end');
  return { plannedStart, plannedEnd };
}

function overlap(start: Date, end: Date) {
  return { plannedStart: { lt: end }, plannedEnd: { gt: start } };
}

const hourMs = 3_600_000;
const dayMs = 24 * hourMs;
const minuteMs = 60_000;

function midnightUtc(date: Date) {
  return new Date(new Date(date).setUTCHours(0, 0, 0, 0));
}

type ShiftWindow = { start: Date; end: Date };

function workingShift(date: Date, override?: ShiftWindow & { dayOff: boolean }) {
  if (override) return override.dayOff ? null : { start: override.start, end: override.end };
  if (date.getUTCDay() === 0) return null;
  const midnight = +midnightUtc(date);
  return { start: new Date(midnight + 9 * hourMs), end: new Date(midnight + 17 * hourMs) };
}

function containsSlot(shift: ShiftWindow | null, start: Date, end: Date) {
  return shift !== null && shift.start <= start && end <= shift.end;
}

function shiftTime(date: Date, value: unknown) {
  if (typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) {
    throw new BadRequestException('Use HH:MM UTC for shift times');
  }
  return new Date(`${date.toISOString().slice(0, 10)}T${value}:00Z`);
}

function assignmentValue(assignment: Pick<ScheduleAssignment, 'technicianId' | 'plannedStart' | 'plannedEnd'>) {
  const { technicianId, plannedStart, plannedEnd } = assignment;
  return { technicianId, plannedStart: plannedStart.toISOString(), plannedEnd: plannedEnd.toISOString() };
}

type TeamMember = { skills: { id: string }[] };
type Requirements = { requiredSkills: { id: string }[]; skillCounts: Prisma.JsonValue };

function requirements(order: Requirements) {
  const counts = order.skillCounts as Record<string, number>;
  return order.requiredSkills.map(({ id }) => ({ id, count: Object.hasOwn(counts, id) ? counts[id] : 1 }));
}

function coversSkills(order: Requirements, team: TeamMember[]) {
  return requirements(order).every(({ id, count }) =>
    team.filter((tech) => tech.skills.some((skill) => skill.id === id)).length >= count);
}

function contributes(order: Requirements, tech: TeamMember) {
  return tech.skills.some(({ id }) => order.requiredSkills.some((skill) => skill.id === id));
}

function skillCounts(value: unknown, ids: string[]) {
  if (value === undefined) return Object.fromEntries(ids.map((id) => [id, 1]));
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new BadRequestException('skillCounts must map each required skill to its technician count');
  }
  const counts = value as Record<string, unknown>;
  if (Object.keys(counts).length !== ids.length || ids.some((id) => !Object.hasOwn(counts, id))) {
    throw new BadRequestException('Enter a technician count for each required skill');
  }
  return Object.fromEntries(ids.map((id) => [id, integer(counts[id], `Technicians needed for ${id}`, 1)]));
}

const searchDays = 30;

function freeTime(date: Date, shift: ShiftWindow | null, jobs: { plannedStart: Date; plannedEnd: Date }[]) {
  const freeSlots: ShiftWindow[] = [];
  if (!shift) return freeSlots;
  const end = Math.min(+date + dayMs, +shift.end);
  let cursor = Math.max(+date, +shift.start);
  for (const job of jobs) {
    if (+job.plannedEnd <= cursor) continue;
    if (+job.plannedStart >= end) break;
    if (+job.plannedStart > cursor) freeSlots.push({ start: new Date(cursor), end: job.plannedStart });
    cursor = Math.min(end, +job.plannedEnd);
  }
  if (cursor < end) freeSlots.push({ start: new Date(cursor), end: new Date(end) });
  return freeSlots;
}

function dailyAvailability(order: Requirements & { expectedMinutes: number }, roster: (TeamMember & { freeSlots: ShiftWindow[] })[]) {
  const duration = order.expectedMinutes * minuteMs;
  const candidates = roster.filter((tech) => contributes(order, tech)).map((tech) => ({
    ...tech, freeSlots: tech.freeSlots.filter(({ start, end }) => +end - +start >= duration),
  })).filter((tech) => tech.freeSlots.length > 0);
  if (!candidates.length) return 'none';
  // If a whole team fits, its first possible start is a free-interval start for one member.
  for (const tech of candidates) for (const { start } of tech.freeSlots) {
    const available = candidates.filter((member) => member.freeSlots.some((slot) => slot.start <= start && +slot.end >= +start + duration));
    if (coversSkills(order, available)) return 'full';
  }
  return 'partial';
}

async function lockedOrder(tx: Prisma.TransactionClient, id: string) {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "WorkOrder" WHERE "id" = ${id} FOR UPDATE`;
  if (!rows.length) throw new NotFoundException('Work order not found');
  return tx.workOrder.findUniqueOrThrow({ where: { id }, include: { assignments: true, requiredSkills: true } });
}

async function lockTechnicians(tx: Prisma.TransactionClient, ids: string[]) {
  if (!ids.length) return;
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Technician"
    WHERE "id" IN (${Prisma.join(ids)}) ORDER BY "id" FOR UPDATE`;
  if (rows.length !== ids.length) throw new NotFoundException('Technician not found');
}

@Controller()
@UseGuards(AuthGuard)
export class ScheduleController {
  constructor(private readonly db: PrismaClient) {}

  @Get('skills')
  @Roles('DISPATCHER', 'MANAGER')
  skills() {
    return this.db.skill.findMany({ orderBy: { name: 'asc' } });
  }

  private async requiredSkills(db: Prisma.TransactionClient, value: unknown) {
    const skillIds = ids(value, 'skill');
    const skills = await db.skill.findMany({ where: { id: { in: skillIds } } });
    if (skills.length !== skillIds.length) throw new BadRequestException('Unknown skill');
    return skills;
  }

  @Get('technicians')
  @Roles('DISPATCHER', 'MANAGER')
  async technicians(@Query('skill') skill?: string, @Query('start') start?: string, @Query('end') end?: string,
    @Query('workOrderId') workOrderId?: string) {
    if (skill !== undefined && typeof skill !== 'string') throw new BadRequestException('Use a single skill');
    if (workOrderId !== undefined && typeof workOrderId !== 'string') throw new BadRequestException('Use a single work order');
    const window = start !== undefined || end !== undefined ? slot(start, end) : undefined;
    const order = workOrderId ? await this.db.workOrder.findUnique({ where: { id: workOrderId }, include: { requiredSkills: true } }) : null;
    if (workOrderId && !order) throw new NotFoundException('Work order not found');
    if (window && order && +window.plannedEnd - +window.plannedStart < order.expectedMinutes * minuteMs) return [];
    const date = window ? midnightUtc(window.plannedStart) : undefined;
    const candidates = await this.db.technician.findMany({
      where: {
        active: true,
        AND: [
          ...(skill ? [{ skills: { some: { OR: [{ id: skill }, { name: { equals: skill, mode: 'insensitive' as const } }] } } }] : []),
          ...(order ? [{ skills: { some: { id: { in: order.requiredSkills.map(({ id }) => id) } } } }] : []),
        ],
        ...(window && {
          assignments: { none: {
            ...overlap(window.plannedStart, window.plannedEnd), workOrder: { status: { not: 'CANCELLED' } },
            ...(workOrderId && { workOrderId: { not: workOrderId } }),
          } },
        }),
      },
      include: { skills: true, user: { select: { username: true } }, shifts: date ? { where: { date } } : false },
      orderBy: { name: 'asc' },
    });
    return candidates.filter(({ shifts }) => !window || containsSlot(workingShift(date!, shifts[0]), window.plannedStart, window.plannedEnd))
      .map(({ shifts, ...tech }) => tech);
  }

  @Get('technicians/roster')
  @Roles('MANAGER')
  roster() {
    return this.db.technician.findMany({ include: { skills: true }, orderBy: [{ name: 'asc' }, { id: 'asc' }] });
  }

  @Post('technicians')
  @Roles('MANAGER')
  @Header('Cache-Control', 'no-store')
  async addTechnician(@Body() body: Record<string, unknown> = {}) {
    const name = text(body.name, 'name');
    const skills = await this.requiredSkills(this.db, body.skillIds);
    const password = randomBytes(18).toString('base64url');
    const passwordHash = hashPassword(password);
    return this.db.$transaction(async (tx) => {
      const technician = await tx.technician.create({ data: { name, skills: { connect: skills.map(({ id }) => ({ id })) } },
        include: { skills: true } });
      const user = await tx.user.create({ data: { username: technician.publicId, technicianId: technician.id, role: 'TECHNICIAN', passwordHash },
        select: { username: true } });
      return { ...technician, user, initialPassword: password };
    });
  }

  @Delete('technicians/:id')
  @Roles('MANAGER')
  deactivateTechnician(@Param('id') id: string) {
    return this.changeTechnician(id, { active: false });
  }

  @Patch('technicians/:id')
  @Roles('MANAGER')
  editTechnician(@Param('id') id: string, @Body() body: Record<string, unknown> = {}) {
    const { name, active, skillIds } = body;
    if (active !== undefined && typeof active !== 'boolean') throw new BadRequestException('active must be a boolean');
    if (name === undefined && active === undefined && skillIds === undefined) {
      throw new BadRequestException('Provide a name, skill list or active status');
    }
    return this.changeTechnician(id, { name: name === undefined ? undefined : text(name, 'name'), active, skillIds });
  }

  private changeTechnician(id: string, { name, active, skillIds }: { name?: string; active?: boolean; skillIds?: unknown }) {
    return this.db.$transaction(async (tx) => {
      await lockTechnicians(tx, [id]);
      const technician = await tx.technician.findUniqueOrThrow({ where: { id }, include: { skills: true } });
      const skills = skillIds === undefined ? undefined : await this.requiredSkills(tx, skillIds);
      const lostSkills = skills ? technician.skills.filter(({ id }) => !skills.some((skill) => skill.id === id)).map(({ id }) => id) : [];
      const deactivating = active === false && technician.active;
      if (deactivating || lostSkills.length) {
        const open = await tx.scheduleAssignment.findFirst({ where: { technicianId: id, workOrder: {
          status: { in: ['ASSIGNED', 'IN_PROGRESS'] },
          ...(!deactivating && { requiredSkills: { some: { id: { in: lostSkills } } } }),
        } } });
        if (open) throw new ConflictException(deactivating
          ? 'Reassign, cancel, or finish this technician’s open work before deactivating them'
          : 'Cannot remove a skill required by this technician’s open work. Reassign, cancel, or finish it first.');
      }
      return tx.technician.update({ where: { id }, data: { name, active,
        ...(skills && { skills: { set: skills.map(({ id }) => ({ id })) } }),
        ...(deactivating && { sessionVersion: { increment: 1 } }),
      }, include: { skills: true } });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  }

  @Get('technicians/:id/work-history')
  @Roles('MANAGER')
  async technicianWorkHistory(@Param('id') id: string) {
    const tech = await this.db.technician.findUnique({ where: { id }, select: { id: true } });
    if (!tech) throw new NotFoundException('Technician not found');
    const previousTeam: Prisma.ScheduleEventWhereInput = { OR: [
      { action: 'RESCHEDULE', oldValue: { array_contains: [{ technicianId: id }] } },
      { action: { in: ['EDIT', 'REMOVE'] }, oldValue: { path: ['team'], array_contains: [{ technicianId: id }] } },
    ] };
    const orders = await this.db.workOrder.findMany({
      where: { OR: [{ assignments: { some: { technicianId: id } } }, { events: { some: previousTeam } }] },
      select: { id: true, summary: true, customerRef: true, status: true,
        assignments: { where: { technicianId: id }, select: { plannedStart: true, plannedEnd: true, actualStart: true,
          actualEnd: true, actualMinutes: true, incompleteReason: true } },
        events: { where: previousTeam, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 1, select: { oldValue: true } },
      },
    });
    return orders.flatMap(({ assignments, events, ...workOrder }) => {
      if (assignments[0]) return [{ ...assignments[0], workOrder, former: false }];
      const prior = events[0]?.oldValue;
      const team = Array.isArray(prior) ? prior : prior && typeof prior === 'object' ? prior.team : null;
      const booking = Array.isArray(team) ? team.find((member): member is { technicianId: string; plannedStart: string; plannedEnd: string } =>
        member !== null && typeof member === 'object' && !Array.isArray(member) && member.technicianId === id &&
        typeof member.plannedStart === 'string' && typeof member.plannedEnd === 'string') : undefined;
      return booking ? [{ workOrder, former: true, plannedStart: new Date(booking.plannedStart), plannedEnd: new Date(booking.plannedEnd),
        actualStart: null, actualEnd: null, actualMinutes: null, incompleteReason: null }] : [];
    }).sort((a, b) => +b.plannedStart - +a.plannedStart || a.workOrder.id.localeCompare(b.workOrder.id));
  }

  @Get('technicians/:id/shifts/:date')
  @Roles('MANAGER')
  async dailyShift(@Param('id') id: string, @Param('date') value: string) {
    const date = day(value);
    const tech = await this.db.technician.findFirst({ where: { id, active: true }, include: { shifts: { where: { date } } } });
    if (!tech) throw new NotFoundException('Active technician not found');
    const override = tech.shifts[0];
    return { shift: workingShift(date, override), overridden: !!override };
  }

  @Patch('technicians/:id/shifts/:date')
  @Roles('MANAGER')
  setDailyShift(@Param('id') id: string, @Param('date') value: string, @Body() body: Record<string, unknown> = {}) {
    const date = day(value);
    const dayOff = body.dayOff === true;
    const start = dayOff ? date : shiftTime(date, body.start);
    const end = dayOff ? date : shiftTime(date, body.end);
    if (!dayOff && start >= end) throw new BadRequestException('Shift start must be before end');
    return this.changeDailyShift(id, date, { dayOff, start, end });
  }

  @Delete('technicians/:id/shifts/:date')
  @Roles('MANAGER')
  resetDailyShift(@Param('id') id: string, @Param('date') value: string) {
    return this.changeDailyShift(id, day(value));
  }

  private changeDailyShift(technicianId: string, date: Date, override?: ShiftWindow & { dayOff: boolean }) {
    return this.db.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<{ active: boolean }[]>`SELECT "active" FROM "Technician" WHERE "id" = ${technicianId} FOR UPDATE`;
      if (!rows[0]?.active) throw new NotFoundException('Active technician not found');
      const shift = workingShift(date, override);
      const open = await tx.scheduleAssignment.findMany({ where: {
        technicianId, ...overlap(date, new Date(+date + dayMs)), workOrder: { status: { in: ['ASSIGNED', 'IN_PROGRESS'] } },
      } });
      if (open.some(({ plannedStart, plannedEnd }) => !containsSlot(shift, plannedStart, plannedEnd))) {
        throw new ConflictException('Change would leave an open booking outside the shift');
      }
      if (override) {
        await tx.shift.upsert({ where: { technicianId_date: { technicianId, date } },
          create: { technicianId, date, ...override }, update: override });
      } else {
        await tx.shift.deleteMany({ where: { technicianId, date } });
      }
      return { shift, overridden: !!override };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  }

  private orderFields(body: Record<string, unknown>) {
    return {
      customerRef: text(body.customerRef, 'customerRef'), summary: text(body.summary, 'summary'),
      priority: integer(body.priority, 'priority'), address: text(body.address, 'address'),
      expectedMinutes: integer(body.expectedMinutes, 'expectedMinutes', 1),
    };
  }

  @Get('work-orders')
  @Roles('DISPATCHER')
  orders() {
    return this.db.workOrder.findMany({
      orderBy: [{ createdAt: { sort: 'asc', nulls: 'first' } }, { id: 'asc' }],
      include: { requiredSkills: true, assignments: { orderBy: { technicianId: 'asc' },
        include: { technician: { select: { name: true, publicId: true } } } } },
    });
  }

  @Post('work-orders')
  @Roles('DISPATCHER')
  async create(@Body() body: Record<string, unknown> = {}) {
    const data = this.orderFields(body);
    const skills = await this.requiredSkills(this.db, body.requiredSkillIds ?? [body.requiredSkillId]);
    return this.db.workOrder.create({
      data: { ...data, skillCounts: skillCounts(body.skillCounts, skills.map(({ id }) => id)),
        requiredSkills: { connect: skills.map(({ id }) => ({ id })) } }, include: { requiredSkills: true },
    });
  }

  @Patch('work-orders/:id')
  @Roles('DISPATCHER')
  update(@Param('id') id: string, @Body() body: Record<string, unknown> = {}) {
    const data = this.orderFields(body);
    return this.db.$transaction(async (tx) => {
      const order = await lockedOrder(tx, id);
      if (order.status !== 'PLANNED' && order.status !== 'ASSIGNED') {
        throw new ConflictException('Only planned or assigned orders can be edited');
      }
      const skills = await this.requiredSkills(tx, body.requiredSkillIds);
      const requiredSkillIds = skills.map(({ id }) => id);
      const counts = body.skillCounts === undefined
        ? Object.fromEntries(requiredSkillIds.map((id) => [id, requirements(order).find((skill) => skill.id === id)?.count ?? 1]))
        : skillCounts(body.skillCounts, requiredSkillIds);
      const required = { requiredSkills: skills, skillCounts: counts };
      const releaseTeam = order.status === 'ASSIGNED' && body.releaseTeam === true;
      if (releaseTeam) {
        await tx.scheduleAssignment.deleteMany({ where: { workOrderId: id } });
      } else if (order.status === 'ASSIGNED') {
        const teamIds = order.assignments.map(({ technicianId }) => technicianId);
        await lockTechnicians(tx, teamIds);
        const team = await tx.technician.findMany({ where: { id: { in: teamIds } }, include: { skills: true } });
        if (!coversSkills(required, team) || !team.every((tech) => contributes(required, tech))) {
          throw new ConflictException('The current team does not match these skills or staffing counts. Release the team when saving to book a new one.');
        }
        if (order.assignments.some(({ plannedStart, plannedEnd }) => +plannedEnd - +plannedStart < data.expectedMinutes * minuteMs)) {
          throw new ConflictException('The existing slot is too short. Reschedule or release the team before increasing the duration.');
        }
      }
      const oldFields = this.orderFields(order);
      return tx.workOrder.update({ where: { id }, data: {
        ...data, skillCounts: counts, requiredSkills: { set: skills.map(({ id }) => ({ id })) }, version: { increment: 1 },
        ...(releaseTeam && { status: 'PLANNED' }),
        events: { create: { action: 'EDIT', oldValue: { ...oldFields, skillCounts: order.skillCounts as Prisma.InputJsonValue, requiredSkillIds: order.requiredSkills.map(({ id }) => id),
          ...(releaseTeam && { status: order.status, team: order.assignments.map(assignmentValue) }) },
          newValue: { ...data, requiredSkillIds, skillCounts: counts, ...(releaseTeam && { status: 'PLANNED', team: [] }) } } },
      }, include: { requiredSkills: true } });
    });
  }

  @Post('work-orders/:id/assign')
  @Roles('DISPATCHER')
  assign(@Param('id') id: string, @Body() body: Record<string, unknown> = {}) {
    return this.schedule(id, body, 'ASSIGN');
  }

  @Post('work-orders/:id/reschedule')
  @Roles('DISPATCHER')
  reschedule(@Param('id') id: string, @Body() body: Record<string, unknown> = {}) {
    return this.schedule(id, body, 'RESCHEDULE');
  }

  private schedule(id: string, body: Record<string, unknown>, action: 'ASSIGN' | 'RESCHEDULE') {
    const selections = ids(body.technicianIds ?? [body.technicianId], 'technician');
    const { plannedStart, plannedEnd } = slot(body.plannedStart, body.plannedEnd);
    return this.db.$transaction(async (tx) => {
      const order = await lockedOrder(tx, id);
      if (order.status !== (action === 'ASSIGN' ? 'PLANNED' : 'ASSIGNED')) {
        throw new ConflictException(action === 'ASSIGN' ? 'Job must be planned' : 'Only assigned jobs can be rescheduled');
      }
      if (+plannedEnd - +plannedStart < order.expectedMinutes * minuteMs) {
        throw new BadRequestException(`Planned slot must be at least ${order.expectedMinutes} minutes`);
      }

      const identities = await tx.technician.findMany({ where: { OR: [{ id: { in: selections } },
        { publicId: { in: selections.map((value) => value.toUpperCase()) } }] }, select: { id: true, publicId: true } });
      if (selections.some((value) => !identities.some((tech) => value === tech.id || value.toUpperCase() === tech.publicId))) {
        throw new NotFoundException('Technician not found');
      }
      const technicianIds = identities.map(({ id }) => id);
      await lockTechnicians(tx, technicianIds);
      const date = midnightUtc(plannedStart);
      const team = await tx.technician.findMany({
        where: { id: { in: technicianIds } },
        include: { skills: true, shifts: { where: { date } } },
      });
      if (team.some((tech) => !tech.active)) throw new BadRequestException('A technician is inactive');
      if (!coversSkills(order, team) || !team.every((tech) => contributes(order, tech))) {
        throw new BadRequestException('The team must meet every required skill and staffing count; each technician must contribute a required skill');
      }
      if (team.some(({ shifts }) => !containsSlot(workingShift(date, shifts[0]), plannedStart, plannedEnd))) {
        throw new BadRequestException('Slot is outside the shift for one or more technicians');
      }
      if (await tx.scheduleAssignment.findFirst({ where: {
        technicianId: { in: technicianIds }, workOrderId: { not: id }, ...overlap(plannedStart, plannedEnd),
        workOrder: { status: { not: 'CANCELLED' } },
      } })) {
        throw new ConflictException('Slot overlaps an existing job');
      }

      const assignments = technicianIds.map((technicianId) => ({ workOrderId: id, technicianId, plannedStart, plannedEnd }));
      if (action === 'RESCHEDULE') await tx.scheduleAssignment.deleteMany({ where: { workOrderId: id } });
      await tx.scheduleAssignment.createMany({ data: assignments });
      return tx.workOrder.update({
        where: { id },
        data: {
          status: 'ASSIGNED', version: { increment: 1 },
          events: { create: {
            action, oldValue: order.assignments.length ? order.assignments.map(assignmentValue) : undefined,
            newValue: assignments.map(assignmentValue),
          } },
        },
        include: { assignments: true },
      });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  }

  @Post('work-orders/:id/cancel')
  @Roles('DISPATCHER')
  cancel(@Param('id') id: string) {
    return this.db.$transaction(async (tx) => {
      const order = await lockedOrder(tx, id);
      if (order.status !== 'PLANNED' && order.status !== 'ASSIGNED') {
        throw new ConflictException('Only planned or assigned jobs can be cancelled');
      }
      // Keep the planned slot for display, but cancelled jobs never block it.
      return tx.workOrder.update({
        where: { id },
        data: {
          status: 'CANCELLED', version: { increment: 1 },
          events: { create: { action: 'CANCEL', oldValue: { status: order.status }, newValue: { status: 'CANCELLED' } } },
        },
      });
    });
  }

  @Delete('work-orders/:id')
  @Roles('DISPATCHER')
  removeOrder(@Param('id') id: string) {
    return this.db.$transaction(async (tx) => {
      const order = await lockedOrder(tx, id);
      if (order.status !== 'PLANNED' && order.status !== 'ASSIGNED') {
        throw new ConflictException('Only planned or assigned jobs can be removed');
      }
      if (order.assignments.length) await tx.scheduleAssignment.deleteMany({ where: { workOrderId: id } });
      return tx.workOrder.update({
        where: { id },
        data: { status: 'REMOVED', version: { increment: 1 }, events: { create: {
          action: 'REMOVE', oldValue: { status: order.status, team: order.assignments.map(assignmentValue) },
          newValue: { status: 'REMOVED', team: [] },
        } } },
      });
    });
  }

  @Post('work-orders/:id/start')
  @Roles('TECHNICIAN')
  start(@Param('id') id: string, @Req() request: { user: AuthUser }) {
    return this.progress(id, request.user, 'START');
  }

  @Post('work-orders/:id/complete')
  @Roles('TECHNICIAN')
  complete(@Param('id') id: string, @Req() request: { user: AuthUser }, @Body() body: Record<string, unknown> = {}) {
    return this.progress(id, request.user, 'COMPLETE', text(body.notes, 'notes'), integer(body.actualMinutes, 'actualMinutes', 1));
  }

  @Post('work-orders/:id/incomplete')
  @Roles('TECHNICIAN')
  incomplete(@Param('id') id: string, @Req() request: { user: AuthUser }, @Body() body: Record<string, unknown> = {}) {
    return this.progress(id, request.user, 'INCOMPLETE', text(body.reason, 'reason'));
  }

  private progress(id: string, user: AuthUser, action: 'START' | 'COMPLETE' | 'INCOMPLETE', detail?: string, completionMinutes?: number) {
    return this.db.$transaction(async (tx) => {
      const order = await lockedOrder(tx, id);
      const member = order.assignments.find((assignment) => assignment.technicianId === user.technicianId);
      if (!member) throw new ForbiddenException();
      const canStart = member.actualStart === null || member.incompleteReason !== null;
      const running = member.actualStart !== null && member.actualEnd === null;
      if ((order.status !== 'ASSIGNED' && order.status !== 'IN_PROGRESS') || (action === 'START' ? !canStart : !running)) {
        throw new ConflictException('Invalid job status for this action');
      }
      const now = new Date();
      const actual = action === 'START'
        ? { actualStart: now, actualEnd: null, incompleteReason: null }
        : {
            actualEnd: now,
            actualMinutes: integer((member.actualMinutes ?? 0) + (completionMinutes ?? Math.max(1, Math.ceil((+now - +member.actualStart!) / minuteMs))), 'total actualMinutes', 1),
            ...(action === 'COMPLETE' ? { notes: detail } : { incompleteReason: detail }),
          };
      const assignment = await tx.scheduleAssignment.update({
        where: { workOrderId_technicianId: { workOrderId: id, technicianId: member.technicianId } }, data: actual,
      });
      const completed = action === 'COMPLETE' && order.assignments.every((other) =>
        other.technicianId === member.technicianId || (other.actualEnd !== null && other.incompleteReason === null));
      const status: Status = completed ? 'COMPLETED' : 'IN_PROGRESS';
      const workOrder = await tx.workOrder.update({
        where: { id },
        data: {
          status, version: { increment: 1 },
          events: { create: { action, oldValue: { status: order.status },
             newValue: { status, technicianId: member.technicianId, at: now.toISOString(),
                ...(action !== 'START' && { actualStart: member.actualStart!.toISOString(), actualMinutes: assignment.actualMinutes }),
                ...(action === 'COMPLETE' && { completionMinutes }),
               ...(action === 'INCOMPLETE' && { reason: assignment.incompleteReason }) } } },
        },
      });
      return { ...assignment, workOrder };
    });
  }

  @Get('workload')
  @Roles('DISPATCHER', 'TECHNICIAN', 'MANAGER')
  async workload(@Query('date') date: string, @Req() request: { user: AuthUser }) {
    const start = day(date);
    const end = new Date(+start + dayMs);
    const own = request.user.role === 'TECHNICIAN';
    const horizon = own ? end : new Date(+end + searchDays * dayMs);
    if (own && !request.user.technicianId) throw new ForbiddenException();
    const [technicians, unassigned] = await Promise.all([
      this.db.technician.findMany({
        where: own ? { id: request.user.technicianId!, active: true } : {
          OR: [{ active: true }, { assignments: { some: overlap(start, end) } }],
        },
        orderBy: { name: 'asc' },
        include: {
          skills: true,
          shifts: { where: { date: { gte: start, lt: horizon } } },
          assignments: {
            where: overlap(start, horizon), orderBy: { plannedStart: 'asc' },
            include: { workOrder: { include: { requiredSkills: true } } },
          },
        },
      }),
      own ? [] : this.db.workOrder.findMany({
        where: { status: 'PLANNED', assignments: { none: {} } },
        orderBy: [{ createdAt: { sort: 'asc', nulls: 'first' } }, { id: 'asc' }], include: { requiredSkills: true },
      }),
    ]);

    const roster = technicians.map(({ shifts, assignments, ...tech }) => ({
      tech, shifts: new Map(shifts.map((shift) => [+shift.date, shift])), assignments,
      busy: assignments.filter(({ workOrder }) => workOrder.status !== 'CANCELLED'),
    }));
    const rowsAt = (date: Date) => roster.map(({ tech, shifts: overrides, busy, assignments }) => {
      const override = overrides.get(+date);
      const shift = tech.active ? workingShift(date, override) : null;
      const freeSlots = freeTime(date, shift, busy);
      return { tech, override, shift, freeSlots, assignments };
    });
    const today = rowsAt(start);
    const rows = today.map(({ tech, override, shift, freeSlots, assignments }) => {
      const shifts = shift ? [{ ...shift, date: start, technicianId: tech.id, id: override?.id ?? `${tech.id}:${date}` }] : [];
      const shiftMs = shift ? +shift.end - +shift.start : 0;
      const freeMs = freeSlots.reduce((sum, free) => sum + (+free.end - +free.start), 0);
      return {
        ...tech, shifts, jobs: assignments.filter((job) => job.plannedEnd > start && job.plannedStart < end),
        freeSlots, shiftMinutes: shiftMs / minuteMs, freeMinutes: freeMs / minuteMs,
        utilisation: shiftMs ? Math.round(100 * (shiftMs - freeMs) / shiftMs) : 0,
      };
    });
    const capacity = (entries: typeof today) => entries.filter(({ tech }) => tech.active)
      .map(({ tech, freeSlots }) => ({ skills: tech.skills, freeSlots }));
    const calendar = unassigned.length ? Array.from({ length: searchDays + 1 }, (_, offset) => {
      const day = new Date(+start + offset * dayMs);
      return { date: day.toISOString().slice(0, 10), capacity: capacity(offset ? rowsAt(day) : today) };
    }) : [];

    return {
      date, technicians: rows,
      unassigned: unassigned.map((order) => {
        const availability = dailyAvailability(order, calendar[0].capacity);
        const nextAvailableDate = availability === 'full' ? date : calendar.slice(1)
          .find((entry) => dailyAvailability(order, entry.capacity) === 'full')?.date ?? null;
        const fullyStaffed = coversSkills(order, rows.filter(({ active }) => active));
        return { ...order, availability, nextAvailableDate, reason: availability === 'full' ? null : fullyStaffed ?
          'No qualified team has a long enough shared free slot' : 'Active technicians do not meet all skill and staffing requirements' };
      }),
    };
  }
}
```

### Integration tests

#### `test/board-status.test.mjs`

```javascript
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bookingStatus } from '../web/board-status.mjs';

const plannedEnd = '2026-01-15T11:00:00Z';
const scheduledEnd = Date.parse(plannedEnd);
const actualStart = '2026-01-15T10:05:00Z';
const assigned = { workOrder: { status: 'ASSIGNED' }, plannedEnd };
const active = { ...assigned, workOrder: { status: 'IN_PROGRESS' }, actualStart };

test('a booking expires at its planned end if the technician has not closed it', () => {
  assert.equal(bookingStatus(assigned, scheduledEnd - 1), 'ASSIGNED');
  assert.equal(bookingStatus(active, scheduledEnd - 1), 'IN_PROGRESS');
  assert.equal(bookingStatus(assigned, scheduledEnd), 'EXPIRED');
  assert.equal(bookingStatus(active, scheduledEnd), 'EXPIRED');
});

test('incomplete, completed and cancelled outcomes take precedence over expiry', () => {
  const afterEnd = scheduledEnd + 60_000;
  const closed = { ...active, actualEnd: '2026-01-15T10:55:00Z' };
  assert.equal(bookingStatus(closed, afterEnd), 'COMPLETED');
  assert.equal(bookingStatus({ ...closed, incompleteReason: 'Missing part' }, afterEnd), 'INCOMPLETE');
  assert.equal(bookingStatus({ ...assigned, workOrder: { status: 'CANCELLED' } }, afterEnd), 'CANCELLED');
});

test('a pending technician does not inherit a teammate’s active status', () => {
  assert.equal(bookingStatus({ ...active, actualStart: null }, scheduledEnd - 1), 'ASSIGNED');
});
```

#### `test/order-list.test.mjs`

```javascript
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { filterOrders, orderStatus } from '../web/order-list.mjs';

const orders = [
  { id: 'c', createdAt: '2026-01-26T00:00:01.000Z', priority: 8, displayStatus: 'PLANNED', availability: 'partial' },
  { id: 'a', createdAt: null, priority: 2, displayStatus: 'REMOVED' },
  { id: 'b', createdAt: '2026-01-15T01:23:45.000Z', priority: 1, displayStatus: 'PLANNED', availability: 'full' },
];
const ids = (filters) => filterOrders(orders, filters).map(({ id }) => id);

test('order list defaults to added order and changes sort only when selected', () => {
  assert.deepEqual(ids({}), ['a', 'b', 'c']);
  assert.deepEqual(ids({ sort: 'newest' }), ['c', 'b', 'a']);
  assert.deepEqual(ids({ sort: 'priority-high' }), ['c', 'a', 'b']);
  assert.deepEqual(ids({ sort: 'priority-low' }), ['b', 'a', 'c']);
});

test('date, numeric priority, status and availability filters can be combined', () => {
  assert.deepEqual(ids({ added: '2026-01-26', priority: '8', status: 'PLANNED', availability: 'partial' }), ['c']);
  assert.deepEqual(ids({ added: '2026-01-15', availability: 'partial' }), []);
  assert.deepEqual(ids({ status: 'REMOVED' }), ['a']);
});

test('scheduled date is independent of date added; technician selections match any teammate', () => {
  const booked = (id, date, technicians) => ({ id, createdAt: '2026-01-01', displayStatus: 'COMPLETED',
    assignments: technicians.map((technicianId) => ({ technicianId, plannedStart: `${date}T11:00:00Z` })) });
  const all = [booked('a', '2026-01-15', ['alex']), booked('b', '2026-01-15', ['blair', 'casey']),
    booked('c', '2026-01-16', ['blair']), booked('d', '2026-01-15', ['casey']), ...orders.slice(0, 1)];
  const matched = (filters) => filterOrders(all, filters).map(({ id }) => id);
  assert.deepEqual(matched({ scheduled: '2026-01-15', technicians: ['alex', 'blair'] }), ['a', 'b']);
  assert.deepEqual(matched({ technicians: ['blair'] }), ['b', 'c']);
  assert.deepEqual(matched({ scheduled: '2026-01-15', added: '2026-01-15' }), []);
});

test('order status preserves removal and identifies incomplete or overdue team work', () => {
  const open = { status: 'IN_PROGRESS', assignments: [{ plannedEnd: '2026-01-15T11:00:00Z' }] };
  const now = Date.parse('2026-01-15T12:00:00Z');
  assert.equal(orderStatus(open, now), 'EXPIRED');
  assert.equal(orderStatus({ ...open, assignments: [{ ...open.assignments[0], incompleteReason: 'Missing part' }] }, now), 'INCOMPLETE');
  assert.equal(orderStatus({ status: 'REMOVED', assignments: [] }, now), 'REMOVED');
});
```

#### `test/schedule.test.cjs`

```javascript
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { dirname, join } = require('node:path');
const { after, before, test } = require('node:test');
const { NestFactory } = require('@nestjs/core');
const { Prisma, PrismaClient } = require('@prisma/client');
const { AppModule } = require('../dist/main');

const date = '2026-01-15';
const time = (hhmm) => `${date}T${hhmm}:00Z`;
const schemaName = `schedule_test_${randomUUID().replaceAll('-', '')}`;
const schema = Prisma.raw(`"${schemaName}"`);
let app, admin, db, base, schemaCreated;
const tokens = {};

async function post(path, body, username = 'dispatcher') {
  return request('POST', path, body, username);
}

function request(method, path, body, username = 'dispatcher') {
  return fetch(`${base}${path}`, {
    method,
    headers: {
      ...(body !== undefined && { 'Content-Type': 'application/json' }),
      ...(tokens[username] && { Authorization: `Bearer ${tokens[username]}` }),
    },
    body: JSON.stringify(body),
  });
}

async function expectStatus(response, status) {
  const body = await response.json();
  assert.equal(response.status, status, JSON.stringify(body));
  return body;
}

function assign(id, start, end, technicianId = 'tech-1', username = 'dispatcher') {
  return post(`/work-orders/${id}/assign`, {
    technicianId, plannedStart: time(start), plannedEnd: time(end),
  }, username);
}

async function create(summary) {
  const workOrder = await expectStatus(await post('/work-orders', {
    summary, customerRef: summary, requiredSkillId: 'electrical', priority: 1,
    address: '10 Main Street', expectedMinutes: 60,
  }), 201);
  return workOrder.id;
}

before(async () => {
  if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL in .env before running the tests');
  const url = new URL(process.env.DATABASE_URL);
  admin = new PrismaClient();
  try {
    await admin.$connect();
  } catch (cause) {
    throw new Error('Cannot connect to PostgreSQL. Start the database with docker compose up -d db.', { cause });
  }
  await admin.$executeRaw`CREATE SCHEMA ${schema}`;
  schemaCreated = true;
  url.searchParams.set('schema', schemaName);
  process.env.DATABASE_URL = url.href;
  process.env.JWT_SECRET = 'local-integration-tests';

  const cli = join(dirname(require.resolve('prisma/package.json')), require('prisma/package.json').bin.prisma);
  execFileSync(process.execPath, [cli, 'migrate', 'deploy'], { stdio: 'inherit' });
  execFileSync(process.execPath, ['prisma/seed.cjs'], { stdio: 'inherit' });

  app = await NestFactory.create(AppModule, { logger: ['error'], abortOnError: false });
  db = app.get(PrismaClient);
  await app.listen(0, '127.0.0.1');
  base = await app.getUrl();
  for (const username of ['dispatcher', 'technician', 'manager']) {
    const response = await post('/auth/login', { username, password: 'demo1234' }, username);
    tokens[username] = (await expectStatus(response, 200)).accessToken;
  }
});

after(async () => {
  try {
    await app?.close();
    await db?.$disconnect();
    if (schemaCreated) await admin.$executeRaw`DROP SCHEMA ${schema} CASCADE`;
  } finally {
    await admin?.$disconnect();
  }
});

test('11:00 boundary passes', async () => {
  const before = await orderSnapshot('boundary');
  assert.equal(before.status, 'PLANNED');
  assert.equal(before.assignments.length, 0);
  const order = await expectStatus(await assign('boundary', '11:00', '12:00'), 201);
  assert.equal(order.status, 'ASSIGNED');
  const after = await orderSnapshot('boundary');
  assert.equal(after.status, 'ASSIGNED');
  assert.equal(after.assignments[0].plannedStart.toISOString(), new Date(time('11:00')).toISOString());
  assert.deepEqual(after.events.map(({ action }) => action), ['ASSIGN']);
});

test('10:30 overlap fails', async () => {
  const before = await orderSnapshot('conflict');
  await expectStatus(await assign('conflict', '10:30', '11:30'), 409);
  assert.deepEqual(await orderSnapshot('conflict'), before);
});

test('after-shift slot fails', async () => {
  const before = await orderSnapshot('after-shift');
  const error = await expectStatus(await assign('after-shift', '17:30', '18:30'), 400);
  assert.match(error.message, /outside the shift/);
  assert.deepEqual(await orderSnapshot('after-shift'), before);
});

test('wrong skill fails in an otherwise free slot', async () => {
  const id = await create('Wrong skill');
  const before = await orderSnapshot(id);
  const query = new URLSearchParams({ skill: 'electrical', start: time('13:00'), end: time('14:00') });
  const eligible = await expectStatus(await request('GET', `/technicians?${query}`), 200);
  assert.deepEqual(eligible.map((row) => row.id), ['tech-1']);
  const error = await expectStatus(await assign(id, '13:00', '14:00', 'tech-2'), 400);
  assert.match(error.message, /required skill/);
  assert.deepEqual(await orderSnapshot(id), before);
});

test('exactly one of two parallel assignments wins', async () => {
  const ids = [await create('Race A'), await create('Race B')];
  const before = new Map(await Promise.all(ids.map(async (id) => [id, await orderSnapshot(id)])));
  const responses = await Promise.all(ids.map((id) => assign(id, '13:00', '14:00')));
  assert.deepEqual(responses.map((response) => response.status).sort(), [201, 409]);
  await Promise.all(responses.map((response) => response.json()));
  const orders = await db.workOrder.findMany({ where: { id: { in: ids } }, include: { assignments: true, events: true } });
  const winner = orders.find((order) => order.id === ids[responses.findIndex((response) => response.status === 201)]);
  const loser = orders.find((order) => order.id !== winner.id);
  assert.equal(winner.assignments.length, 1);
  assert.equal(winner.status, 'ASSIGNED');
  assert.deepEqual(winner.events.map((event) => event.action), ['ASSIGN']);
  assert.equal(loser.assignments.length, 0);
  assert.deepEqual(loser.events, []);
  assert.deepEqual(loser, before.get(loser.id));
});

test('completion requires notes and positive whole minutes, and only the assigned technician can report it', async () => {
  await expectStatus(await post('/work-orders/booked/start', {}, 'technician'), 201);
  const before = await orderSnapshot('booked');
  const error = await expectStatus(await post('/work-orders/booked/complete', { actualMinutes: 25 }, 'technician'), 400);
  assert.match(error.message, /notes/);
  for (const actualMinutes of [undefined, 0, -1, 1.5, '25']) {
    const result = await expectStatus(await post('/work-orders/booked/complete', { notes: 'Test', actualMinutes }, 'technician'), 400);
    assert.match(result.message, /actualMinutes/);
  }
  tokens.blair = (await expectStatus(await post('/auth/login', { username: 'blair', password: 'demo1234' }), 200)).accessToken;
  await expectStatus(await post('/work-orders/booked/complete', { notes: 'Test', actualMinutes: 25 }, 'blair'), 403);
  await expectStatus(await request('GET', `/workload?date=${date}`, undefined, 'anonymous'), 401);
  assert.deepEqual(await orderSnapshot('booked'), before);
});

async function orderSnapshot(id) {
  return db.workOrder.findUniqueOrThrow({ where: { id }, include: { assignments: true, events: { orderBy: { id: 'asc' } } } });
}

test('short slots and duration increases that no longer fit are rejected without a write', async () => {
  const id = await create('Duration check');
  const initial = await orderSnapshot(id);
  const rejected = await expectStatus(await assign(id, '09:00', '09:15'), 400);
  assert.match(rejected.message, /at least 60 minutes/);
  const query = new URLSearchParams({ workOrderId: id, start: time('09:00'), end: time('09:15') });
  assert.deepEqual(await expectStatus(await request('GET', `/technicians?${query}`), 200), []);
  assert.deepEqual(await orderSnapshot(id), initial);

  await expectStatus(await assign(id, '09:00', '10:00'), 201);
  const booked = await orderSnapshot(id);
  await expectStatus(await post(`/work-orders/${id}/reschedule`, { technicianId: 'tech-1', plannedStart: time('09:00'), plannedEnd: time('09:15') }), 400);
  const fields = { ...initial, requiredSkillIds: ['electrical'], expectedMinutes: 90 };
  await expectStatus(await request('PATCH', `/work-orders/${id}`, fields), 409);
  assert.deepEqual(await orderSnapshot(id), booked);
  await expectStatus(await request('PATCH', `/work-orders/${id}`, { ...fields, releaseTeam: true }), 200);
  const released = await orderSnapshot(id);
  assert.equal(released.expectedMinutes, 90);
  assert.equal(released.status, 'PLANNED');
  assert.equal(released.assignments.length, 0);
});

test('in-progress work cannot be cancelled or rescheduled and retains its actual start and audit history', async () => {
  const before = await orderSnapshot('booked');
  assert.equal(before.status, 'IN_PROGRESS');
  assert.ok(before.assignments[0].actualStart);
  await expectStatus(await post('/work-orders/booked/cancel', {}), 409);
  await expectStatus(await post('/work-orders/booked/reschedule', { technicianId: 'tech-1', plannedStart: time('10:00'), plannedEnd: time('11:00') }), 409);
  assert.deepEqual(await orderSnapshot('booked'), before);
});

test('cancelling frees the booked slot', async () => {
  const original = await create('Original');
  const replacement = await create('Replacement');
  await expectStatus(await assign(original, '15:00', '16:00'), 201);
  const freeMinutes = async () => (await expectStatus(await request('GET', `/workload?date=${date}`), 200)).technicians.find(({ id }) => id === 'tech-1').freeMinutes;
  const beforeCancel = await orderSnapshot(original);
  const beforeFree = await freeMinutes();
  const beforeReplacement = await orderSnapshot(replacement);
  await expectStatus(await assign(replacement, '15:00', '16:00'), 409);
  assert.deepEqual(await orderSnapshot(replacement), beforeReplacement);
  await expectStatus(await post(`/work-orders/${original}/cancel`, {}), 201);
  const cancelled = await orderSnapshot(original);
  assert.equal(cancelled.status, 'CANCELLED');
  assert.deepEqual(cancelled.assignments, beforeCancel.assignments);
  assert.deepEqual(cancelled.events.map(({ action }) => action), ['ASSIGN', 'CANCEL']);
  assert.equal(await freeMinutes(), beforeFree + 60);
  await expectStatus(await assign(replacement, '15:00', '16:00'), 201);
  assert.equal(await freeMinutes(), beforeFree);
});

test('manager gets 403 when trying to assign', async () => {
  const id = await create('Role check');
  await expectStatus(await assign(id, '16:00', '17:00', 'tech-1', 'manager'), 403);
});

test('recurring hours allow bookings beyond the seeded date, including Saturday', async () => {
  const id = await create('Recurring shift');
  const slot = (day, start, end) => ({ technicianId: 'tech-1', plannedStart: `${day}T${start}:00Z`, plannedEnd: `${day}T${end}:00Z` });
  await expectStatus(await post(`/work-orders/${id}/assign`, slot('2026-12-24', '10:20', '11:20')), 201);
  await expectStatus(await post(`/work-orders/${id}/reschedule`, slot('2026-12-26', '16:00', '17:00')), 201);
  const headers = { Authorization: `Bearer ${tokens.dispatcher}` };
  const board = await expectStatus(await fetch(`${base}/workload?date=2026-12-26`, { headers }), 200);
  assert.equal(board.technicians.length, 4);
  assert.ok(board.technicians.every((row) => row.shiftMinutes === 480));
  assert.equal(board.technicians.find((row) => row.id === 'tech-1').freeMinutes, 420);
  const available = await expectStatus(await fetch(`${base}/technicians?skill=electrical&start=2026-12-26T09:00:00Z&end=2026-12-26T10:00:00Z`, { headers }), 200);
  assert.deepEqual(available.map((row) => row.id), ['tech-1']);
});

test('Sunday and slots starting before working hours are unavailable', async () => {
  const id = await create('Outside recurring hours');
  const headers = { Authorization: `Bearer ${tokens.dispatcher}` };
  for (const [day, start, end] of [['2026-12-27', '10:00', '11:00'], ['2026-12-28', '08:59', '10:00']]) {
    const plannedStart = `${day}T${start}:00Z`;
    const plannedEnd = `${day}T${end}:00Z`;
    await expectStatus(await post(`/work-orders/${id}/assign`, { technicianId: 'tech-1', plannedStart, plannedEnd }), 400);
    const available = await expectStatus(await fetch(`${base}/technicians?start=${plannedStart}&end=${plannedEnd}`, { headers }), 200);
    assert.deepEqual(available, []);
  }
  const board = await expectStatus(await fetch(`${base}/workload?date=2026-12-27`, { headers }), 200);
  assert.equal(board.technicians.length, 4);
  assert.ok(board.technicians.every((row) => row.shiftMinutes === 0 && row.freeSlots.length === 0));
});

test('manager can set, inspect, close and restore a daily shift without stranding open work', async () => {
  const sunday = '2027-01-03';
  const path = `/technicians/tech-1/shifts/${sunday}`;
  const shift = { start: '10:00', end: '12:00' };
  const options = (method, body) => request(method, path, body, 'manager');
  const persisted = () => db.shift.findUnique({ where: { technicianId_date: { technicianId: 'tech-1', date: new Date(sunday) } } });
  assert.deepEqual(await expectStatus(await options('GET'), 200), { shift: null, overridden: false });
  await expectStatus(await request('PATCH', path, shift), 403);
  await expectStatus(await options('PATCH', { start: '12:00', end: '11:00' }), 400);
  assert.equal(await persisted(), null);

  const custom = await expectStatus(await options('PATCH', shift), 200);
  const saved = await persisted();
  assert.equal(custom.overridden, true);
  assert.equal(saved.start.toISOString(), `${sunday}T10:00:00.000Z`);
  const id = await create('Sunday exception');
  const slot = { technicianId: 'tech-1', plannedStart: `${sunday}T10:00:00Z`, plannedEnd: `${sunday}T11:00:00Z` };
  const query = new URLSearchParams({ workOrderId: id, start: slot.plannedStart, end: slot.plannedEnd });
  const candidates = () => request('GET', `/technicians?${query}`);
  assert.deepEqual((await expectStatus(await candidates(), 200)).map(({ id }) => id), ['tech-1']);
  await expectStatus(await post(`/work-orders/${id}/assign`, slot), 201);
  await expectStatus(await options('PATCH', { dayOff: true }), 409);
  await expectStatus(await options('DELETE'), 409);
  assert.deepEqual(await persisted(), saved);

  const { technicians } = await expectStatus(await request('GET', `/workload?date=${sunday}`), 200);
  const alex = technicians.find(({ id }) => id === 'tech-1');
  assert.equal(alex.shiftMinutes, 120);
  assert.equal(alex.freeMinutes, 60);
  assert.deepEqual(alex.jobs.map(({ workOrderId }) => workOrderId), [id]);
  assert.ok(technicians.filter(({ id }) => id !== 'tech-1').every(({ shiftMinutes }) => shiftMinutes === 0));
  assert.deepEqual((await expectStatus(await candidates(), 200)).map(({ id }) => id), ['tech-1']);
  await expectStatus(await post(`/work-orders/${id}/cancel`, {}), 201);
  await expectStatus(await options('PATCH', { dayOff: true }), 200);
  assert.equal((await persisted()).dayOff, true);
  assert.deepEqual(await expectStatus(await candidates(), 200), []);
  assert.deepEqual(await expectStatus(await options('DELETE'), 200), { shift: null, overridden: false });
  assert.equal(await persisted(), null);
});

test('manager generates distinct credentials for matching names and deactivation blocks access', async () => {
  const profile = { name: 'Riley', skillIds: ['plumbing', 'electrical'] };
  await expectStatus(await post('/technicians', profile), 403);
  const [tech, duplicate] = await Promise.all([0, 1].map(async () => expectStatus(await post('/technicians', profile, 'manager'), 201)));
  const year = new Date().getUTCFullYear();
  assert.match(tech.publicId, new RegExp(`^RI-${year}-\\d{3,}$`));
  assert.match(duplicate.publicId, new RegExp(`^RI-${year}-\\d{3,}$`));
  assert.match(tech.initialPassword, /^[A-Za-z0-9_-]{24}$/);
  assert.notEqual(duplicate.id, tech.id);
  assert.notEqual(duplicate.publicId, tech.publicId);
  assert.notEqual(duplicate.initialPassword, tech.initialPassword);
  assert.deepEqual(tech.user, { username: tech.publicId });
  assert.deepEqual(tech.skills.map(({ id }) => id).sort(), profile.skillIds.toSorted());
  const login = { username: tech.publicId, password: tech.initialPassword };
  await expectStatus(await post('/auth/login', { ...login, password: duplicate.initialPassword }), 401);
  await expectStatus(await post('/auth/login', { username: 'tech-1', password: 'demo1234' }), 200);
  const alex = await db.technician.findUniqueOrThrow({ where: { id: 'tech-1' } });
  await expectStatus(await post('/auth/login', { username: alex.publicId.toLowerCase(), password: 'demo1234' }), 200);
  tokens.riley = (await expectStatus(await post('/auth/login', login), 200)).accessToken;
  await expectStatus(await request('DELETE', '/technicians/tech-1', undefined, 'manager'), 409);
  await expectStatus(await request('DELETE', `/technicians/${tech.id}`), 403);
  await expectStatus(await request('DELETE', `/technicians/${tech.id}`, undefined, 'manager'), 200);
  await expectStatus(await post('/auth/login', login), 401);
  await expectStatus(await request('GET', `/workload?date=${date}`, undefined, 'riley'), 401);
  const list = await expectStatus(await request('GET', '/technicians', undefined, 'manager'), 200);
  assert.ok(!list.some(({ id }) => id === tech.id));
  assert.ok(list.some(({ id }) => id === duplicate.id));
  assert.ok(list.every((item) => !('initialPassword' in item) && !('passwordHash' in item.user)));
  await expectStatus(await request('DELETE', `/technicians/${duplicate.id}`, undefined, 'manager'), 200);
});

test('manager can maintain a technician without losing history, changing credentials or reviving old tokens', async () => {
  const tech = await expectStatus(await post('/technicians', { name: 'Roster test', skillIds: ['electrical'] }, 'manager'), 201);
  const path = `/technicians/${tech.id}`;
  const edit = (body, role = 'manager') => request('PATCH', path, body, role);
  const persisted = () => db.technician.findUniqueOrThrow({ where: { id: tech.id }, include: { skills: { orderBy: { id: 'asc' } }, user: true } });
  const initial = await persisted();
  await expectStatus(await request('GET', '/technicians/roster'), 403);
  await expectStatus(await edit({ name: 'Not allowed' }, 'dispatcher'), 403);
  await expectStatus(await edit({ skillIds: [] }), 400);
  await expectStatus(await edit({ skillIds: ['unknown'] }), 400);
  await expectStatus(await edit({ active: 'false' }), 400);
  assert.deepEqual(await persisted(), initial);

  const credentials = { username: tech.publicId, password: tech.initialPassword };
  tokens.rosterOld = (await expectStatus(await post('/auth/login', credentials), 200)).accessToken;
  const id = await create('Roster maintenance booking');
  await expectStatus(await assign(id, '09:00', '10:00', tech.id), 201);
  const booking = await orderSnapshot(id);
  const updated = await expectStatus(await edit({ name: '  Updated roster name  ', skillIds: ['electrical', 'hvac'] }), 200);
  assert.equal(updated.name, 'Updated roster name');
  assert.equal(updated.publicId, tech.publicId);
  assert.ok(!('initialPassword' in updated));
  const saved = await persisted();
  assert.equal(saved.name, updated.name);
  assert.deepEqual(saved.skills.map(({ id }) => id), ['electrical', 'hvac']);
  assert.deepEqual(saved.user, initial.user);
  await expectStatus(await edit({ name: 'Do not save', skillIds: ['hvac'] }), 409);
  await expectStatus(await edit({ active: false }), 409);
  assert.deepEqual(await persisted(), saved);
  assert.deepEqual(await orderSnapshot(id), booking);

  await expectStatus(await post(`/work-orders/${id}/cancel`, {}), 201);
  const cancelled = await orderSnapshot(id);
  await expectStatus(await edit({ active: false, skillIds: ['hvac'] }), 200);
  const roster = await expectStatus(await request('GET', '/technicians/roster', undefined, 'manager'), 200);
  assert.equal(roster.find(({ id }) => id === tech.id).active, false);
  assert.equal(roster.find(({ id }) => id === tech.id).user, undefined);
  const candidates = await expectStatus(await request('GET', '/technicians'), 200);
  assert.ok(!candidates.some(({ id }) => id === tech.id));
  await expectStatus(await post('/auth/login', credentials), 401);
  await expectStatus(await request('GET', `/workload?date=${date}`, undefined, 'rosterOld'), 401);
  await expectStatus(await edit({ active: true }), 200);
  await expectStatus(await request('GET', `/workload?date=${date}`, undefined, 'rosterOld'), 401);
  tokens.rosterNew = (await expectStatus(await post('/auth/login', credentials), 200)).accessToken;
  await expectStatus(await request('GET', `/workload?date=${date}`, undefined, 'rosterNew'), 200);
  const restored = await persisted();
  assert.equal(restored.active, true);
  assert.equal(restored.publicId, initial.publicId);
  assert.deepEqual(restored.skills.map(({ id }) => id), ['hvac']);
  assert.deepEqual(restored.user, initial.user);
  assert.deepEqual(await orderSnapshot(id), cancelled);
  await expectStatus(await edit({ active: false }), 200);
});

test('concurrent roster and work-order edits cannot invalidate the booked team', async () => {
  const tech = await expectStatus(await post('/technicians', { name: 'Roster race', skillIds: ['electrical', 'plumbing'] }, 'manager'), 201);
  const id = await create('Roster race');
  await expectStatus(await assign(id, '09:00', '10:00', tech.id), 201);
  const before = await orderSnapshot(id);
  const [roster, order] = await Promise.all([
    request('PATCH', `/technicians/${tech.id}`, { skillIds: ['electrical'] }, 'manager'),
    request('PATCH', `/work-orders/${id}`, { ...before, requiredSkillIds: ['electrical', 'plumbing'], skillCounts: { electrical: 1, plumbing: 1 } }),
  ]);
  const responses = await Promise.all([roster.json(), order.json()]);
  assert.deepEqual([roster.status, order.status].sort(), [200, 409], JSON.stringify(responses));
  const current = await db.workOrder.findUniqueOrThrow({ where: { id }, include: { requiredSkills: true } });
  const saved = await db.technician.findUniqueOrThrow({ where: { id: tech.id }, include: { skills: true } });
  assert.equal(saved.skills.some(({ id }) => id === 'plumbing'), order.ok);
  assert.equal(current.requiredSkills.some(({ id }) => id === 'plumbing'), order.ok);
  const after = await orderSnapshot(id);
  assert.deepEqual(after.assignments, before.assignments);
  if (!order.ok) assert.deepEqual(after, before);
  await expectStatus(await post(`/work-orders/${id}/cancel`, {}), 201);
  await expectStatus(await request('DELETE', `/technicians/${tech.id}`, undefined, 'manager'), 200);
});

test('team stores reported actual minutes and incomplete reasons; only the last completion closes the order', async () => {
  const plumber = await expectStatus(await post('/technicians', { name: 'Morgan', skillIds: ['plumbing'] }, 'manager'), 201);
  const credentials = { username: plumber.id, password: plumber.initialPassword };
  tokens[credentials.username] = (await expectStatus(await post('/auth/login', credentials), 200)).accessToken;
  const fields = { customerRef: 'TEAM-001', summary: 'Two-skill job', requiredSkillIds: ['electrical'], priority: 1,
    address: '10 Main Street', expectedMinutes: 60 };
  const { id } = await expectStatus(await post('/work-orders', fields), 201);
  const update = { ...fields, summary: 'Edited team job', requiredSkillIds: ['electrical', 'plumbing'] };
  await expectStatus(await request('PATCH', `/work-orders/${id}`, update, 'manager'), 403);
  const edited = await expectStatus(await request('PATCH', `/work-orders/${id}`, update), 200);
  assert.equal(edited.summary, update.summary);
  assert.equal(edited.requiredSkills.length, 2);

  const eligible = await expectStatus(await request('GET', `/technicians?workOrderId=${id}`), 200);
  assert.deepEqual(eligible.map((member) => member.id), ['tech-1', 'tech-2', plumber.id]);
  const plannedStart = '2026-12-29T11:00:00Z';
  const plannedEnd = '2026-12-29T12:00:00Z';
  const assignTeam = (ids) => post(`/work-orders/${id}/assign`, { technicianIds: ids, plannedStart, plannedEnd });
  await expectStatus(await assignTeam(['tech-1']), 400);
  await expectStatus(await assignTeam(['tech-1', plumber.id, 'tech-3']), 400);
  const assigned = await expectStatus(await assignTeam(['tech-1', plumber.id]), 201);
  assert.equal(assigned.assignments.length, 2);
  await expectStatus(await request('DELETE', `/technicians/${plumber.id}`, undefined, 'manager'), 409);
  await expectStatus(await request('PATCH', `/work-orders/${id}`, { ...update, requiredSkillIds: ['hvac'] }), 409);
  const replacement = await create('Blocked by team');
  await expectStatus(await post(`/work-orders/${replacement}/assign`, { technicianIds: ['tech-1'], plannedStart, plannedEnd }), 409);

  const act = (action, body = {}, user = 'technician') => post(`/work-orders/${id}/${action}`, body, user);
  const backdate = (technicianId, minutes) => db.scheduleAssignment.update({
    where: { workOrderId_technicianId: { workOrderId: id, technicianId } },
    data: { actualStart: new Date(Date.now() - (minutes - 0.5) * 60_000) },
  });
  await expectStatus(await act('incomplete', { reason: 'Not started yet' }), 409);
  await expectStatus(await act('start'), 201);
  await backdate('tech-1', 12);
  const running = await orderSnapshot(id);
  await expectStatus(await act('incomplete', { reason: '   ' }), 400);
  await expectStatus(await act('incomplete', { reason: 'Not allowed' }, 'dispatcher'), 403);
  assert.deepEqual(await orderSnapshot(id), running);
  const incomplete = await expectStatus(await act('incomplete', { reason: 'Missing replacement part' }), 201);
  assert.equal(incomplete.workOrder.status, 'IN_PROGRESS');
  assert.equal(incomplete.incompleteReason, 'Missing replacement part');
  assert.equal(incomplete.actualMinutes, 12);
  const board = await expectStatus(await request('GET', '/workload?date=2026-12-29'), 200);
  assert.equal(board.technicians.find((row) => row.id === 'tech-1').jobs.find((job) => job.workOrderId === id).incompleteReason, incomplete.incompleteReason);
  await expectStatus(await act('complete', { notes: 'Must retry first', actualMinutes: 20 }), 409);

  await expectStatus(await act('start', {}, credentials.username), 201);
  await backdate(plumber.id, 5);
  const first = await expectStatus(await act('complete', { notes: 'Plumbing tested', actualMinutes: 50 }, credentials.username), 201);
  assert.equal(first.actualMinutes, 50);
  assert.equal(first.workOrder.status, 'IN_PROGRESS');

  const retry = await expectStatus(await act('start'), 201);
  assert.equal(retry.incompleteReason, null);
  assert.equal(retry.actualMinutes, 12);
  await backdate('tech-1', 20);
  const last = await expectStatus(await act('complete', { notes: 'Electrical tested', actualMinutes: 33 }), 201);
  assert.equal(last.workOrder.status, 'COMPLETED');
  assert.equal(last.actualMinutes, 45);
  await expectStatus(await act('complete', { notes: 'Already done', actualMinutes: 33 }), 409);
  await expectStatus(await request('DELETE', `/technicians/${plumber.id}`, undefined, 'manager'), 200);
  const history = await orderSnapshot(id);
  assert.deepEqual(history.assignments.map(({ actualMinutes }) => actualMinutes).sort(), [45, 50]);
  assert.ok(history.assignments.every((member) => member.plannedStart.toISOString() === '2026-12-29T11:00:00.000Z'));
  assert.ok(history.assignments.every((member) => member.actualStart && member.actualEnd > member.actualStart && member.notes));
  assert.deepEqual(history.events.filter(({ action }) => action === 'COMPLETE').map(({ newValue }) => newValue.completionMinutes).sort(), [33, 50]);
  assert.equal(history.events.find(({ action }) => action === 'INCOMPLETE').newValue.reason, 'Missing replacement part');
});

test('dispatcher can release a scheduled team while changing required skills', async () => {
  const { id } = await expectStatus(await post('/work-orders', {
    customerRef: 'REPLAN', summary: 'Change skill', requiredSkillIds: ['electrical'], priority: 1, address: '10 Main Street', expectedMinutes: 60,
  }), 201);
  await expectStatus(await post(`/work-orders/${id}/assign`, { technicianIds: ['tech-1'], plannedStart: '2026-12-30T11:00:00Z', plannedEnd: '2026-12-30T12:00:00Z' }), 201);
  const edited = await expectStatus(await request('PATCH', `/work-orders/${id}`, {
    customerRef: 'REPLAN', summary: 'Change skill', requiredSkillIds: ['plumbing'], priority: 1, address: '10 Main Street', expectedMinutes: 60, releaseTeam: true,
  }), 200);
  assert.equal(edited.status, 'PLANNED');
  assert.equal(await db.scheduleAssignment.count({ where: { workOrderId: id } }), 0);
  const edit = await db.scheduleEvent.findFirst({ where: { workOrderId: id, action: 'EDIT' } });
  assert.equal(edit.oldValue.team[0].technicianId, 'tech-1');
});

test('dispatcher lists all orders by added date and checks full or no daily availability', async () => {
  const fields = { customerRef: 'QUEUE', summary: 'Older low priority', requiredSkillIds: ['electrical'], priority: 1,
    address: 'Main Street', expectedMinutes: 60 };
  const createOrder = (data) => post('/work-orders', { ...fields, ...data }).then((response) => expectStatus(response, 201));
  const older = await createOrder({});
  const newer = await createOrder({ summary: 'Newer high priority', priority: 9, requiredSkillIds: ['electrical', 'plumbing'] });
  const unavailable = await createOrder({ summary: 'Long order', expectedMinutes: 481 });
  assert.ok(older.createdAt && newer.createdAt);
  const day = '2027-01-04';
  const workload = await expectStatus(await request('GET', `/workload?date=${day}`), 200);
  assert.ok(workload.unassigned.findIndex(({ id }) => id === older.id) < workload.unassigned.findIndex(({ id }) => id === newer.id));
  const availability = (id) => workload.unassigned.find((job) => job.id === id).availability;
  assert.equal(availability(older.id), 'full');
  assert.equal(availability(newer.id), 'full');
  assert.equal(availability(unavailable.id), 'none');
  assert.match(workload.unassigned.find(({ id }) => id === unavailable.id).reason, /long enough shared free slot/);
  assert.equal(workload.unassigned.find(({ id }) => id === unavailable.id).nextAvailableDate, null);
  await expectStatus(await request('GET', '/work-orders', undefined, 'technician'), 403);
  const orders = await expectStatus(await request('GET', '/work-orders'), 200);
  assert.ok(orders.some(({ status }) => status === 'COMPLETED'));
  assert.ok(orders.some(({ id, assignments }) => id === 'booked' && assignments[0].technician.name === 'Alex'));
  assert.ok(orders.findIndex(({ id }) => id === older.id) < orders.findIndex(({ id }) => id === newer.id));
});

test('staffing counts require distinct workers per skill and find the first shared day', async () => {
  const primary = await db.technician.findUniqueOrThrow({ where: { id: 'tech-1' } });
  const second = await expectStatus(await post('/technicians', { name: 'Robin', skillIds: ['electrical', 'plumbing'] }, 'manager'), 201);
  const monday = '2027-02-01';
  const tuesday = '2027-02-02';
  const sunday = '2027-01-31';
  for (const [id, start, end] of [[primary.id, '09:00', '12:00'], [second.id, '12:00', '17:00']]) {
    await expectStatus(await request('PATCH', `/technicians/${id}/shifts/${monday}`, { start, end }, 'manager'), 200);
  }
  const fields = { customerRef: 'STAFF', summary: 'Two electricians and plumbing', requiredSkillIds: ['electrical', 'plumbing'],
    skillCounts: { electrical: 2, plumbing: 1 }, priority: 1, address: 'Main Street', expectedMinutes: 60 };
  await expectStatus(await post('/work-orders', { ...fields, skillCounts: { electrical: 0, plumbing: 1 } }), 400);
  await expectStatus(await post('/work-orders', { ...fields, skillCounts: { electrical: 2 } }), 400);
  const order = await expectStatus(await post('/work-orders', fields), 201);
  assert.deepEqual(order.skillCounts, fields.skillCounts);
  const opening = async (date) => {
    const data = await expectStatus(await request('GET', `/workload?date=${date}`), 200);
    const job = data.unassigned.find(({ id }) => id === order.id);
    return [job.availability, job.nextAvailableDate];
  };
  assert.deepEqual(await opening(sunday), ['none', tuesday]);
  assert.deepEqual(await opening(monday), ['partial', tuesday]);
  assert.deepEqual(await opening(tuesday), ['full', tuesday]);
  const booking = (action, technicianIds) => post(`/work-orders/${order.id}/${action}`, { technicianIds,
    plannedStart: `${tuesday}T09:00:00Z`, plannedEnd: `${tuesday}T10:00:00Z` });
  const planned = await orderSnapshot(order.id);
  await expectStatus(await booking('assign', [second.id, second.publicId]), 400);
  assert.deepEqual(await orderSnapshot(order.id), planned);
  await expectStatus(await booking('assign', [primary.publicId, second.publicId]), 201);
  const assigned = await orderSnapshot(order.id);
  await expectStatus(await booking('reschedule', [second.publicId]), 400);
  await expectStatus(await request('PATCH', `/work-orders/${order.id}`, { ...fields, skillCounts: { electrical: 3, plumbing: 1 } }), 409);
  assert.deepEqual(await orderSnapshot(order.id), assigned);
  await expectStatus(await booking('reschedule', [primary.publicId, second.publicId]), 201);
});

test('removal retains the order and audit but releases the entire unstarted team and its slot', async () => {
  const team = ['tech-1', 'tech-2'];
  const { id } = await expectStatus(await post('/work-orders', { customerRef: 'REMOVE', summary: 'Release the team',
    requiredSkillIds: ['electrical', 'plumbing'], priority: 1, address: 'Main Street', expectedMinutes: 60 }), 201);
  const day = '2027-01-05';
  const slot = { technicianIds: team, plannedStart: `${day}T10:00:00Z`, plannedEnd: `${day}T11:00:00Z` };
  await expectStatus(await post(`/work-orders/${id}/assign`, slot), 201);
  const before = await orderSnapshot(id);
  await expectStatus(await request('DELETE', `/work-orders/${id}`, undefined, 'manager'), 403);
  assert.deepEqual(await orderSnapshot(id), before);

  await expectStatus(await request('DELETE', `/work-orders/${id}`), 200);
  const after = await orderSnapshot(id);
  assert.equal(after.status, 'REMOVED');
  assert.equal(after.assignments.length, 0);
  const audit = after.events.find(({ action }) => action === 'REMOVE');
  assert.deepEqual(audit.oldValue.team.map(({ technicianId }) => technicianId).sort(), team);
  assert.equal(audit.oldValue.team[0].plannedStart, new Date(slot.plannedStart).toISOString());
  const orders = await expectStatus(await request('GET', '/work-orders'), 200);
  assert.ok(orders.some((order) => order.id === id && order.status === 'REMOVED'));
  for (const role of ['dispatcher', 'technician']) {
    const board = await expectStatus(await request('GET', `/workload?date=${day}`, undefined, role), 200);
    assert.ok(board.technicians.every((member) => member.jobs.every(({ workOrderId }) => workOrderId !== id)));
    assert.equal(board.technicians.find(({ id }) => id === 'tech-1').freeMinutes, 480);
  }
  const replacement = await create('Rebook released slot');
  await expectStatus(await post(`/work-orders/${replacement}/assign`, { ...slot, technicianIds: ['tech-1'] }), 201);
  const started = await orderSnapshot('booked');
  await expectStatus(await request('DELETE', '/work-orders/booked'), 409);
  assert.deepEqual(await orderSnapshot('booked'), started);
  const unassigned = await create('Remove before assignment');
  await expectStatus(await request('DELETE', `/work-orders/${unassigned}`), 200);
  assert.equal((await orderSnapshot(unassigned)).status, 'REMOVED');
});

test('manager work history spans dates and keeps former bookings without including unrelated work', async () => {
  const path = '/technicians/tech-1/work-history';
  await expectStatus(await request('GET', path, undefined, 'technician'), 403);
  await expectStatus(await request('GET', path), 403);
  await expectStatus(await request('GET', '/technicians/unknown/work-history', undefined, 'manager'), 404);
  const teammate = await expectStatus(await post('/technicians', { name: 'Morgan', skillIds: ['electrical'] }, 'manager'), 201);
  const moved = await create('Moved to another technician');
  const cancelled = await create('Cancelled future work');
  const removed = await create('Removed future work');
  const unrelated = await create('Booked only for Morgan');
  const slot = (date, technicianId = 'tech-1') => ({ technicianId,
    plannedStart: `${date}T09:00:00Z`, plannedEnd: `${date}T10:00:00Z` });
  await expectStatus(await post(`/work-orders/${moved}/assign`, slot('2027-02-08')), 201);
  await expectStatus(await post(`/work-orders/${moved}/reschedule`, slot('2027-02-09', teammate.id)), 201);
  await expectStatus(await post(`/work-orders/${cancelled}/assign`, slot('2027-02-10')), 201);
  await expectStatus(await post(`/work-orders/${cancelled}/cancel`, {}), 201);
  await expectStatus(await post(`/work-orders/${removed}/assign`, slot('2027-02-11')), 201);
  await expectStatus(await request('DELETE', `/work-orders/${removed}`), 200);
  await expectStatus(await post(`/work-orders/${unrelated}/assign`, slot('2027-02-11', teammate.id)), 201);
  const history = await expectStatus(await request('GET', path, undefined, 'manager'), 200);
  assert.deepEqual(history.slice(0, 3).map(({ workOrder, former, plannedStart }) => [workOrder.id, workOrder.status, former, plannedStart.slice(0, 10)]), [
    [removed, 'REMOVED', true, '2027-02-11'], [cancelled, 'CANCELLED', false, '2027-02-10'], [moved, 'ASSIGNED', true, '2027-02-08'],
  ]);
  assert.ok(history.some(({ workOrder }) => workOrder.id === 'booked'));
  assert.ok(!history.some(({ workOrder }) => workOrder.id === unrelated));
});
```

### Next.js frontend

#### `web/package.json`

```json
{
  "name": "work-schedule-web",
  "private": true,
  "scripts": {
    "dev": "next dev --hostname 127.0.0.1",
    "build": "next build",
    "start": "next start --hostname 127.0.0.1"
  },
  "dependencies": {
    "next": "16.5.3",
    "react": "19.3.1",
    "react-dom": "19.3.1"
  }
}
```

#### `web/next.config.js`

```jsx
module.exports = {
  turbopack: { root: __dirname },
  async rewrites() {
    return [{ source: '/api/:path*', destination: 'http://127.0.0.1:3001/:path*' }];
  },
};
```

#### `web/api.js`

```jsx
export const demoDate = '2026-01-15';
export const statuses = {
  PLANNED: 'Planned', ASSIGNED: 'Assigned', IN_PROGRESS: 'In progress',
  COMPLETED: 'Completed', CANCELLED: 'Cancelled', REMOVED: 'Removed',
};
export const time = (iso) => iso.slice(11, 16);
export const skillsOf = (rows) => [...new Map(rows.flatMap((row) => row.skills.map((skill) => [skill.id, skill]))).values()];

export function requireRole(router, ...roles) {
  const role = sessionStorage.getItem('role');
  if (sessionStorage.getItem('token') && roles.includes(role)) return role;
  void router.replace('/');
  return null;
}

export function logout() {
  sessionStorage.removeItem('token');
  sessionStorage.removeItem('role');
  window.location.replace('/');
}

export async function api(path, body, method = body === undefined ? 'GET' : 'POST') {
  const token = sessionStorage.getItem('token');
  const response = await fetch(`/api${path}`, {
    method,
    headers: {
      ...(body !== undefined && { 'Content-Type': 'application/json' }),
      ...(token && path !== '/auth/login' && { Authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify(body),
  });
  if (response.status === 401 && path !== '/auth/login') logout();
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.message || `API request failed (${response.status})`);
  return data;
}
```

#### `web/pages/_app.js`

```jsx
import Head from 'next/head';
import '../styles.css';

export default function App({ Component, pageProps }) {
  return <>
    <Head><title>Work Schedule</title></Head>
    <header className="site-header">
      <div className="shell">Work Schedule</div>
    </header>
    <Component {...pageProps} />
  </>;
}
```

#### `web/pages/index.js`

```jsx
import { useRouter } from 'next/router';
import { useEffect, useState } from 'react';
import { api } from '../api';

export default function Login() {
  const router = useRouter();
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [ready, setReady] = useState(false);
  useEffect(() => { setReady(true); }, []);

  async function login(event) {
    event.preventDefault();
    setError('');
    setPending(true);
    try {
      const fields = new FormData(event.currentTarget);
      const { accessToken, role } = await api('/auth/login', Object.fromEntries(fields));
      sessionStorage.setItem('token', accessToken);
      sessionStorage.setItem('role', role);
      await router.push(role === 'TECHNICIAN' ? '/jobs' : role === 'DISPATCHER' ? '/assign' : '/board');
    } catch (error) {
      setError(error.message);
    } finally {
      setPending(false);
    }
  }

  return <main className="shell login-page">
    <section className="panel login-panel" aria-labelledby="login-title">
      <h1 id="login-title">Sign in</h1>
      {error && <p className="message error" role="alert">{error}</p>}
      <form className="stack" method="post" onSubmit={login}>
        <label>Username or technician ID <input name="username" autoComplete="username" required /></label>
        <label>Password <input name="password" type="password" autoComplete="current-password" required /></label>
        <button disabled={!ready || pending}>{pending ? 'Signing in…' : 'Log in'}</button>
      </form>
    </section>
  </main>;
}
```

#### `web/board-status.mjs`

```javascript
export const boardStatuses = {
  PLANNED: 'Not assigned', ASSIGNED: 'Pending start', IN_PROGRESS: 'In progress',
  INCOMPLETE: 'Incomplete', EXPIRED: 'Expired', COMPLETED: 'Completed', CANCELLED: 'Cancelled',
};

export function bookingStatus({ workOrder, incompleteReason, actualStart, actualEnd, plannedEnd }, now) {
  if (workOrder.status === 'CANCELLED') return 'CANCELLED';
  if (incompleteReason) return 'INCOMPLETE';
  if (actualEnd) return 'COMPLETED';
  if (now != null && Date.parse(plannedEnd) <= now) return 'EXPIRED';
  return actualStart ? 'IN_PROGRESS' : 'ASSIGNED';
}
```

#### `web/components/ScheduleNav.js`

```javascript
import Link from 'next/link';
import { logout } from '../api';

export default function ScheduleNav({ page, date, role }) {
  return <nav className="actions schedule-nav" aria-label="Schedule navigation">
    {role === 'DISPATCHER' && <Link className="button" href={{ pathname: '/assign', query: { date } }} aria-current={page === 'orders' ? 'page' : undefined}>Work orders</Link>}
    {role && <Link className="button" href={{ pathname: '/board', query: { date } }} aria-current={page === 'board' ? 'page' : undefined}>Capacity board</Link>}
    {role === 'MANAGER' && <Link className="button" href={{ pathname: '/technicians', query: { date } }} aria-current={page === 'technicians' ? 'page' : undefined}>Manage technicians</Link>}
    <button type="button" onClick={logout}>Log out</button>
  </nav>;
}
```

#### `web/pages/board.js`

```jsx
import Link from 'next/link';
import { useRouter } from 'next/router';
import { useEffect, useState } from 'react';
import { api, demoDate, requireRole, skillsOf, time } from '../api';
import { boardStatuses, bookingStatus } from '../board-status.mjs';
import { availabilityLabels } from '../order-list.mjs';
import DatePicker from '../components/DatePicker';
import ScheduleNav from '../components/ScheduleNav';

const bookingStatuses = Object.entries(boardStatuses);

export default function Board() {
  const router = useRouter();
  const date = typeof router.query.date === 'string' ? router.query.date : demoDate;
  const [role, setRole] = useState(null);
  const [board, setBoard] = useState(null);
  const [skill, setSkill] = useState('');
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [now, setNow] = useState(null);
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    const tick = () => setNow(Date.now());
    tick();
    const timer = window.setInterval(tick, 15_000);
    window.addEventListener('focus', tick);
    return () => { window.clearInterval(timer); window.removeEventListener('focus', tick); };
  }, []);

  useEffect(() => {
    if (!router.isReady) return;
    const role = requireRole(router, 'DISPATCHER', 'MANAGER');
    if (!role) return;
    setRole(role);
    setBoard(null);
    setError('');
    let ignore = false;
    api(`/workload?date=${encodeURIComponent(date)}`).then((data) => {
      if (!ignore) setBoard(data);
    }).catch((error) => { if (!ignore) setError(error.message); });
    return () => { ignore = true; };
  }, [router.isReady, date, refresh]);

  const rows = board?.technicians ?? [];
  const unassigned = board?.unassigned ?? [];
  const skills = skillsOf([...rows, ...unassigned.map(({ requiredSkills }) => ({ skills: requiredSkills }))]);
  const hasSkill = (job) => !skill || job.requiredSkills.some(({ id }) => id === skill);
  const visibleUnassigned = unassigned.filter(hasSkill);
  const visibleRows = rows.filter((row) => !skill || row.skills.some((item) => item.id === skill)).map((row) => ({
    ...row,
    jobs: row.jobs.filter(({ workOrder }) => hasSkill(workOrder)).map((job) => ({ ...job, displayStatus: bookingStatus(job, now) }))
      .filter(({ displayStatus }) => !status || status === displayStatus),
  })).filter((row) => !status || row.jobs.length);
  const dispatcher = role === 'DISPATCHER';
  const assignLink = (id) => ({ pathname: '/assign', query: { date, ...(id && { id }) } });

  return <main className="shell page">
    <header className="page-header">
      <h1>Capacity board</h1>
      <ScheduleNav page="board" date={date} role={role} />
    </header>
    {error && <p className="message error" role="alert">{error}</p>}
    <section className="panel" aria-labelledby="schedule-heading">
        <h2 className="panel-heading" id="schedule-heading">Technician schedule</h2>
        <div className="filters filter-bar" role="group" aria-label="Capacity filters">
          <DatePicker date={date} onChange={(date) => void router.replace({ pathname: '/board', query: { date } }, undefined, { scroll: false })} />
          <label>Skill <select value={skill} onChange={(event) => setSkill(event.target.value)}>
            <option value="">All skills</option>
            {skills.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select></label>
          <label>Status <select value={status} onChange={(event) => setStatus(event.target.value)}>
            <option value="">All statuses</option>
            {bookingStatuses.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select></label>
          <button type="button" onClick={() => setRefresh((value) => value + 1)}>Refresh</button>
        </div>
        {!board && !error && <p className="pad muted" role="status">Loading schedule…</p>}
        {board && status !== 'PLANNED' && (visibleRows.length ? <div className="table-scroll" role="region" aria-label="Technician schedule table" tabIndex={0}>
          <table className="responsive-table" role="table">
            <thead role="rowgroup"><tr role="row"><th role="columnheader">Technician</th><th role="columnheader">Skills</th><th role="columnheader">Jobs (UTC)</th><th role="columnheader">Free time (UTC)</th><th role="columnheader">Utilisation</th></tr></thead>
            <tbody role="rowgroup">{visibleRows.map(({ jobs, ...row }) => <tr role="row" key={row.id}>
                <th role="rowheader" scope="row">{role === 'MANAGER' && row.active
                  ? <Link className="touch-link" aria-label={`View profile for ${row.name}`} href={{ pathname: '/technicians', query: { date, profile: row.id } }}>{row.name}</Link>
                  : row.name}<div className="field-note">{row.publicId}{!row.active && ' · Inactive'}</div></th>
                <td role="cell" data-label="Skills">{row.skills.map((skill) => skill.name).join(', ')}</td>
                <td role="cell" data-label="Jobs (UTC)">{jobs.length ? <div className="job-list">{jobs.map(({ workOrder: job, plannedStart, plannedEnd, actualStart, incompleteReason, displayStatus }) => <div className="job-item" key={job.id}>
                  <div className="job-title">{job.summary}</div>
                  <div className="inline">
                    <span className="muted time">{time(plannedStart)}–{time(plannedEnd)}</span>
                    <span className="badge" data-status={displayStatus}>{boardStatuses[displayStatus]}</span>
                    {dispatcher && ['ASSIGNED', 'IN_PROGRESS'].includes(job.status) && <Link className="touch-link" href={assignLink(job.id)}>Manage</Link>}
                  </div>
                  {displayStatus === 'EXPIRED' && <div className="field-note">{actualStart ? 'Not closed' : 'Not started'}</div>}
                  {displayStatus === 'INCOMPLETE' && <div><strong>Reason:</strong> {incompleteReason}</div>}
                </div>)}</div> : <span className="muted">—</span>}</td>
                <td role="cell" data-label="Free time (UTC)"><span className="time">{row.freeMinutes} min</span>{row.freeSlots.map((slot) => <div className="muted time" key={slot.start}>{time(slot.start)}–{time(slot.end)}</div>)}</td>
                <td role="cell" data-label="Utilisation" className="time">{row.utilisation}%</td>
              </tr>)}</tbody>
          </table>
        </div> : <p className="pad muted">{status ? 'No bookings match these filters.' : 'No technicians match this skill.'}</p>)}
    </section>
    {board && (!status || status === 'PLANNED') && <section className="panel unassigned-panel" aria-labelledby="unassigned-heading">
      <h2 className="panel-heading" id="unassigned-heading">Unassigned work</h2>
      {visibleUnassigned.length ? <div className="table-scroll" role="region" aria-label="Unassigned work table" tabIndex={0}>
        <table className="responsive-table" role="table">
          <thead role="rowgroup"><tr role="row"><th role="columnheader">Job</th><th role="columnheader">Required skills</th><th role="columnheader">Priority</th><th role="columnheader">Minutes</th><th role="columnheader">Availability</th>{dispatcher && <th role="columnheader">Action</th>}</tr></thead>
          <tbody role="rowgroup">{visibleUnassigned.map((job) => <tr role="row" key={job.id}>
            <th role="rowheader" scope="row">{job.summary}</th>
            <td role="cell" data-label="Required skills">{job.requiredSkills.map(({ id, name }) => `${job.skillCounts?.[id] ?? 1} × ${name}`).join(', ')}</td>
            <td role="cell" data-label="Priority">{job.priority}</td>
            <td role="cell" data-label="Minutes">{job.expectedMinutes}</td>
            <td role="cell" data-label="Availability">{availabilityLabels[job.availability]}
              {job.reason && <div className="field-note">{job.reason}</div>}
              <div className="field-note">{job.nextAvailableDate ? `First full opening: ${job.nextAvailableDate}` : 'No full opening in the next 30 days'}</div>
            </td>
            {dispatcher && <td role="cell" data-label="Action"><Link className="touch-link" href={assignLink(job.id)}>Assign</Link></td>}
          </tr>)}</tbody>
        </table>
      </div> : <p className="pad muted">No unassigned jobs match.</p>}
    </section>}
  </main>;
}
```

#### `web/order-list.mjs`

```javascript
import { bookingStatus } from './board-status.mjs';

export const availabilityLabels = {
  full: 'Fully available', partial: 'Partially available', none: 'Not available',
};

export function orderStatus(order, now) {
  if (!['ASSIGNED', 'IN_PROGRESS'].includes(order.status)) return order.status;
  const members = order.assignments.map((assignment) => bookingStatus({ ...assignment, workOrder: order }, now));
  if (members.includes('INCOMPLETE')) return 'INCOMPLETE';
  if (members.includes('EXPIRED')) return 'EXPIRED';
  return order.status;
}

function byAdded(a, b) {
  return (a.createdAt ?? '').localeCompare(b.createdAt ?? '') || a.id.localeCompare(b.id);
}

export function filterOrders(orders, { sort, priority, added, status, availability, scheduled, technicians = [] }) {
  const selected = new Set(technicians);
  return orders.filter((order) =>
    (!priority || String(order.priority) === priority) &&
    (!added || order.createdAt?.slice(0, 10) === added) &&
    (!status || order.displayStatus === status) &&
    (!availability || order.availability === availability) &&
    (!scheduled || order.assignments?.some(({ plannedStart }) => plannedStart.slice(0, 10) === scheduled)) &&
    (!selected.size || order.assignments?.some(({ technicianId }) => selected.has(technicianId))),
  ).sort((a, b) => {
    if (sort === 'newest') return byAdded(b, a);
    if (sort === 'priority-high') return b.priority - a.priority || byAdded(a, b);
    if (sort === 'priority-low') return a.priority - b.priority || byAdded(a, b);
    return byAdded(a, b);
  });
}
```

#### `web/components/DatePicker.js`

```javascript
import { useId } from 'react';

export default function DatePicker({ date, onChange, label = 'Date (UTC)', allowEmpty = false }) {
  const inputId = useId();
  function move(amount) {
    const current = date ? new Date(`${date}T00:00:00Z`) : new Date();
    if (Number.isNaN(+current)) return;
    current.setUTCDate(current.getUTCDate() + amount);
    const next = current.toISOString().split('T')[0];
    if (/^\d{4}-\d{2}-\d{2}$/.test(next) && !next.startsWith('0000-')) onChange(next);
  }

  return <div className="date-picker" role="group" aria-label={label} tabIndex={0} onKeyDown={(event) => {
    if (event.target.tagName === 'INPUT' || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      move(event.key === 'ArrowLeft' ? -1 : 1);
    }
  }}>
    <label htmlFor={inputId}>{label}</label>
    <div className="date-picker-controls">
      <button type="button" className="small" aria-label="Previous day" onClick={() => move(-1)}>←</button>
      <input id={inputId} type="date" value={date} onChange={(event) => {
        if (allowEmpty || event.target.value) onChange(event.target.value);
      }} />
      <button type="button" className="small" aria-label="Next day" onClick={() => move(1)}>→</button>
    </div>
  </div>;
}
```

#### `web/components/OrderTable.js`

```javascript
import Link from 'next/link';
import { useState } from 'react';
import { time } from '../api';
import { availabilityLabels, filterOrders } from '../order-list.mjs';
import DatePicker from './DatePicker';

function TechnicianFilter({ technicians, selected, setSelected }) {
  const [query, setQuery] = useState('');
  const picked = new Set(selected);
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matches = technicians.filter(({ name, publicId }) => {
    const text = `${name} ${publicId}`.toLowerCase();
    return terms.every((term) => text.includes(term));
  });

  return <details className="technician-filter">
    <summary>Technicians{selected.length ? ` (${selected.length} selected)` : ''}</summary>
    <div className="technician-filter-panel">
      <label>Search by name or ID <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} /></label>
      <div className="inline">
        <button type="button" disabled={!selected.length} onClick={() => setSelected([])}>Clear selection</button>
      </div>
      <p className="field-note" role="status">{matches.length} of {technicians.length} technicians shown.</p>
      {matches.length ? <fieldset className="choices technician-filter-list" aria-label="Filter by technicians">
        {matches.map(({ id, publicId, name }) => <label key={id} className="technician-option">
          <input type="checkbox" checked={picked.has(id)} onChange={(event) => {
            const checked = event.target.checked;
            setSelected((current) => checked ? [...current, id] : current.filter((value) => value !== id));
          }} /><span>{name} · {publicId}</span>
        </label>)}
      </fieldset> : <p className="field-note">No technicians match your search.</p>}
    </div>
  </details>;
}

export default function OrderTable({ orders, technicians, statusLabels, date, orderLink, onDateChange, onRefresh, createButton, children }) {
  const [sort, setSort] = useState('oldest');
  const [priority, setPriority] = useState('');
  const [added, setAdded] = useState('');
  const [status, setStatus] = useState('');
  const [availability, setAvailability] = useState('');
  const [scheduled, setScheduled] = useState('');
  const [selected, setSelected] = useState([]);
  const [technicianFilterKey, setTechnicianFilterKey] = useState(0);
  const visible = filterOrders(orders, { sort, priority, added, status, availability, scheduled, technicians: selected });

  return <section className="panel" aria-labelledby="orders-heading">
    <div className="panel-heading panel-toolbar">
      <h2 id="orders-heading">All work orders</h2>
      {createButton}
    </div>
    {children}
    <div className="filter-bar" aria-label="Work order filters" role="group">
      <div className="filters primary-order-filters">
        <label>Sort by <select value={sort} onChange={(event) => setSort(event.target.value)}>
          <option value="oldest">Date added: oldest first</option>
          <option value="newest">Date added: newest first</option>
          <option value="priority-high">Priority: high to low</option>
          <option value="priority-low">Priority: low to high</option>
        </select></label>
        <label>Priority <select value={priority} onChange={(event) => setPriority(event.target.value)}>
          <option value="">All priorities</option>
          {[...new Set(orders.map((order) => order.priority))].sort((a, b) => a - b).map((value) => <option key={value}>{value}</option>)}
        </select></label>
        <DatePicker date={added} label="Date added (UTC)" onChange={setAdded} allowEmpty />
        <DatePicker date={scheduled} label="Scheduled date (UTC)" onChange={setScheduled} allowEmpty />
        <label>Status <select value={status} onChange={(event) => setStatus(event.target.value)}>
          <option value="">All statuses</option>
          {Object.entries(statusLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select></label>
        <div className="filters availability-filters" role="group" aria-label="Daily availability">
          <DatePicker date={date} label="Availability date (UTC)" onChange={onDateChange} />
          <label>Availability <select value={availability} onChange={(event) => setAvailability(event.target.value)}>
            <option value="">All availability</option>
            {Object.entries(availabilityLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select></label>
        </div>
        <button type="button" onClick={() => {
          setSort('oldest'); setPriority(''); setAdded(''); setStatus(''); setAvailability(''); setScheduled('');
          setSelected([]); setTechnicianFilterKey((key) => key + 1);
        }}>Clear filters</button>
        <button type="button" onClick={onRefresh}>Refresh</button>
      </div>
      <TechnicianFilter key={technicianFilterKey} technicians={technicians} selected={selected} setSelected={setSelected} />
    </div>
    <p className="pad field-note" role="status">Showing {visible.length} of {orders.length} orders.</p>
    {!!visible.length && <div className="table-scroll">
      <table className="responsive-table" role="table">
         <thead role="rowgroup"><tr role="row">{['Order', 'Date added', 'Priority', 'Status', 'Technician IDs / availability', 'Scheduled (UTC)', 'Action'].map((label) =>
          <th key={label} role="columnheader" scope="col">{label}</th>)}</tr></thead>
        <tbody role="rowgroup">{visible.map((order) => {
          const slot = order.assignments[0];
          const action = order.status === 'PLANNED' ? 'Assign' : order.status === 'ASSIGNED' ? 'Manage' : 'View';
          return <tr key={order.id} role="row">
            <th role="rowheader" scope="row">{order.summary}<div className="field-note">{order.customerRef}</div></th>
            <td role="cell" data-label="Date added">{order.createdAt?.slice(0, 10) ?? 'Unknown'}</td>
            <td role="cell" data-label="Priority">{order.priority}</td>
            <td role="cell" data-label="Status"><span className="badge" data-status={order.displayStatus}>{statusLabels[order.displayStatus]}</span></td>
            <td role="cell" data-label="Technician IDs / availability">{slot ? order.assignments.map(({ technician }) => technician.publicId).join(', ')
              : order.availability ? <>{availabilityLabels[order.availability]}<div className="field-note">{order.nextAvailableDate
                ? `First full opening: ${order.nextAvailableDate}` : 'No full opening in the next 30 days'}</div></> : '—'}</td>
            <td role="cell" data-label="Scheduled (UTC)">{slot ? `${slot.plannedStart.slice(0, 10)} · ${time(slot.plannedStart)}–${time(slot.plannedEnd)}` : '—'}</td>
            <td role="cell" data-label="Action"><Link className="touch-link" aria-label={`${action} ${order.summary}`} href={orderLink(order.id)} scroll={false}>{action}</Link></td>
          </tr>;
        })}</tbody>
      </table>
    </div>}
  </section>;
}
```

#### `web/pages/assign.js`

```jsx
import Link from 'next/link';
import { useRouter } from 'next/router';
import { useEffect, useRef, useState } from 'react';
import { api, demoDate, requireRole, time } from '../api';
import { boardStatuses, bookingStatus } from '../board-status.mjs';
import { orderStatus } from '../order-list.mjs';
import OrderTable from '../components/OrderTable';
import ScheduleNav from '../components/ScheduleNav';

const toUtc = (value) => new Date(`${value}Z`).toISOString();
const orderLabels = { ...boardStatuses, ASSIGNED: 'Assigned', REMOVED: 'Removed' };
const datedTime = (value) => value ? `${value.slice(0, 10)} · ${time(value)}` : '—';

function orderDetails(form) {
  const fields = new FormData(form);
  const requiredSkillIds = fields.getAll('requiredSkillIds');
  return {
    customerRef: fields.get('customerRef'), summary: fields.get('summary'), address: fields.get('address'), requiredSkillIds,
    skillCounts: Object.fromEntries(requiredSkillIds.map((id) => [id, Number(fields.get(`count:${id}`))])),
    priority: Number(fields.get('priority')), expectedMinutes: Number(fields.get('expectedMinutes')),
    releaseTeam: fields.has('releaseTeam'),
  };
}

function SkillRequirement({ skill, order }) {
  const [checked, setChecked] = useState(() => !!order?.requiredSkills.some(({ id }) => id === skill.id));
  return <div className="skill-requirement">
    <label><input type="checkbox" name="requiredSkillIds" value={skill.id} checked={checked} onChange={(event) => setChecked(event.target.checked)} />{skill.name}</label>
    {checked && <label>Technicians needed <input aria-label={`Technicians needed for ${skill.name}`} name={`count:${skill.id}`} type="number"
      min="1" max="2147483647" step="1" defaultValue={order?.skillCounts?.[skill.id] ?? 1} required /></label>}
  </div>;
}

function OrderFields({ order, skills, skillKey }) {
  return <>
    <label>Customer reference <input name="customerRef" defaultValue={order?.customerRef} required /></label>
    <label>Priority <input name="priority" type="number" step="1" defaultValue={order?.priority ?? 1} required /></label>
    <label className="full">Summary <input name="summary" defaultValue={order?.summary} required /></label>
    <label className="full">Address <input name="address" defaultValue={order?.address} required /></label>
    <fieldset className="full choices" key={skillKey}>
      <legend>Required skills</legend>
      {skills.map((skill) => <SkillRequirement key={skill.id} skill={skill} order={order} />)}
    </fieldset>
    <label>Expected minutes <input name="expectedMinutes" type="number" min="1" defaultValue={order?.expectedMinutes} required /></label>
  </>;
}

function TeamForm({ order, board, date, pending, save }) {
  const [start, setStart] = useState(order.assignments[0]?.plannedStart.slice(0, 16) ?? '');
  const [end, setEnd] = useState(order.assignments[0]?.plannedEnd.slice(0, 16) ?? '');
  const [selected, setSelected] = useState(order.assignments.map(({ technicianId }) => technicianId));
  const [matching, setMatching] = useState(null);
  const [schedule, setSchedule] = useState(null);
  const bookingDate = start ? start.slice(0, 10) : date;
  const orderedSlot = start && end && start < end;
  const tooShort = orderedSlot && Date.parse(`${end}Z`) - Date.parse(`${start}Z`) < order.expectedMinutes * 60_000;
  const lookup = orderedSlot && !tooShort ? new URLSearchParams({ workOrderId: order.id, start: `${start}Z`, end: `${end}Z` }).toString() : '';

  useEffect(() => {
    if (bookingDate === date) return;
    let ignore = false;
    api(`/workload?date=${encodeURIComponent(bookingDate)}`).then((data) => {
      if (!ignore) setSchedule({ date: bookingDate, rows: data.technicians });
    }).catch((error) => { if (!ignore) setSchedule({ date: bookingDate, error: error.message }); });
    return () => { ignore = true; };
  }, [bookingDate, date]);

  useEffect(() => {
    if (!lookup) return;
    let ignore = false;
    api(`/technicians?${lookup}`).then((rows) => {
      if (!ignore) setMatching({ lookup, ids: new Set(rows.map(({ id }) => id)) });
    }).catch((error) => { if (!ignore) setMatching({ lookup, error: error.message }); });
    return () => { ignore = true; };
  }, [lookup]);

  const availability = lookup && matching?.lookup === lookup ? matching : null;
  const bookingSchedule = bookingDate === date ? { rows: board.technicians } : schedule?.date === bookingDate ? schedule : null;
  const technicians = bookingSchedule?.rows ?? board.technicians;
  const qualified = technicians.filter((tech) => tech.active && tech.skills.some((skill) => order.requiredSkills.some(({ id }) => id === skill.id)));
  const availableTeam = qualified.filter((tech) => selected.includes(tech.id) && availability?.ids?.has(tech.id));
  const coverage = order.requiredSkills.map((skill) => ({ ...skill, needed: order.skillCounts?.[skill.id] ?? 1,
    covered: availableTeam.filter((tech) => tech.skills.some(({ id }) => id === skill.id)).length }));
  const teamReady = availableTeam.length === selected.length && coverage.every(({ needed, covered }) => covered >= needed);

  return <form className="form-grid" onSubmit={(event) => save(event, selected, start, end)}>
    <label>Start (UTC) <input type="datetime-local" value={start} onChange={(event) => setStart(event.target.value)} required /></label>
    <label>End (UTC) <input type="datetime-local" value={end} onChange={(event) => setEnd(event.target.value)} required /></label>
    <fieldset className="full choices">
      <legend>Technicians · {bookingDate}</legend>
      {!bookingSchedule && <p className="field-note" role="status">Loading bookings…</p>}
      {bookingSchedule?.error && <p className="field-note" role="alert">{bookingSchedule.error}</p>}
      {!qualified.length && <p className="field-note">No active technicians match this order.</p>}
      {qualified.map((tech) => {
        const checked = selected.includes(tech.id);
        const unavailable = availability?.ids && !availability.ids.has(tech.id);
        const jobs = tech.jobs.filter(({ workOrder }) => workOrder.id !== order.id && workOrder.status !== 'CANCELLED');
        return <div className="candidate" key={tech.id}>
          <label>
          <input type="checkbox" checked={checked} disabled={!!pending || (!checked && unavailable)}
            onChange={(event) => {
              const checked = event.target.checked;
              setSelected((ids) => checked ? [...ids, tech.id] : ids.filter((id) => id !== tech.id));
            }} />
          {tech.name} · {tech.publicId} ({tech.skills.map(({ name }) => name).join(', ')}){unavailable ? ' — unavailable in this slot' : ''}
          </label>
          {bookingSchedule?.rows && <div className="field-note">
            {tech.shifts.length ? `Shift: ${time(tech.shifts[0].start)}–${time(tech.shifts[0].end)}` : 'No shift'}
            {!!jobs.length && <ul>{jobs.map(({ plannedStart, plannedEnd, workOrder }) => <li key={workOrder.id}>
              {time(plannedStart)}–{time(plannedEnd)} · {workOrder.summary}
            </li>)}</ul>}
          </div>}
        </div>;
      })}
    </fieldset>
    <p className="full field-note" aria-live="polite">{coverage.map(({ name, needed, covered }) => `${name} ${covered}/${needed}`).join(' · ')}</p>
    {start && end && !orderedSlot && <p className="full field-note">Start must be before end.</p>}
    {tooShort && <p className="full field-note">Planned slot must be at least {order.expectedMinutes} minutes.</p>}
    {lookup && !availability && <p className="full field-note" role="status">Checking availability…</p>}
    {availability?.error && <p className="full field-note" role="alert">{availability.error}</p>}
    <div className="full"><button disabled={!!pending || !teamReady}>{pending === 'save' ? 'Saving…' : order.assignments.length ? 'Reschedule' : 'Assign'}</button></div>
  </form>;
}

export default function Assign() {
  const router = useRouter();
  const date = typeof router.query.date === 'string' ? router.query.date : demoDate;
  const id = router.query.id;
  const [board, setBoard] = useState(null);
  const [orders, setOrders] = useState(null);
  const [skills, setSkills] = useState([]);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [pending, setPending] = useState('');
  const [showCreate, setShowCreate] = useState(false);
  const [skillKey, setSkillKey] = useState(0);
  const [now, setNow] = useState(null);
  const details = useRef(null);
  const orderLink = (id) => ({ pathname: '/assign', query: { date, ...(id && { id }) } });

  useEffect(() => {
    if (!router.isReady || !requireRole(router, 'DISPATCHER')) return;
    setError('');
    let ignore = false;
    Promise.all([api(`/workload?date=${encodeURIComponent(date)}`), api('/skills'), api('/work-orders')]).then(([data, skills, orders]) => {
      if (!ignore) {
        setBoard(data);
        setSkills(skills);
        setOrders(orders);
      }
    }).catch((error) => { if (!ignore) setError(error.message); });
    return () => { ignore = true; };
  }, [router.isReady, date, revision]);

  useEffect(() => {
    const tick = () => setNow(Date.now());
    tick();
    const timer = window.setInterval(tick, 15_000);
    return () => window.clearInterval(timer);
  }, []);

  const daily = new Map((board?.date === date ? board.unassigned : []).map((job) => [job.id, job]));
  const listed = (orders ?? []).map((order) => ({ ...order, availability: daily.get(order.id)?.availability,
    nextAvailableDate: daily.get(order.id)?.nextAvailableDate, displayStatus: orderStatus(order, now) }));
  const filterRoster = new Map((board?.technicians ?? []).map((tech) => [tech.id, tech]));
  for (const order of orders ?? []) for (const { technicianId, technician } of order.assignments) {
    filterRoster.set(technicianId, { ...technician, id: technicianId });
  }
  const technicians = [...filterRoster.values()].sort((a, b) => a.name.localeCompare(b.name) || a.publicId.localeCompare(b.publicId));
  const order = listed.find((order) => order.id === id);
  const totalActualMinutes = order?.assignments.reduce((total, { actualMinutes }) =>
    actualMinutes == null ? total : (total ?? 0) + actualMinutes, null);
  const selectedId = order?.id;
  const canManage = order?.status === 'PLANNED' || order?.status === 'ASSIGNED';

  useEffect(() => { if (selectedId) details.current?.focus(); }, [selectedId]);

  async function create(event) {
    event.preventDefault();
    setError('');
    setNotice('');
    setPending('create');
    const form = event.currentTarget;
    try {
      const job = await api('/work-orders', orderDetails(form));
      form.reset();
      setSkillKey((key) => key + 1);
      setOrders((orders) => [...orders, { ...job, assignments: [] }]);
      setRevision((value) => value + 1);
      setNotice(`Created ${job.summary}. You can add another order.`);
      form.elements.namedItem('customerRef')?.focus();
    } catch (error) { setError(error.message); }
    finally { setPending(''); }
  }

  async function edit(event) {
    event.preventDefault();
    setError('');
    setPending('edit');
    try {
      await api(`/work-orders/${order.id}`, orderDetails(event.currentTarget), 'PATCH');
      setRevision((revision) => revision + 1);
      setNotice(`Updated ${order.summary}.`);
    } catch (error) { setError(error.message); }
    finally { setPending(''); }
  }

  async function save(event, technicianIds, start, end) {
    event.preventDefault();
    setError('');
    setPending('save');
    try {
      const action = order.assignments.length ? 'reschedule' : 'assign';
      const plannedStart = toUtc(start);
      await api(`/work-orders/${order.id}/${action}`, {
        technicianIds, plannedStart, plannedEnd: toUtc(end),
      });
      setRevision((value) => value + 1);
      setNotice(`${order.summary} ${action === 'assign' ? 'assigned' : 'rescheduled'}.`);
    } catch (error) { setError(error.message); }
    finally { setPending(''); }
  }

  async function closeOrder(event, action) {
    event.preventDefault();
    const removing = action === 'remove';
    if (!window.confirm(`${removing ? 'Remove' : 'Cancel'} “${order.summary}”? Any booked time will be released.`)) return;
    setError('');
    setNotice('');
    setPending(action);
    try {
      const closed = removing ? await api(`/work-orders/${order.id}`, undefined, 'DELETE') : await api(`/work-orders/${order.id}/cancel`, {});
      setOrders((orders) => orders.map((item) => item.id === order.id ? { ...item, ...closed, assignments: removing ? [] : item.assignments } : item));
      setRevision((value) => value + 1);
      setNotice(`${removing ? 'Removed' : 'Cancelled'} ${order.summary}.`);
    } catch (error) { setError(error.message); }
    finally { setPending(''); }
  }

  return <main className="shell page">
    <header className="page-header">
      <h1>Work orders</h1>
      <ScheduleNav page="orders" date={date} role="DISPATCHER" />
    </header>
    {error && <p className="message error" role="alert">{error}</p>}
    {notice && <p className="message" role="status">{notice}</p>}
    {!orders && !error && <p className="message" role="status">Loading work orders…</p>}
    {orders && <div className="stack">
      {order && <div className="forms">
        <section className="panel" ref={details} tabIndex={-1} aria-labelledby="selected-order-heading">
          <h2 className="panel-heading" id="selected-order-heading">{order.summary}</h2>
          <div className="pad stack">
            <dl className="order-facts">
              <div><dt>Status</dt><dd><span className="badge" data-status={order.displayStatus}>{orderLabels[order.displayStatus]}</span></dd></div>
              <div><dt>Customer reference</dt><dd>{order.customerRef}</dd></div>
              <div><dt>Service address</dt><dd>{order.address}</dd></div>
              <div><dt>Priority</dt><dd>{order.priority}</dd></div>
              <div><dt>Required skills</dt><dd>{order.requiredSkills.map(({ id, name }) => `${order.skillCounts?.[id] ?? 1} × ${name}`).join(', ')}</dd></div>
              <div><dt>Estimated duration</dt><dd>{order.expectedMinutes} min</dd></div>
              <div><dt>Planned start (UTC)</dt><dd>{datedTime(order.assignments[0]?.plannedStart)}</dd></div>
              <div><dt>Planned end (UTC)</dt><dd>{datedTime(order.assignments[0]?.plannedEnd)}</dd></div>
              <div><dt>Total actual labour</dt><dd>{totalActualMinutes == null ? '—' : `${totalActualMinutes} min`}</dd></div>
            </dl>
            {!!order.assignments.length && <section className="stack" aria-label="Technician reports">
              <h3>Technician reports</h3>
              {order.assignments.map((assignment) => {
                const status = bookingStatus({ ...assignment, workOrder: order }, now);
                return <article className="technician-report stack" key={assignment.technicianId} aria-label={assignment.technician.publicId}>
                  <div className="inline"><strong>{assignment.technician.name} · {assignment.technician.publicId}</strong><span className="badge" data-status={status}>{boardStatuses[status]}</span></div>
                  <dl className="order-facts">
                    <div><dt>Actual start (UTC)</dt><dd>{datedTime(assignment.actualStart)}</dd></div>
                    <div><dt>Actual end (UTC)</dt><dd>{datedTime(assignment.actualEnd)}</dd></div>
                    <div><dt>Actual duration</dt><dd>{assignment.actualMinutes == null ? '—' : `${assignment.actualMinutes} min`}</dd></div>
                  </dl>
                  {assignment.notes && <div><strong>Completion notes</strong><p className="report-notes">{assignment.notes}</p></div>}
                  {assignment.incompleteReason && <div><strong>Incomplete reason</strong><p className="report-notes">{assignment.incompleteReason}</p></div>}
                </article>;
              })}
            </section>}
            {canManage && board?.date === date && <TeamForm key={`${order.id}:${order.version}`} order={order} board={board} date={date} pending={pending} save={save} />}
            {canManage && <div className="inline">
              <form onSubmit={(event) => closeOrder(event, 'cancel')}><button className="danger small" disabled={!!pending}>{pending === 'cancel' ? 'Cancelling…' : 'Cancel order'}</button></form>
              <form onSubmit={(event) => closeOrder(event, 'remove')}><button className="danger small" disabled={!!pending}>{pending === 'remove' ? 'Removing…' : 'Remove order'}</button></form>
            </div>}
            <Link href={orderLink()} scroll={false}>Close order details</Link>
          </div>
        </section>
        {canManage && <section className="panel">
          <h2 className="panel-heading">Edit work order</h2>
          <form className="pad form-grid" key={`${order.id}:${order.version}`} onSubmit={edit}>
            <OrderFields order={order} skills={skills} />
            {!!order.assignments.length && <fieldset className="full choices"><legend>Scheduled team</legend>
              <label><input type="checkbox" name="releaseTeam" />Release the team and return this order to unassigned</label>
            </fieldset>}
            <div className="full"><button disabled={!!pending}>{pending === 'edit' ? 'Saving…' : 'Save changes'}</button></div>
          </form>
        </section>}
      </div>}
      {id && !order && <p className="message">Work order not found.</p>}
       <OrderTable orders={listed} technicians={technicians} statusLabels={orderLabels} date={date} orderLink={orderLink}
        onDateChange={(next) => void router.replace({ pathname: '/assign', query: { date: next, ...(id && { id }) } }, undefined, { scroll: false })}
        onRefresh={() => setRevision((value) => value + 1)}
        createButton={<button type="button" aria-expanded={showCreate} aria-controls="create-order" onClick={() => setShowCreate((value) => !value)}>{showCreate ? 'Close create form' : 'Create order'}</button>}>
        <div id="create-order" hidden={!showCreate}>
          {showCreate && <form className="pad form-grid filter-bar" aria-label="Create a work order" onSubmit={create}>
             <OrderFields skills={skills} skillKey={skillKey} />
            <div className="full"><button disabled={!!pending}>{pending === 'create' ? 'Saving…' : 'Save order'}</button></div>
          </form>}
        </div>
      </OrderTable>
    </div>}
  </main>;
}
```

#### `web/pages/jobs.js`

```jsx
import { useRouter } from 'next/router';
import { useEffect, useState } from 'react';
import { api, demoDate, logout, requireRole, statuses, time } from '../api';
import DatePicker from '../components/DatePicker';

export default function Jobs() {
  const router = useRouter();
  const [date, setDate] = useState(demoDate);
  const [jobs, setJobs] = useState(null);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(null);

  useEffect(() => {
    if (!router.isReady || !requireRole(router, 'TECHNICIAN')) return;
    setJobs(null);
    setError('');
    let ignore = false;
    api(`/workload?date=${encodeURIComponent(date)}`).then((data) => {
      if (!ignore) setJobs(data.technicians.flatMap((row) => row.jobs));
    }).catch((error) => { if (!ignore) setError(error.message); });
    return () => { ignore = true; };
  }, [router.isReady, date]);

  async function progress(event, id, action) {
    event.preventDefault();
    setError('');
    setPending(id);
    const fields = new FormData(event.currentTarget);
    const body = action === 'complete' ? { notes: fields.get('notes'), actualMinutes: Number(fields.get('actualMinutes')) } : action === 'incomplete' ? { reason: fields.get('reason') } : {};
    try {
      const { workOrder, ...assignment } = await api(`/work-orders/${id}/${action}`, body);
      setJobs((jobs) => jobs?.map((row) => row.workOrder.id === id ? { ...assignment, workOrder: { ...row.workOrder, ...workOrder } } : row));
    } catch (error) { setError(error.message); }
    finally { setPending(null); }
  }

  return <main className="shell page">
    <header className="page-header">
      <h1>My jobs</h1>
      <nav aria-label="Page actions"><button type="button" className="small" onClick={logout}>Log out</button></nav>
    </header>
    <div className="filters">
      <DatePicker date={date} onChange={setDate} />
    </div>
    {error && <p className="message error" role="alert">{error}</p>}
    {!jobs && !error && <p className="message" role="status">Loading your jobs…</p>}
    {jobs?.length === 0 && <p className="message">No jobs for this date.</p>}
    {!!jobs?.length && <section className="panel">
      <h2 className="panel-heading" id="jobs-heading">Your schedule</h2>
      <div className="table-scroll" role="region" aria-labelledby="jobs-heading" tabIndex={0}>
        <table className="responsive-table" role="table">
          <thead role="rowgroup"><tr role="row"><th role="columnheader">Job</th><th role="columnheader">Address</th><th role="columnheader">Planned (UTC)</th><th role="columnheader">My status</th><th role="columnheader">Actual minutes</th><th role="columnheader">Notes / reason</th><th role="columnheader">Action</th></tr></thead>
          <tbody role="rowgroup">{jobs.map(({ workOrder: job, plannedStart, plannedEnd, actualStart, actualEnd, actualMinutes, notes, incompleteReason }) => {
            const status = job.status === 'CANCELLED' ? 'CANCELLED' : incompleteReason ? 'INCOMPLETE' : actualEnd ? 'COMPLETED' : actualStart ? 'IN_PROGRESS' : 'ASSIGNED';
            return <tr role="row" key={job.id}>
            <th role="rowheader" scope="row">{job.summary}</th><td role="cell" data-label="Address">{job.address}</td>
            <td role="cell" data-label="Planned (UTC)" className="time">{time(plannedStart)}–{time(plannedEnd)}</td>
            <td role="cell" data-label="My status"><span className="badge" data-status={status}>{status === 'INCOMPLETE' ? 'Incomplete' : statuses[status]}</span></td>
            <td role="cell" data-label="Actual minutes">{actualMinutes ?? '—'}</td>
            <td role="cell" data-label="Notes / reason">{incompleteReason || notes || <span className="muted">—</span>}</td>
            <td role="cell" data-label={['ASSIGNED', 'INCOMPLETE', 'IN_PROGRESS'].includes(status) ? 'Action' : undefined}>{['ASSIGNED', 'INCOMPLETE'].includes(status) && <form onSubmit={(event) => progress(event, job.id, 'start')}>
              <button className="small" disabled={!!pending}>{pending === job.id ? 'Starting…' : status === 'INCOMPLETE' ? 'Retry' : 'Start'}</button>
            </form>}
              {status === 'IN_PROGRESS' && <div className="stack">
                <form className="compact-form" onSubmit={(event) => progress(event, job.id, 'complete')}>
                  <label>Notes <textarea name="notes" required /></label>
                  <label>{actualMinutes ? 'Actual minutes (this attempt)' : 'Actual minutes'} <input name="actualMinutes" type="number" min="1" max="2147483647" step="1" required /></label>
                  <button className="small" disabled={!!pending}>Complete</button>
                </form>
                <details>
                  <summary>Mark incomplete</summary>
                  <form className="compact-form" onSubmit={(event) => progress(event, job.id, 'incomplete')}>
                    <label>Reason <textarea name="reason" required /></label>
                    <button className="small" disabled={!!pending}>Save as incomplete</button>
                  </form>
                </details>
              </div>}
            </td>
          </tr>;
          })}</tbody>
        </table>
      </div>
    </section>}
  </main>;
}
```

#### `web/pages/technicians.js`

```jsx
import Link from 'next/link';
import { useRouter } from 'next/router';
import { useEffect, useState } from 'react';
import { api, demoDate, requireRole, time } from '../api';
import { boardStatuses, bookingStatus } from '../board-status.mjs';
import DatePicker from '../components/DatePicker';
import ScheduleNav from '../components/ScheduleNav';

const orderLabels = { ...boardStatuses, PLANNED: 'Planned', ASSIGNED: 'Assigned', REMOVED: 'Removed' };

function TechnicianWorkHistory({ technicianId }) {
  const [jobs, setJobs] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let ignore = false;
    api(`/technicians/${encodeURIComponent(technicianId)}/work-history`).then((jobs) => {
      if (!ignore) setJobs(jobs);
    }).catch((error) => { if (!ignore) setError(error.message); });
    return () => { ignore = true; };
  }, [technicianId]);

  const now = Date.now();
  return <section aria-labelledby="work-history-heading" className="stack">
    <div>
      <h2 id="work-history-heading">All work orders</h2>
      <p className="field-note">All dates, newest booking first. Includes orders previously assigned to this technician.</p>
    </div>
    {error && <p className="message error" role="alert">{error}</p>}
    {!jobs && !error && <p role="status">Loading work history…</p>}
    {jobs?.length === 0 && <p className="field-note">No work orders assigned yet.</p>}
    {!!jobs?.length && <div className="table-scroll">
      <table className="responsive-table" role="table">
        <thead role="rowgroup"><tr role="row">{['Work order', 'Booked slot (UTC)', 'Technician status', 'Order status', 'Actual minutes'].map((label) =>
          <th key={label} role="columnheader" scope="col">{label}</th>)}</tr></thead>
        <tbody role="rowgroup">{jobs.map((job) => {
          const { workOrder, former, plannedStart, plannedEnd, actualMinutes } = job;
          const status = former ? null : bookingStatus(job, now);
          return <tr key={workOrder.id} role="row">
            <th role="rowheader" scope="row">{workOrder.summary}<div className="field-note">{workOrder.customerRef}</div></th>
            <td role="cell" data-label="Booked slot (UTC)">{plannedStart.slice(0, 10)} · {time(plannedStart)}–{time(plannedEnd)}{former && <div className="field-note">Former booking</div>}</td>
            <td role="cell" data-label="Technician status"><span className="badge" data-status={status}>{former ? 'No longer assigned' : boardStatuses[status]}</span></td>
            <td role="cell" data-label="Order status"><span className="badge" data-status={workOrder.status}>{orderLabels[workOrder.status]}</span></td>
            <td role="cell" data-label="Actual minutes">{actualMinutes ?? '—'}</td>
          </tr>;
        })}</tbody>
      </table>
    </div>}
  </section>;
}

function DailyWorkload({ technicianId, date, onDateChange }) {
  const [workload, setWorkload] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let ignore = false;
    api(`/workload?date=${encodeURIComponent(date)}`).then(({ technicians }) => {
      if (ignore) return;
      const row = technicians.find(({ id }) => id === technicianId);
      if (row) setWorkload(row);
      else setError('No schedule is available for this technician. Refresh to check the roster.');
    }).catch((error) => { if (!ignore) setError(error.message); });
    return () => { ignore = true; };
  }, [date, technicianId]);

  const shift = workload?.shifts[0];
  const now = Date.now();
  return <section className="stack" aria-labelledby="daily-workload-heading">
      <h2 id="daily-workload-heading">Daily workload</h2>
      <div className="inline"><DatePicker date={date} label="Profile date (UTC)" onChange={onDateChange} /></div>
      {error && <p className="message error" role="alert">{error}</p>}
      {!workload && !error && <p role="status">Loading daily workload…</p>}
      {workload && <>
        <dl className="order-facts">
          <div><dt>Effective shift (UTC)</dt><dd>{shift ? `${time(shift.start)}–${time(shift.end)}` : 'Day off'}</dd></div>
          <div><dt>Free time</dt><dd>{workload.freeMinutes} min</dd></div>
          <div><dt>Planned utilisation</dt><dd>{workload.utilisation}%</dd></div>
          <div><dt>Free slots (UTC)</dt><dd>{workload.freeSlots.map(({ start, end }) => `${time(start)}–${time(end)}`).join(', ') || 'None'}</dd></div>
        </dl>
        <div>
          <h2>Jobs for {date}</h2>
          {workload.jobs.length ? <ul>{workload.jobs.map((job) => {
            const status = bookingStatus(job, now);
            return <li key={job.workOrder.id}>
              <strong>{job.workOrder.summary}</strong> · {time(job.plannedStart)}–{time(job.plannedEnd)} UTC · {boardStatuses[status]}
              {job.actualMinutes != null && ` · ${job.actualMinutes} actual min`}
            </li>;
          })}</ul> : <p className="field-note">No bookings for this date.</p>}
        </div>
      </>}
  </section>;
}

function TechnicianProfile({ technician, date, revision, onDateChange, closeHref }) {
  return <section className="panel profile-panel" aria-labelledby="technician-profile-heading">
    <div className="panel-heading panel-toolbar">
      <h2 id="technician-profile-heading">{technician.name} — technician profile</h2>
      <Link className="touch-link" href={closeHref} scroll={false}>Close profile</Link>
    </div>
    <div className="pad stack">
      <dl className="order-facts">
        <div><dt>Technician ID</dt><dd>{technician.publicId}</dd></div>
        <div><dt>Status</dt><dd>{technician.active ? 'Active' : 'Inactive'}</dd></div>
        <div><dt>Skills</dt><dd>{technician.skills.map(({ name }) => name).join(', ')}</dd></div>
        <div><dt>Default hours (UTC)</dt><dd>Mon–Sat, 09:00–17:00</dd></div>
      </dl>
       {technician.active ? <DailyWorkload key={`${date}:${revision}`} technicianId={technician.id} date={date} onDateChange={onDateChange} />
         : <p className="field-note">Inactive technicians do not receive new work. Their booking history is still available below.</p>}
      <TechnicianWorkHistory technicianId={technician.id} />
    </div>
  </section>;
}

function ShiftForm({ path, onSaved }) {
  const [schedule, setSchedule] = useState(null);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [dayOff, setDayOff] = useState(false);

  useEffect(() => {
    let ignore = false;
    api(path).then((data) => {
      if (!ignore) { setSchedule(data); setDayOff(!data.shift); }
    }).catch((error) => { if (!ignore) setError(error.message); });
    return () => { ignore = true; };
  }, [path]);

  async function save(method, body) {
    setError('');
    setPending(true);
    try {
      const data = await api(path, body, method);
      setSchedule(data);
      setDayOff(!data.shift);
      onSaved();
    } catch (error) { setError(error.message); }
    finally { setPending(false); }
  }

  return <>
    {error && <p className="message error" role="alert">{error}</p>}
    {!schedule && !error && <p role="status">Loading shift…</p>}
    {schedule && <form className="stack" key={JSON.stringify(schedule)} onSubmit={(event) => {
      event.preventDefault();
      const fields = new FormData(event.currentTarget);
      void save('PATCH', { dayOff, start: fields.get('start'), end: fields.get('end') });
    }}>
      <p className="field-note" role="status">{schedule.overridden ? 'Custom shift' : 'Default schedule'}: {schedule.shift ? `${time(schedule.shift.start)}–${time(schedule.shift.end)} UTC` : 'Day off'}</p>
      <fieldset className="choices" disabled={pending}>
        <legend>Availability</legend>
        <label><input type="checkbox" checked={dayOff} onChange={(event) => setDayOff(event.target.checked)} />Day off</label>
      </fieldset>
      <div className="form-grid">
        <label>Shift start (UTC) <input type="time" name="start" defaultValue={schedule.shift ? time(schedule.shift.start) : '09:00'} disabled={dayOff || pending} required /></label>
        <label>Shift end (UTC) <input type="time" name="end" defaultValue={schedule.shift ? time(schedule.shift.end) : '17:00'} disabled={dayOff || pending} required /></label>
      </div>
      <div className="inline">
        <button disabled={pending}>Save shift</button>
        <button type="button" disabled={pending || !schedule.overridden} onClick={() => void save('DELETE')}>Restore default</button>
      </div>
    </form>}
  </>;
}

export default function Technicians() {
  const router = useRouter();
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [shiftTech, setShiftTech] = useState('');
  const [profileRevision, setProfileRevision] = useState(0);
  const [role, setRole] = useState(null);
  const [credentials, setCredentials] = useState(null);
  const [editingId, setEditingId] = useState('');
  const [notice, setNotice] = useState('');
  const date = typeof router.query.date === 'string' ? router.query.date : demoDate;
  const profileId = typeof router.query.profile === 'string' ? router.query.profile : '';
  const profile = data?.technicians.find(({ id }) => id === profileId);
  const editing = data?.technicians.find(({ id }) => id === editingId);
  const rosterLink = (profile, day = date) => ({ pathname: '/technicians', query: { date: day, ...(profile && { profile }) } });
  const setDate = (day) => { if (day) void router.replace(rosterLink(profileId, day), undefined, { scroll: false }); };
  const activeRoster = data?.technicians.filter(({ active }) => active) ?? [];
  const selected = activeRoster.find(({ id }) => id === shiftTech) ?? (profile?.active ? profile : activeRoster[0]);
  const shiftPath = selected && date ? `/technicians/${encodeURIComponent(selected.id)}/shifts/${encodeURIComponent(date)}` : '';

  useEffect(() => { setShiftTech(''); }, [profileId]);

  useEffect(() => {
    if (!router.isReady || !requireRole(router, 'MANAGER')) return;
    setRole('MANAGER');
    let ignore = false;
    Promise.all([api('/technicians/roster'), api('/skills')]).then(([technicians, skills]) => {
      if (!ignore) setData({ technicians, skills });
    }).catch((error) => { if (!ignore) setError(error.message); });
    return () => { ignore = true; };
  }, [router.isReady]);

  function updateRoster(tech) {
    setData((current) => ({ ...current, technicians: [...current.technicians.filter(({ id }) => id !== tech.id), tech]
      .sort((a, b) => a.name.localeCompare(b.name) || a.publicId.localeCompare(b.publicId)) }));
  }

  async function add(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    setError('');
    setNotice('');
    setPending(true);
    try {
      const { initialPassword, ...tech } = await api('/technicians', {
        name: fields.get('name'), skillIds: fields.getAll('skillIds'),
      });
      updateRoster(tech);
      setCredentials({ id: tech.publicId, password: initialPassword });
      form.reset();
    } catch (error) { setError(error.message); }
    finally { setPending(false); }
  }

  async function saveTechnician(event) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    setNotice('');
    setError('');
    setPending(true);
    try {
      const tech = await api(`/technicians/${encodeURIComponent(editingId)}`, {
        name: fields.get('name'), skillIds: fields.getAll('skillIds'), active: fields.has('active'),
      }, 'PATCH');
      updateRoster(tech);
      if (!tech.active) setCredentials((current) => current?.id === tech.publicId ? null : current);
      setProfileRevision((revision) => revision + 1);
      setEditingId('');
      setNotice(`Saved ${tech.name} (${tech.active ? 'active' : 'inactive'}).`);
    } catch (error) { setError(error.message); }
    finally { setPending(false); }
  }

  return <main className="shell page">
    <header className="page-header">
      <h1>Manage technicians</h1>
      <ScheduleNav page="technicians" date={date} role={role} />
    </header>
    {error && <p className="message error" role="alert">{error}</p>}
    {notice && <p className="message" role="status">{notice}</p>}
    {!data && !error && <p className="message" role="status">Loading technicians…</p>}
    {profile && <TechnicianProfile key={profile.id} technician={profile} date={date} revision={profileRevision} onDateChange={setDate} closeHref={rosterLink()} />}
    {data && profileId && !profile && <p className="message" role="status">Technician not found.</p>}
    {data && <div className="forms">
      <div className="stack">
      <section className="panel">
        <h2 className="panel-heading">Technician roster</h2>
        <div className="table-scroll">
          <table className="responsive-table" role="table">
            <thead role="rowgroup"><tr role="row"><th role="columnheader">Name</th><th role="columnheader">Technician ID</th><th role="columnheader">Skills</th><th role="columnheader">Status</th><th role="columnheader">Action</th></tr></thead>
            <tbody role="rowgroup">{data.technicians.map((tech) => <tr role="row" key={tech.id}>
              <th role="rowheader" scope="row">{tech.name}</th><td role="cell" data-label="Technician ID">{tech.publicId}</td>
               <td role="cell" data-label="Skills">{tech.skills.map(({ name }) => name).join(', ')}</td>
               <td role="cell" data-label="Status">{tech.active ? 'Active' : 'Inactive'}</td>
              <td role="cell" data-label="Action"><div className="inline">
                <Link className="touch-link" aria-label={`View profile for ${tech.name}`} href={rosterLink(tech.id)}>View profile</Link>
                 <button type="button" className="small" aria-label={`Edit ${tech.name}`} disabled={pending}
                   onClick={() => { setEditingId(tech.id); setError(''); setNotice(''); }}>Edit</button>
              </div></td>
            </tr>)}</tbody>
          </table>
          {!data.technicians.length && <p className="pad muted">No technicians yet.</p>}
        </div>
        {editing && <form className="pad stack" key={editing.id} aria-label="Edit technician" onSubmit={saveTechnician}>
          <h3>Edit {editing.name} · {editing.publicId}</h3>
          <label>Name <input name="name" defaultValue={editing.name} required disabled={pending} /></label>
          <fieldset className="choices" disabled={pending}>
            <legend>Skills</legend>
            {data.skills.map((skill) => <label key={skill.id}><input type="checkbox" name="skillIds" value={skill.id}
              defaultChecked={editing.skills.some(({ id }) => id === skill.id)} />{skill.name}</label>)}
          </fieldset>
          <label><input type="checkbox" name="active" defaultChecked={editing.active} disabled={pending} /> Active</label>
          <p className="field-note">Inactive technicians cannot sign in or receive new work. Their ID and work history are kept.</p>
          <div className="inline">
            <button disabled={pending}>Save technician</button>
            <button type="button" disabled={pending} onClick={() => { setEditingId(''); setError(''); }}>Cancel edit</button>
          </div>
        </form>}
      </section>
      <section className="panel">
        <h2 className="panel-heading">Daily shifts</h2>
        <div className="pad stack">
          <p className="field-note">Default: Monday–Saturday, 09:00–17:00 UTC. Set a different shift or day off for one technician and date.</p>
          {selected && <div className="form-grid">
            <label>Technician <select value={selected.id} onChange={(event) => setShiftTech(event.target.value)}>
               {activeRoster.map(({ id, publicId, name }) => <option key={id} value={id}>{name} · {publicId}</option>)}
            </select></label>
            <label>Shift date <input type="date" value={date} onChange={(event) => setDate(event.target.value)} /></label>
          </div>}
           {shiftPath && <ShiftForm key={shiftPath} path={shiftPath} onSaved={() => {
             if (selected.id === profileId) setProfileRevision((revision) => revision + 1);
           }} />}
        </div>
      </section>
      </div>
      <section className="panel">
        <h2 className="panel-heading">Add technician</h2>
        <form className="pad stack" onSubmit={add}>
          <label>Name <input name="name" required /></label>
          <fieldset className="choices">
            <legend>Skills</legend>
            {data.skills.map((skill) => <label key={skill.id}><input type="checkbox" name="skillIds" value={skill.id} />{skill.name}</label>)}
          </fieldset>
          <div><button disabled={pending}>Add technician</button></div>
        </form>
        {credentials && <div className="pad stack" aria-label="New technician credentials" role="region">
          <p>Copy these credentials now. The password won’t be shown again after you close this.</p>
          <label>Technician ID <input value={credentials.id} readOnly onFocus={(event) => event.target.select()} /></label>
          <label>Generated password <input value={credentials.password} readOnly onFocus={(event) => event.target.select()} /></label>
          <div><button type="button" onClick={() => setCredentials(null)}>Done</button></div>
        </div>}
      </section>
    </div>}
  </main>;
}
```

#### `web/styles.css`

```css
:root {
  --ink: #222831;
  --muted: #555f6c;
  --line: #d9dee5;
  --paper: #fff;
  --blue: #245ca6;
  --blue-dark: #1b4780;
  --danger: #912a35;
}

*, *::before, *::after { box-sizing: border-box; }
body {
  margin: 0;
  background: #f7f8fa;
  color: var(--ink);
  font: 14px/1.5 system-ui, sans-serif;
}

h1, h2, p { margin: 0; }
h1 { font-size: 1.5rem; line-height: 1.25; }
h2 { font-size: 1rem; line-height: 1.35; }
a { color: var(--blue-dark); }
button, input, select, textarea { font: inherit; }
:focus-visible { outline: 2px solid var(--blue); outline-offset: 2px; }

.shell { width: min(100% - 2rem, 1120px); margin-inline: auto; }
.site-header { background: var(--paper); border-bottom: 1px solid var(--line); padding-block: .8rem; font-weight: 650; }
.page { padding-block: 1.4rem; }
.page-header { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: .75rem; margin-bottom: 1rem; }
.actions { display: flex; gap: .9rem; flex-wrap: wrap; align-items: center; }

.button, button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 34px;
  padding: .3rem .7rem;
  border: 1px solid transparent;
  border-radius: 4px;
  background: var(--blue);
  color: white;
  cursor: pointer;
  font-weight: 600;
  text-decoration: none;
}
.button:hover, button:hover { background: var(--blue-dark); }
.danger { color: var(--danger); background: var(--paper); border-color: #d6b4b8; }
.danger:hover { background: #fff0f2; }
.small { min-height: 30px; padding: .2rem .55rem; }
button:disabled { opacity: .6; cursor: wait; }
.schedule-nav { gap: .5rem; }
.schedule-nav .button, .schedule-nav button { background: var(--paper); color: var(--blue-dark); border-color: #b9c2ce; }
.schedule-nav .button:hover, .schedule-nav button:hover { background: #eef4fc; }
.schedule-nav .button[aria-current="page"] { background: var(--blue); color: white; border-color: var(--blue); }

.panel, .message {
  background: var(--paper);
  border: 1px solid var(--line);
  border-radius: 4px;
}
.panel { min-width: 0; }
.unassigned-panel { margin-top: 1rem; }
.profile-panel { margin-bottom: 1rem; }
.pad { padding: .9rem; }
.panel-heading { padding: .6rem .9rem; border-bottom: 1px solid var(--line); }
.panel-toolbar { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: .75rem; }
.filters { display: flex; flex-wrap: wrap; align-items: end; gap: .7rem; margin-bottom: 1rem; }
.filters label { min-width: 9rem; }
.date-picker { display: grid; gap: .25rem; min-width: 0; }
.date-picker-controls { display: flex; align-items: center; gap: .3rem; }
.date-picker-controls input { width: auto; }
.date-picker-controls button { min-width: 36px; min-height: 36px; background: var(--paper); color: var(--ink); border-color: #b9c2ce; }
.date-picker-controls button:hover { background: #f0f2f5; }
.filter-bar { padding: .85rem; border-bottom: 1px solid var(--line); margin-bottom: 0; }
.availability-filters { min-width: 0; margin-bottom: 0; }
.stack { display: grid; gap: 1rem; }
.forms { display: grid; grid-template-columns: 1fr 1fr; align-items: start; gap: 1rem; }
.form-grid { display: grid; grid-template-columns: 1fr 1fr; gap: .85rem; }
.full { grid-column: 1 / -1; }

label { display: grid; min-width: 0; gap: .25rem; font-weight: 600; }
input, select, textarea {
  min-width: 0;
  width: 100%;
  min-height: 36px;
  padding: .3rem .5rem;
  border: 1px solid #b9c2ce;
  border-radius: 4px;
  background: var(--paper);
  color: var(--ink);
  font-size: 1em;
  font-weight: 400;
}
textarea { min-height: 72px; resize: vertical; }
.field-note, .muted { color: var(--muted); }
.order-facts { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 10rem), 1fr)); gap: .65rem; margin: 0; }
.order-facts dt { color: var(--muted); font-size: .88rem; }
.order-facts dd { margin: .15rem 0 0; overflow-wrap: anywhere; }
.technician-report { border: 1px solid var(--line); border-radius: .45rem; padding: .75rem; overflow-wrap: anywhere; }
.report-notes { white-space: pre-wrap; }
.compact-form { display: grid; gap: .65rem; min-width: 10rem; }
.compact-form button { justify-self: start; }
.choices { min-width: 0; border: 1px solid var(--line); border-radius: 4px; }
.choices label { display: flex; align-items: center; gap: .45rem; padding-block: .15rem; font-weight: 400; }
.choices input[type="checkbox"] { flex: none; width: 1rem; height: 1rem; min-height: 0; }
.skill-requirement { display: flex; flex-wrap: wrap; align-items: center; gap: 0 .7rem; }
.skill-requirement input[type="number"] { width: 5rem; }
.primary-order-filters { margin-bottom: 0; }
.technician-filter { margin-top: .75rem; max-width: 40rem; border-top: 1px solid var(--line); }
.technician-filter summary { cursor: pointer; padding: .55rem .25rem; font-weight: 600; }
.technician-filter-panel { display: grid; gap: .55rem; padding-bottom: .25rem; }
.technician-filter-panel p { margin: 0; }
.technician-filter-list { max-height: min(15rem, 40vh); overflow-y: auto; margin: 0; }
.technician-option { display: flex; align-items: center; gap: .45rem; overflow-wrap: anywhere; }
.technician-option input[type="checkbox"] { flex: none; width: 1.2rem; height: 1.2rem; min-height: 0; }
.candidate + .candidate { border-top: 1px solid var(--line); margin-top: .4rem; padding-top: .4rem; }
.candidate > .field-note { padding-left: 1.3rem; }
.candidate ul { padding-left: 1.1rem; margin: .25rem 0; }

.table-scroll { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; text-align: left; }
th, td { padding: .55rem .85rem; vertical-align: top; }
thead { background: #eef1f5; border-bottom: 1px solid var(--line); }
thead th { font-weight: 600; white-space: nowrap; }
tbody tr + tr { border-top: 1px solid var(--line); }
tbody tr:hover { background: #f9fafb; }
tbody th { font-weight: 600; }
.job-list { display: grid; gap: .55rem; }
.job-item { min-width: 10rem; }
.job-title { font-weight: 600; }
.inline { display: flex; align-items: center; flex-wrap: wrap; gap: .4rem; }
.time { white-space: nowrap; font-variant-numeric: tabular-nums; }
.badge {
  display: inline-block;
  padding: .05rem .32rem;
  border-radius: 3px;
  background: #edf0f3;
  color: #465160;
  font-size: .75rem;
  font-weight: 600;
  white-space: nowrap;
}
.badge[data-status="ASSIGNED"] { background: #e1edff; color: #22528a; }
.badge[data-status="IN_PROGRESS"] { background: #fff0d1; color: #794918; }
.badge[data-status="COMPLETED"] { background: #def3e7; color: #20604a; }
.badge[data-status="CANCELLED"] { background: #fce7eb; color: #8c3245; }
.badge[data-status="REMOVED"] { background: #edf0f3; color: #465160; }
.badge[data-status="EXPIRED"] { background: #fce7eb; color: #8c3245; }
.badge[data-status="INCOMPLETE"] { background: #ffe9d8; color: #823a15; }
.message { padding: .6rem .8rem; margin-bottom: .85rem; color: var(--muted); }
.message.error { color: var(--danger); background: #fff0f2; border-color: #edcad0; }

.login-page { padding-block: clamp(1.5rem, 6vw, 3.5rem); }
.login-panel { max-width: 360px; margin-inline: auto; padding: 1.25rem; }
.login-panel form { margin-top: 1rem; }
.login-panel button { justify-self: start; }
.login-panel .message { margin: 1rem 0 0; }

@media (max-width: 700px) {
  .shell { width: calc(100% - 1.25rem); }
  .page { padding-block: 1rem; }
  .page-header { align-items: flex-start; }
  .forms, .form-grid { grid-template-columns: minmax(0, 1fr); }
  .filters label { flex: 1 1 8rem; min-width: 0; }
  button, .button, .small, .touch-link, .page nav a, input, select, .choices label, .technician-option, summary { min-height: 44px; }
  .date-picker-controls button { min-width: 44px; min-height: 44px; }
  .page nav a, .touch-link { display: inline-flex; align-items: center; }
  input, select, textarea { font-size: 16px; max-width: 100%; }
  .choices input[type="checkbox"] { width: 1.2rem; height: 1.2rem; flex-shrink: 0; }
  summary { padding-block: .65rem; }
  .responsive-table, .responsive-table tbody, .responsive-table tbody tr,
  .responsive-table tbody th, .responsive-table td { display: block; }
  .responsive-table thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  .responsive-table tbody tr { padding: .65rem .85rem; overflow-wrap: anywhere; }
  .responsive-table tbody th { padding: .2rem 0 .45rem; font-size: 1.05rem; }
  .responsive-table td { padding: .25rem 0; }
  .responsive-table td:empty { padding: 0; }
  .responsive-table td[data-label]::before {
    content: attr(data-label) / "";
    display: block;
    color: var(--muted);
    font-size: .78rem;
    font-weight: 600;
  }
  .job-item, .compact-form { min-width: 0; }
}
```
