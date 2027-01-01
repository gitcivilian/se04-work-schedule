# SE-04 | Interview and submission guide

**Work Order Scheduling and Technician Capacity** · Candidate assessment for Neirah Tech Solution

Use this as a rehearsal and reference, not a script to memorize. The [technical handover](work-schedule.md) contains the ER model, API examples, manual walkthrough and exact source. The [evidence sheet](se-04-evidence.md) maps the original brief to observed results.

## 1. The 60-second explanation

“This app lets dispatchers book qualified technicians without double-booking them, lets technicians report their own work, and gives managers a daily view of capacity. The browser shows availability, but the NestJS API makes the final decision. For booking, it locks the order and the selected technicians in PostgreSQL, rechecks skills, staffing, shifts and overlaps, then commits the assignments and audit event together. Planning time and actual work are stored separately. In the final run, all 29 tests passed, including a race between two real HTTP requests and checks of what was actually persisted.”

## 2. Why this architecture?

| Choice | Reason and trade-off |
| --- | --- |
| One modular API, not microservices | This prototype has one business domain and one database. Booking, roster constraints and audit updates can share a transaction; splitting them between services would introduce coordination and recovery problems without improving the assessment workflow. The scheduling controller is intentionally compact; if it grows, move policy and persistence into services without changing the API contract. |
| Next.js with native inputs and tables | Separate presentation from business rules. A native calendar picker drives the daily Capacity board, and Work orders is a separate list. No week or month grid is implemented. The browser never connects directly to PostgreSQL. |
| NestJS and TypeScript | Routing, dependency injection and role guards provide one place to enforce authorization. TypeScript communicates the shapes of internal values; it does **not** validate JSON from the network, so runtime validation still happens before writes. |
| PostgreSQL, Prisma and Docker Compose | Relational keys, unique constraints and transactions fit scheduling. Prisma handles typed queries, schema and migrations; parameterized SQL is used where explicit PostgreSQL row locks are needed. Compose makes the database reproducible and a named volume persists it across normal restarts. Direct SQL writers would have to follow the same lock protocol; the app does not have a database exclusion constraint. |
| One shared interval for a team | A dispatcher books the team to attend together. This simplifies conflict checks and capacity reporting. It deliberately does not solve staggered visits, routing, travel time or cost optimization. |

**Trace a request:** `web/pages/assign.js` → `web/api.js` → the rewrite in `web/next.config.js` → `AuthGuard` in `src/auth.ts` → `ScheduleController.schedule()` in `src/schedule.ts` → Prisma transaction → PostgreSQL. The response returns through the same path; the browser refreshes the relevant views.

## 3. Explain the code through its principles

| Principle | Where to point and what to say |
| --- | --- |
| Abstraction | `slot()`, `overlap()`, `workingShift()`, `coversSkills()` and `dailyAvailability()` name business concepts. A caller says what it wants checked without repeating dates or staffing arithmetic. The `api()` helper hides bearer headers and JSON handling from page components. |
| Separation of concerns and single responsibility | React renders and filters; the API checks roles and validates operations; the database persists related records and enforces keys. `AuthGuard` is separate from scheduling. The large scheduling controller is a known maintainability trade-off, not a claim that all SOLID principles are fully implemented. |
| Encapsulation and one source of truth | `schedule()` and `progress()` own their transition rules; the UI cannot authorize or force a write. Browser availability is advisory. `overlap()` is shared across reads and writes, but the write rechecks under lock. |
| Dependency injection and test isolation | `AppModule` wires Prisma and JWT; the controller receives the client through the constructor. Tests start the real NestJS app on an ephemeral port and use a unique PostgreSQL schema, so the normal demo is untouched. |
| Least privilege and ownership | A valid JWT proves identity; endpoint role metadata grants capabilities. Progress additionally checks the assignment belongs to that technician. A manager can read workloads and manage the roster, but cannot schedule. `401` means missing or invalid authentication; `403` means an authenticated caller lacks the role or ownership. |
| State machine | Order transitions and per-worker outcomes are related but not identical. An individual can finish while the order remains In progress; all must finish for Completed. Expired is a derived display label, not a persisted transition. Started orders cannot be reassigned, removed or cancelled. |
| Referential integrity and audit trail | A composite assignment key prevents duplicate people on one order; foreign keys tie assignments to orders and technicians. `version` is incremented on writes but is not a client optimistic-lock precondition. Schedule events retain former teams and slots; manager history uses those events when the current assignment no longer exists. This is audit history, not full event sourcing or a tamper-proof ledger. |

### ACID, rollback and concurrency

| Property | What this implementation does |
| --- | --- |
| **Atomicity** | `$transaction` groups the all-or-nothing write. Assign/reschedule saves all workers, updates the order and writes the event together. A failure after removing the old assignment but before commit restores the original state. |
| **Consistency** | Runtime validation and database keys jointly preserve business invariants: correct skill counts, shift containment, ordered intervals, state transitions and referential integrity. ACID does not invent or validate the domain rules for us. |
| **Isolation** | `schedule()` at `READ COMMITTED` locks the order, then the selected technician rows sorted by internal ID using `FOR UPDATE`. Concurrent overlapping bookings share a technician lock. The second waits, checks against the committed winner and returns `409`. Shift and roster changes, and edits to an assigned order’s skill requirements, coordinate through the same technician locks. Sorted team locks reduce deadlock risk; don't claim that they make deadlocks impossible. |
| **Durability** | Once Postgres commits under its normal durability settings, an API or browser restart does not undo the write. The Docker volume preserves data across ordinary container restarts; deleting the volume, resetting the schema or losing the disk is different. |

**Why not just wrap the overlap check in a transaction?** At `READ COMMITTED`, both requests can read “no overlap” if neither first locks a row they share. Locking only the order doesn't help when they are different orders. Locking the technician before the overlap check serializes access to that technician; the conflict query runs after any wait. The server can still concurrently book different people.

**What if the process crashes mid-operation?** An uncommitted transaction rolls back; a committed transaction stays saved even if the reply never reached the browser. The code does not resume at a line of JavaScript. Refresh and inspect the stored state before retrying; there is no idempotency key or job queue. Create and assign are separate actions, so a failed booking doesn't delete a previously saved Planned order. Browser drafts are not persisted.

## 4. Scheduling and capacity: examples to explain aloud

### Half-open intervals

An existing interval `[a, b)` conflicts with a new `[s, e)` only when:

```text
a < e AND b > s
```

For an existing 10:00–11:00 slot, 10:30–11:30 conflicts, but 11:00–12:00 does not. A 17:30–18:30 slot cannot fit a shift ending at 17:00 even with no overlap. ISO timestamps carry a zone; the UI and shift rules use UTC. Slots stay within one UTC workday.

### Skill counts and the first suitable date

A request for **2 Electrical + 1 Plumbing** needs two distinct electricians in the same interval. A dual-skilled electrician may also cover Plumbing, but cannot count as two electricians. One electrician free in the morning and the other in the afternoon gives **Partially available**, not **Fully available**, if they have no shared slot. **Not available** means no relevant worker can fit the full estimated duration.

The API subtracts non-cancelled bookings from effective shifts, then checks candidate free-interval starts. If a set of free intervals can contain a shared slot, the latest start of those enclosing intervals is one candidate; no minute-by-minute scan is needed. The first full opening searches the selected UTC date plus the following 30 days. It's an indication, not a hold; concurrent changes are rechecked at booking. The schedule is a point-in-time view, not a live push feed.

- **Availability date:** when to assess unassigned jobs; does not hide orders booked on other dates. **Scheduled date:** filters actual planned slots. **Date added:** filters when orders were created.
- **Technicians picker:** search by name or public ID, select multiple people; a booking matches if it includes *any* selected person. Search changes the picker list, not the orders; selecting a person updates the orders immediately.
- **Planned utilisation:** booked scheduled minutes divided by the shift length, rounded; e.g. 60/480 rounds to 13%. A cancelled slot is ignored for capacity even though its booking stays visible.

### Estimated, actual, and elapsed time

**Estimated minutes** is the required shared calendar duration, not the number of people multiplied by minutes. A 60-minute job with two workers consumes 60 minutes on each schedule, or 120 technician-minutes. Each worker records their own actual minutes. **Total actual labour** in the order detail sums all recorded assignment minutes; the demo pump repair is **67 + 75 = 142 min**. It is not elapsed time or a cost calculation. End-to-end elapsed time, if needed, would be first actual start to last actual finish, not the maximum reported time. Incomplete attempts are timed by the server and carried forward; there is no pause/resume, so idle time between Start and Mark incomplete is not subtracted.

### Why Cancel is not Remove

**Cancel** means a planned job fell through: it retains the workers and slot for display, but frees the time. **Remove** handles an unstarted duplicate or mistake: it releases and clears the booking, marks the order Removed and keeps the former team and slot in audit. The manager's **All work orders** shows former bookings separately from current technician status. Neither action is available after work starts.

## 5. Questions to rehearse

| Interview question | Answer to adapt |
| --- | --- |
| Which rules are mandatory and where's the evidence? | SE-04 §§3–4 define workflows and rules; §6 has four acceptance criteria, listed in the evidence sheet. Show the exact-concurrency test and confirm persisted state. Phone, photo, multi-person counts and manager profile enhancement were not mandatory. |
| What if a dispatcher bypasses the form? | The API independently validates roles, status, skill counts, duration, shifts and conflicts. Browser disablement is a usability feature. Wrong skill returns `400`, overlap `409`, wrong role `403`. |
| What if a technician tries to complete someone else's job? | JWT role is necessary but not sufficient. `progress()` verifies an assignment for the authenticated technician; the request is rejected without writing state or audit. |
| Why separate public and internal technician IDs? | A readable ID such as `AL-2026-001` helps logins and screens. An atomic per-year counter enforces distinct numbers even in parallel. Internal foreign keys remain stable; older technicians received IDs in the issuance year because original registration dates weren't stored. |
| How would you scale or harden it? | First add paging/indexing and a dedicated history/query layer, then measure contention. A database-backed reservation/exclusion model could protect against other writers, but cancel semantics would need to be modeled deliberately. For production add rate limits, HTTPS, managed secrets, safer session handling, backup/restore verification, and request idempotency. |
| What can you safely change in the interview? | Change a display label in `web/board-status.mjs` and run `node --test test/board-status.test.mjs`. To demonstrate a domain change instead, add a test first and update the server helper; don't alter the strict overlap predicates merely to change a display. |
| How was AI used? | AI helped implement and review source, write documents and tests, and exercise browser checks. Explain only what you can demonstrate. See the evidence sheet for verification and limitations. |

## 6. Submission and recording checklist

1. **Repository:** Provide a working Git repository URL with reviewer access. At preparation time no commit or remote was created. Review staged files carefully before publishing; never include `.env`, database dumps, installed dependencies or real credentials. The source ZIP is an offline copy, not a substitute for the requested Git link.
2. **Documentation:** Include `README.md`, the Markdown handover, evidence and this guide. Keep the two generated PDFs as optional reader-friendly copies. The Markdown handover and repository files are the canonical copyable source.
3. **Recording:** Review the [3:21 local automated walkthrough](SE-04-demo.webm), which has no captions or voice track. It uses January 15, 2027, a future date when recorded, so new bookings do not show Expired. Add your own narration or use the [timed plan](se-04-evidence.md#recording-plan-35-minutes) to record another take if preferred. Share it separately from the source ZIP and confirm the reviewer can play it.
4. **Final check:** Run `npm test` and `npm --prefix web run build`. Confirm both URLs load, the recording plays and the repository/video links work for a reviewer who is not logged in as you. Report actual incomplete items rather than implying they shipped.

### Submission message to customize

> Subject: SE-04 submission — [Your name]  
> Repository: [reviewer-accessible URL]  
> 3–5 minute walkthrough: [reviewer-accessible video URL]  
> Setup, sample credentials and test commands are in the README. The handover contains the ER diagram, API examples and architecture rationale; the evidence sheet maps acceptance criteria to test results. The latest test run passed 29/29. AI/tool assistance is disclosed in the evidence sheet.
