# SE-04 submission evidence

Use the [README](../README.md) for setup, dependency versions, seeded credentials and reset instructions. The [handover](work-schedule.md) includes the ER diagram, permission matrix, API examples and overlap/locking rationale. The [interview guide](interview-and-submission.md) explains the principles behind each layer and includes a final submission checklist.

## Requirements and verification

Run `docker compose up -d` and `npm test` from the project root after installing dependencies and configuring `.env`. The suite runs against an isolated PostgreSQL schema and drops only that schema. Latest run: **29 passed, 0 failed, 0 skipped**. Integration cases below are in [`test/schedule.test.cjs`](../test/schedule.test.cjs); browser checks use the [manual walkthrough](work-schedule.md#7-manual-test-walkthrough).

The final `npm --prefix web run build` passed. The suite consists of **22 real API/PostgreSQL integration tests** and **7 frontend helper tests**. The test command emitted non-blocking Prisma configuration and Node CommonJS/ES module warnings. The final test run did not reset or reseed the live demo schema.

| Brief section | Mandatory scope and where it is verified |
| --- | --- |
| §2.1 / §3.01 | Technician creation and maintenance, skills, shifts and order fields, including duration and address: ROSTER-01/02, daily shift and order validation tests; manual walkthrough C/E. |
| §3.02 | Date-driven daily Capacity board with calendar picker and a separate Work orders list; assign/reschedule, skill and shift validation: AC-02, AC-03 and manual walkthrough A–C. |
| §3.03 | Status transitions, required completion notes and actual minutes, and separate planned time: AC-04, VAL-01 and walkthrough D/F. |
| §3.04 | Interval overlap and atomic concurrency control: AC-01 and AC-02, including before/after snapshots. |
| §3.05 | Daily workload and scheduling audit: BOARD-01, AC-01, AC-04 and the capacity checks in walkthrough A/C. |
| §4 | Roles and assignment ownership, endpoint contract, half-open intervals, UTC, state and version: ROLE-01, VAL-01, AC-02 and the technical handover. |
| §5 | Repeatable four-technician fixtures and reset instructions: README and walkthrough setup. The seed has exactly four technicians; varied orders use the same roster. |
| §§6–8 | The acceptance table below records preconditions, actions, expected and observed results. Failure-path API checks inspect persisted state; browser-only checks are labelled. |

| Test ID / brief | Preconditions | Action / input | Expected result | Observed result / outcome |
| --- | --- | --- | --- | --- |
| AC-01 / §6.01 concurrency | Two Planned orders; Alex is free 13:00–14:00 on Jan 15 | Send two independent HTTP assignment requests concurrently for Alex and that interval | One wins; the other conflicts and leaves no partial write | `201` and `409`; winner has one assignment and one event; loser’s persisted snapshot is unchanged. **Pass** |
| AC-02a / §6.02 boundary | Alex has 10:00–11:00 booked | Assign `boundary` from 11:00–12:00 | Exact adjacency is accepted and audited | `201`; DB changed Planned → Assigned, with start 11:00 and an ASSIGN event. **Pass** |
| AC-02b / §6.02 shift and §7 overlap | Same seeded workday; Alex’s shift ends at 17:00 | Try `after-shift` at 17:30–18:30, then test `conflict` at 10:30–11:30 | Both rejected without changes | `400` for outside shift, `409` for overlap; both order snapshots unchanged. **Pass** |
| AC-03 / §6.03 qualification | Electrical order; Alex is qualified, Blair has only Plumbing | Query eligible technicians for 13:00–14:00, then force Blair through the API | Blair excluded from candidates and rejected on write | Only Alex returned; forced assignment returned `400`; persisted order, assignments and events unchanged. **Pass** |
| AC-04a / §6.04 cancellation | Assigned order occupies Alex’s 15:00–16:00 slot; replacement is Planned | Attempt the replacement, cancel the original, then retry the replacement | Initially conflict; cancellation frees an hour and the replacement can use the exact slot | First `409` leaves the replacement unchanged; cancel `201` retains the original assignment and adds a CANCEL event; free time increases 60 minutes; second assignment `201`. **Pass** |
| AC-04b / §6.04 completion | Two-skill booking with both members started and one prior incomplete attempt | Complete with reported 50 and 33 minutes plus notes | Preserve reported actuals separately; only final completion closes the order | Both `201`; database retains planned times, actual timestamps, notes, cumulative minutes and the reported attempt values in audit. **Pass** |
| SEED-01 / §5 fresh demo | Empty assessment schema | Run `npm run db:setup`, inspect fixtures in PostgreSQL, and open the dispatcher board for 2026-01-15 | Exactly four skilled technicians on 09:00–17:00 shifts, Alex booked 10:00–11:00, and three unassigned test requests | Database and browser showed Alex, Blair, Casey and Drew and the expected booking and requests. Scheduling outcomes were tested separately by AC-02a/b. **Pass** |
| VAL-01 / §2.3, §7 | Alex has started `booked` | Complete with missing notes, missing minutes or invalid minutes; then try with Blair’s token | `400` for invalid fields; `403` for Blair; no change | All returned the expected status, and the DB snapshot was unchanged. **Pass** |
| ROLE-01 / §4, §7 | Manager is logged in; `conflict` is Planned | Send an assignment request as manager; view the board as manager | API denies assignment and the UI presents no scheduling controls | API returned `403`; browser showed the unassigned list without Assign or Manage links. **Pass** |
| ROSTER-01 / §2.1 | Manager and dispatcher accounts; technician with an open Electrical booking | Edit name and skills; try a protected skill removal and deactivation; cancel the booking, then deactivate and reactivate | Safe edits persist; invalid changes leave the account and booking intact; existing credentials work after reactivation but old sessions stay revoked | Safe edits returned `200`, protected edits `409`, dispatcher edits `403`. Identity, history and credentials stayed intact. Old token returned `401` after reactivation. **Pass** |
| ROSTER-02 / §2.1, §3.02 | Booked electrician also has Plumbing; the order currently needs only Electrical | In parallel, remove Plumbing from the technician and make the order require Plumbing | Both incompatible changes cannot succeed | One `200` and one `409`. The saved technician still covers the saved requirements, and the assignment is unchanged. **Pass** |
| BOARD-01 / §2.4 | Orders requiring a common slot and a 481-minute job | Query workload; in browser select **Not assigned** | API reports availability and reason; board exposes the unassigned list | API returned `full`, `partial`, and `none` across the workload cases, with no opening for the 481-minute job. Browser showed the unassigned table and dispatcher actions. **Pass** |
| STAFF-01 | Two electricians have disjoint Monday shifts and overlapping Tuesday shifts | Request a two-electrician order and attempt assignment/reschedule with only one electrician | Monday is partial; Tuesday is the first full opening; understaffed writes leave no change | Workload returned Tuesday as the first full opening. Understaffed writes returned `400` and the booking/audit snapshot was unchanged. **Pass** |
| UI-01 / §2.3 | Dispatcher views an unstarted order; Alex views a started order | Inspect **Cancel order** and the completion form | Cancel is offered; empty notes and minutes block completion | Browser showed Cancel and required notes and positive minutes. The mutations themselves were verified by AC-04a/b in PostgreSQL, not submitted against the live demo during this browser check. **Pass** |

Related coverage: §2.1 / §3.01 — manager roster, shifts and order-creation tests; §2.2 / §3.02–04 — AC-01–04 and pre-start reschedule coverage; §3.05 / §4 — workload, audit, validation and permission checks; §5 — the seed and reset steps in the README. Browser-only checks cover role-specific controls, native form validation, and filter display; automated tests verify the underlying permissions and persistence.

Manager profile (optional usability feature): Browser-verified that the manager tabs preserve the UTC date and show the correct active tab. The all-date profile was also verified using Alex, one of the four submission technicians. No personal contact fields are required by §2.1 or §3.01.

Manager roster browser check: Opened **Edit Alex** in the four-person assessment demo. Deactivation of the booked technician was rejected and the form stayed open. A rename saved and displayed in the roster; the original name was then restored. Reactivation and token revocation were verified in the isolated API test (ROSTER-01).

Manager work history: Automated coverage verifies that current, cancelled, removed, and reassigned work spans dates, unrelated work is excluded, and non-manager access is denied. Browser verification showed Alex's completed, cancelled, and expired jobs while the daily workload displayed a different date.

Final browser smoke check: Verified dispatcher login on the rebuilt frontend, `POST` as the form's fallback method, **142 min** total actual labour for the completed pump repair (individual reports of 67 and 75 minutes), and a dash for an order with no recorded actuals. These were read-only checks of the live demo.

## Assumptions and known limitations

- All schedule dates and times are UTC. Slots fit within one technician workday. Default hours are Monday–Saturday, 09:00–17:00; a manager may override a date.
- The calendar picker browses the daily schedule; there is no separate week or month grid. An open job blocks removal of any skill it requires from its assigned technician, even when a teammate could cover it.
- A team uses one shared slot and covers all required skills. Availability is a point-in-time estimate, not a reservation. Historical expired bookings still consume their original planned time unless cancelled or removed; expiry changes display only.
- Technicians report completion minutes; an incomplete attempt is timed by the server and carried forward on retry. The prototype does not independently verify self-reported minutes.
- Designed for a local fictional demo, not a production deployment. It does not include password recovery, MFA, or an external identity provider. Demo credentials must not be reused in a real deployment.

## Recording plan (3–5 minutes)

The standard reproducible seed uses **2026-01-15 UTC**. The recorded walkthrough uses **2027-01-15 UTC**, which was in the future when recorded, with the same four technicians, hours, and test slots. The repository seed was not changed. If your working data has been edited, follow the separate assessment schema setup in the README.

1. **0:00–0:35:** Sign in as dispatcher; show the Capacity board, filters, Alex’s seeded slot, and unassigned work.
2. **0:35–1:35:** Show the overlap and after-shift requests being rejected, then assign the 11:00 boundary order. Show the capacity change.
3. **1:35–2:30:** Reschedule the boundary order before start, cancel it, and show that capacity is released. Book a new Electrical order in the freed slot.
4. **2:30–3:25:** Sign in as Alex, start that job, attempt completion without notes, then enter notes and actual minutes and finish. Show actual minutes separate from the planned slot.
5. **3:25–4:15:** Show the automated race and persisted-state tests and briefly explain the transaction lock and half-open rule. Optionally show the manager’s read-only board.

**Recording:** [SE-04-demo.webm](SE-04-demo.webm) is a verified 3:21 local screen recording of the running app in a clean, isolated four-technician schema. It is automated, without captions or voice narration, and shows date and time entry using visible keystrokes. The new bookings do not appear Expired. It includes overlap and after-shift rejections, the successful boundary booking, cancellation and slot reuse, technician completion, and the resulting order statuses from a real two-request race checked in PostgreSQL. Wrong-skill rejection is covered separately by AC-03.

**Submission items still open:** Share reviewer-accessible links for the Git repository and the video. No files have been committed or pushed, and the video has not been uploaded. Do not submit `.env` or real credentials.

## AI/tool assistance disclosure

OpenCode and its AI coding assistant helped implement and review source code, write tests and documentation, audit the brief, exercise browser and shell checks, and automate the local walkthrough recording. Verification included the isolated PostgreSQL suite, the production Next.js build, source-listing comparison, browser checks, and video playback. Review and final submission remain the candidate’s responsibility.
