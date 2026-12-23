# How to review StudentHub

## One request, two settlements

[Play the full browser recording](evidence/job-to-pay-and-invoice.mp4) or run [the same assertions](../e2e/handoff.spec.mts). A single browser tab stays open throughout. All data is synthetic.

1. Administration finds Bayt Roasters in the directory. An owner at its Salmiya store opens a Guest host request. Look for **R-1043**.
2. Noor applies with enrollment proof. Operations assigns Mariam. Recruitment uses the palette to inspect the same application and offers the shift. Noor accepts.
3. Noor clocks in, clocks out, records 4.75 hours and requests 15 minutes more. Operations checks the store record and corrects it. The employer approves five hours. A separate operations step verifies them for finance.
4. The preparer reviews five hours at 3.000 KWD. Another person authorizes the 15.000 KWD line. File readiness, dispatch, acknowledgment and reconciliation are separate decisions.
5. Billing reviews and issues INV-1043 for five hours at a client rate of 5.250 KWD. The employer acknowledges the 26.250 KWD invoice and reports a transfer. Billing records and matches it. The employer confirms the statement. The last view shows Noor’s own 15.000 KWD.
6. Compare the two filters at the top of Billing. One finds workers already paid with an open customer balance. The other finds settled clients with worker pay still outstanding. Neither side settles the other.

## Screens

| Viewport | Light · English | Dark · English | Light · العربية | Dark · العربية |
| --- | --- | --- | --- | --- |
| 1440 × 922 | [View](evidence/1440-en-light.jpg) | [View](evidence/1440-en-dark.jpg) | [عرض](evidence/1440-ar-light.jpg) | [عرض](evidence/1440-ar-dark.jpg) |
| 390 × 844 | [View](evidence/390-en-light.jpg) | [View](evidence/390-en-dark.jpg) | [عرض](evidence/390-ar-light.jpg) | [عرض](evidence/390-ar-dark.jpg) |
| 320 × 630 | [View](evidence/320-en-light.jpg) | [View](evidence/320-en-dark.jpg) | [عرض](evidence/320-ar-light.jpg) | [عرض](evidence/320-ar-dark.jpg) |

[Employer](evidence/owner.jpg) · [Recruitment](evidence/recruiter.jpg) · [Operations](evidence/ops.jpg) · [Support](evidence/support.jpg) · [Directory](evidence/admin.jpg) · [دليل المؤسسات](evidence/admin-ar.jpg) · [Payroll](evidence/payroll.jpg) · [Billing](evidence/billing.jpg)

![Recruiter reviewing a submitted application](evidence/recruiter.jpg)

## What to challenge

| Test | Observed in the synthetic browser |
| --- | --- |
| [Access](../e2e/access.spec.mts) | Find an organization using Arabic digits. Browse stores, inspect a grant, invite, cancel and revoke. Revocation returns 403. A foreign scope, empty grants, multiple contexts, 401 resume, bilingual reference edits and an exception with an owner have separate outcomes. |
| [Employer](../e2e/employer.spec.mts) | Ordinary entry, draft privacy, new request, 503 with fields intact, switch company and branch, stale link, Sadu draft with human review, revoke and delegate denial. |
| [Queue](../e2e/resume.spec.mts) | Ctrl+K from R-1018 to R-1015, exact scroll and focus on Escape. Keyboard review, notification and Back, cross-queue filter recovery, unassigned 404, one application after retry, case escalation and retry of a contact note. |
| [Arabic phone](../e2e/phone.spec.mts) | Touch at 320 × 568 and 390 × 844. Discovery, empty filters, public link, enrollment consent, recruiter receipt, offer, placement, ٤٫٧٥ hours, correction and pay support. Missing and offline documents, withdrawal and dark direct return also covered. |
| [Finance](../e2e/finance.spec.mts) | Refuse a mismatched bank amount. Record a failed transfer, review a reversal under a second identity, preserve the original receipt. Keep a draft private, issue, dispute, credit one line, match two receipts and reject a duplicate reference. |
| [End to end](../e2e/handoff.spec.mts) | The same R-1043 survives the six workspaces. The employer cannot see worker pay. The worker cannot see client charges. No external request or browser error in this run. |
| [Layout](../e2e/gallery.spec.mts) | Check visible layout widths and navigation in both languages for all ten identities. Capture discovery in both themes. This does not substitute for device, screen-reader or native Arabic usability testing. |

[Unit tests](../test) cover guards and projections, duplicate applications, salary input and CSV validation, agent-independent domain logic, roster changes, invoice math, unsupported transitions and private fields. See the [screen map](coverage.md) for target-family coverage. A passing flow confirms only the tested fixture states. The preview simplifies each request to one focal applicant and one shift. There is no live proof of any flow.

## Speed and evidence

A clean install used Node 24.24.0, React 19.3.1, Vite 7.3.8, Chromium 158 headless on Linux and Playwright 1.66.1 for the recorded evidence. The review branch pins @playwright/test to the repository’s Playwright 1.64.1 so the CI installer and runner agree on Chromium revision 1248. The revision changes only the test harness and leaves the built app assets identical. Workspace typecheck, zero-warning lint, 31 unit tests and the production build passed. Checks cover this workspace with the root npm dependency graph. The full backend suite was outside this isolated run.

The first warm check missed the target at 142.5 ms for opening and 170.4 ms for searching. The palette now keeps the query in place, uses a normalized bilingual index and avoids backdrop blur. The [repeatable measurement](../e2e/search.spec.mts) runs against 535 contexts. It discards five warm-ups, then records 30 lookups with changing IDs, one browser worker and a 1366 × 850 viewport. It uses page-clock intervals from synthetic key or input dispatch through two animation frames and verifies focused input or the expected first match. Values are browser-side proxies. They exclude hardware input latency and remote calls.

| Warm operation | Median | p95, nearest rank | Target |
| --- | ---: | ---: | ---: |
| Open and focus the palette | 34.4 ms | 54.5 ms | ≤100 ms |
| Search and show the right organization | 29.9 ms | 33.8 ms | ≤100 ms |

[Sorted samples](evidence/search.json) include a separate repeat under parallel suite load. No field telemetry was collected. Production p75 LCP ≤2.5 s and INP ≤200 ms remain unmeasured. The goal of 30% faster median task completion with no error increase is also unmeasured.

## Interaction benchmarks

These are task comparisons with published interaction patterns. No competitor or legacy completion time has been inferred.

| Reference | StudentHub task and acceptance check |
| --- | --- |
| [Linear search](https://linear.app/docs/search) | From an assigned queue, jump to a different applicant and escape. Require the same active element and scroll offset, even when columns reflow. |
| [Discord Quick Switcher](https://support.discord.com/hc/en-us/articles/115000070311-Quick-Switcher) | Jump by record code or workspace. Switching stores must replace the previous scope. A notification should open its subject and preserve a route back. |
| [Zendesk context panel](https://support.zendesk.com/hc/en-us/articles/4408836526362-Using-the-context-panel) | Open a support case and see the allowed record, next step, owner and history together. Escalate, resolve and reopen without inventing a sent message. |
| [Notion sidebar](https://www.notion.com/help/navigate-with-the-sidebar) | Find a store from its parent or its identifier. Return through recents without a flat selector or an elevated default. |
| [Typeform page flow](https://help.typeform.com/hc/en-us/articles/34108475263380--Add-one-or-more-questions-to-a-page) | Reuse the profile and show only the relevant document question. Keep review and consent before submission. For payroll, retain a simultaneous view of related amounts and errors. |
| [Legacy StudentHub employer navigation](../../../docs/parity/ui-journeys/employer.md#L90-L97) | From the staff tab the legacy path is Requests, then Add new request. From the new employer landing it is New request. That removes one activation for those starting states. Starting directly on legacy Requests also takes one. |
| [Pinned workspace](../../../docs/workspace-navigation.md) | The source describes an initially unselected context. Preview an ordinary role landing, explicit chooser and valid deep-link return separately. Live sign-in is still constrained to Profile in the pinned gateway. |

For a fair comparison, counterbalance task order with experienced and new users in each locale. Keep starting state, dataset, viewport and task wording constant. Record the time to the intended reader’s verified outcome, completion rate, wrong-record attempts, duplicate actions, denied actions and lost queue position. Report completion times and failures together. Require median preview time ≤70% of the matched baseline with no increase in error rate. Any leaked field, lost focus or context, duplicate write or incorrect settlement blocks acceptance.

## Design language

The pass on discovery links a shift to the person doing it. Its lime edge is reserved for the spotlight. Operational queues spend that visual space on work and exceptions. The ink-on-pearl light theme and cool navy dark theme use the same [tokens](../src/base.css). Indigo marks navigation and primary actions. Labels accompany mint, amber and rose statuses. Manrope and Noto Sans Arabic use tabular amounts and directional isolation for IDs. Desktop side panes reuse the same detail content as a full-screen phone view. Reduced motion disables the entrance transitions. The flask stays outside product navigation.
