# Work schedule prototype

## Submission guide

- [Architecture, ER diagram, API and source walkthrough](docs/work-schedule.md)
- [SE-04 requirements, test evidence and recording plan](docs/se-04-evidence.md)
- [Interview guide, architecture rationale and submission checklist](docs/interview-and-submission.md)
- PDF copies: [technical handover](docs/SE-04-technical-handover.pdf) · [interview guide and evidence](docs/SE-04-interview-and-evidence.pdf)
- [Download the 3:21 automated walkthrough](https://raw.githubusercontent.com/gitcivilian/se04-work-schedule/main/docs/SE-04-demo.webm). It uses a copy of the seed dated in the future at the time of recording.

Verified with Node.js 22.12.0, npm 11.4.1, Docker Compose 5.7.0, PostgreSQL 16, NestJS 12.7.6, Prisma 6.19.0, TypeScript 5.9.3, Next.js 16.5.3 and React 19.3.1. Both npm lockfiles pin the dependency versions.

## Database setup

```powershell
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
docker compose up -d --wait db
npm ci
npm run db:setup
```

Run `db:setup` before starting the API. On Windows, a running API can lock Prisma's generated client files.

For an existing database, stop the API, run `npx prisma migrate deploy` and `npx prisma generate`, then rebuild the API and web app. Use the same schema override when migrating a separate demo. No reset is needed. Technicians signed in before the roster update need to sign in again.

`npm run db:reset` drops and recreates the configured development database schema and reruns the seed.

`npm run db:replace-demo` **deletes all existing demo records** (including added accounts, shifts, orders, and audit history) and repopulates them in one transaction. It is restricted to `127.0.0.1:5432/scheduler`, schema `public`.

For the assessment recording, start from a clean demo seed: it contains exactly four technicians (Alex, Blair, Casey and Drew), as specified in SE-04 §5. The four-person roster is a demo fixture, not an application limit. The manager can still create technicians as required by §3.01.

### Clean demo without resetting existing work

If you already have local data, stop the running API and run this from the project root in a fresh PowerShell terminal after installing the dependencies and starting PostgreSQL. Use a new schema name for a fresh rehearsal; an existing schema keeps its edits.

```powershell
$env:DATABASE_URL = node --env-file=.env -p "const url = new URL(process.env.DATABASE_URL); url.searchParams.set('schema', 'se04_assessment'); url.href"
npm run db:setup
npm run build
npm start
```

Start the web app as usual in a separate terminal. This uses the assessment schema for the API without changing `.env` or the original database schema. To return to your original data, stop the assessment API and start it from a terminal without the override.

## Seed data

The default schedule is **Monday–Saturday, 09:00–17:00 UTC**, with Sunday off. Managers can set custom hours or a day off for a technician on a specific date. The examples below are on **2026-01-15**. Each technician has a different skill; Alex (`tech-1`) is the electrical technician.

| Work order ID | Slot to try | Expected result |
| --- | --- | --- |
| `booked` | 10:00–11:00 | Already assigned to Alex |
| `conflict` | 10:30–11:30 | Overlaps the existing job |
| `boundary` | 11:00–12:00 | Fits at the boundary |
| `after-shift` | 17:30–18:30 | Outside the shift |

The last three work orders are seeded as unassigned; the table lists the slots to try when assigning them.

`db:setup` also seeds orders with varied statuses and dates using the same four technicians. It prints the additional dates; the four assessment fixtures remain on January 15, 2026.

Seeded usernames: `dispatcher`, `manager`, `technician` (Alex), `blair`, `casey`, and `drew`. All use the local demo password `demo1234`.

## API login

With `JWT_SECRET` set in `.env`, run `npm run build` and `npm start`.
Send `POST http://127.0.0.1:3001/auth/login` with JSON `{"username":"dispatcher","password":"demo1234"}`.
Use the returned `accessToken` in the `Authorization: Bearer <accessToken>` header for protected requests.

## Scheduling API

| Route | Role | Input |
| --- | --- | --- |
| `GET /skills` | Dispatcher, manager | No input |
| `GET /technicians` | Dispatcher, manager | Optional `workOrderId` and/or `skill` (ID or name); optional `start` and `end` together |
| `GET /technicians/roster` | Manager | Lists active and inactive technicians. |
| `POST /technicians` | Manager | `name`, `skillIds` (list). Generates a technician ID and returns the initial password only in the creation response. |
| `PATCH /technicians/:id` | Manager | Any of `name`, `skillIds` (replacement list), `active` (boolean). Uses the internal ID and keeps credentials and history. |
| `DELETE /technicians/:id` | Manager | Deactivates the technician. Resolve open bookings first. |
| `GET /technicians/:id/work-history` | Manager | All dates; include current and former bookings for the internal technician ID. |
| `GET`, `PATCH`, `DELETE /technicians/:id/shifts/:date` | Manager | Read the shift, set UTC `start` and `end` (`HH:MM`) or `dayOff: true`, or restore the default. Changes cannot strand open bookings. |
| `GET /work-orders` | Dispatcher | All orders, including completed and removed orders, with booking details |
| `POST /work-orders` | Dispatcher | `customerRef`, `summary`, `requiredSkillIds` (list), `priority`, `address`, `expectedMinutes`, optional `skillCounts` (e.g. `{"electrical":2}`). Missing counts on legacy orders default to one per skill. |
| `PATCH /work-orders/:id` | Dispatcher | Same fields as create; `releaseTeam: true` releases an assigned team and returns the order to Planned |
| `POST /work-orders/:id/assign` | Dispatcher | `technicianIds` (list), `plannedStart`, `plannedEnd` |
| `POST /work-orders/:id/reschedule` | Dispatcher | Same as assign |
| `POST /work-orders/:id/cancel` | Dispatcher | No body |
| `DELETE /work-orders/:id` | Dispatcher | Marks a planned or assigned order Removed, releases its booking, and retains audit history |
| `POST /work-orders/:id/start` | Assigned technician | No body; also retries an incomplete assignment |
| `POST /work-orders/:id/complete` | Assigned technician | Nonblank `notes` and positive integer `actualMinutes` for the current attempt |
| `POST /work-orders/:id/incomplete` | Assigned technician | `reason`; stops the current attempt without completing it |
| `GET /workload?date=2026-01-15` | All roles | UTC date; technicians see only their own jobs |

Use ISO timestamps with a time zone for slots (e.g. `2026-01-15T11:00:00Z`). Everyone on a team is booked for the same interval, which must fit each person's effective shift and be at least as long as `expectedMinutes`. Each member must contribute a required skill, and the team must meet every skill's staffing count. Cancellation is allowed only before work starts. The order completes after every member completes their part. The technician enters actual minutes at completion, separate from planned time. If retrying, enter only the current attempt’s minutes; prior incomplete attempts are timed by the server and already count toward the total. Workload excludes cancelled bookings from utilisation and checks for a shared free slot for each unassigned job.

## Tests

With PostgreSQL running and `DATABASE_URL` set in `.env`, run `npm test`. The suite migrates and seeds a temporary schema, runs the API tests, and drops only that schema. It does not reset the development data or need a separately running API.

Final verification: **29 tests passed**. To check the production frontend bundle, run `npm --prefix web ci` (if dependencies aren't installed) and `npm --prefix web run build`.

## UI

Start the API as described above. In another terminal:

```powershell
cd web
npm ci
npm run dev
```

Open `http://127.0.0.1:3000` and use a seeded login. In **Manage technicians**, enter a name and select one or more skills to create an account. Give the technician the generated ID and password shown after saving; the password cannot be retrieved later. Select **Edit** on any roster row to change the name or skills, or toggle **Active**. Deactivation and removal of skills required by open jobs are blocked until those jobs are resolved. Deactivation revokes existing tokens; reactivation restores sign-in with the same credentials but does not revive those tokens. As a **technician**, start and complete your own part from **My jobs**. The selected date defaults to the seeded demo day. Enter all schedule times in UTC.

In **Manage technicians → Daily shifts**, select a technician and date, then save custom hours or check **Day off**. **Restore default** removes the override. The dispatcher’s picker shows each matching technician’s shift and existing bookings for the proposed start date.

Managers can open **View profile** from the roster or select a technician on the **Capacity board**. The profile shows their ID, status, skills and daily workload. **All work orders** spans all dates and shows both the technician's status and the overall order status, including cancelled and former assignments. The two manager tabs preserve the daily workload date. SE-04 does not require phone numbers or other personal contact details, so the prototype does not collect them.

Dispatchers land on **Work orders**. The table defaults to oldest added first; use the sort and filters to find orders by numeric priority, added date, status, or availability on the selected schedule date. Older orders without a recorded creation date show **Unknown**. **Create order** opens a form that clears and stays open after each save. Use **Assign**, **Manage**, or **View** to open an order. **Remove order** works only before work starts; the order remains visible as **Removed**, even though its workers are released and its slot is free again.

**Availability date (UTC)** checks unassigned orders on the selected date. A job is **Fully available** if all staffing counts fit one shared slot, **Partially available** if some but not all fit, or **Not available** if nobody qualified can fit the full duration. The cell also shows the earliest fully staffed date from the selected date through 30 days later, or no opening. This check does not reserve capacity.

**Scheduled date (UTC)** filters by the actual booking date independently from availability and date added. The **Technicians** filter matches any selected teammate. Assigned workers appear by ID (for example `AL-2026-001`); **View** shows names and IDs, the planned slot, and actual timestamps, minutes and notes when recorded. New technician IDs are issued in UTC using a yearly sequence. The migration gives existing technicians IDs using the issuance year because their original creation year was not stored. Existing logins and internal booking IDs remain valid.

The order detail's **Total actual labour** adds the recorded minutes for all assigned technicians. It is not the elapsed duration of the job.

The **Work orders** date controls, **Capacity board**, manager profile and **My jobs** support the calendar and previous/next buttons. Press **← / →** when the date navigation group or its buttons have focus. Blank optional date filters use today in UTC as the starting point for their arrows. The Work orders technician picker is searchable by name or public ID; opening it does not move the other filters.

The **Capacity board** is a date-driven daily schedule with a calendar picker, separate from the **Work orders** list. There is no week or month grid. The board shows technician schedules, free time, planned utilisation and unassigned work, including why a job has no eligible slot. Dispatchers can open an unstarted order and choose **Cancel order** to free the slot while retaining the cancelled booking in history. **Remove order** is a separate action. Expired means a booking ended without a completion or incomplete report; it does not close the job. Use **Refresh** to load recent technician updates. On phones, tables stack into labeled cards and controls have larger touch targets.

Choose **Log out** on any signed-in page to clear the current tab's session and return to sign-in.
