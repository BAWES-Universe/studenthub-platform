# M-7 operator dispositions, first version (synthetic evidence)

This is synthetic evidence for the first, dormant version of the design in `docs/lanes/cutover/M7-DISPOSITIONS.md` (GPT design PASS 6479408120 on #1191): `m4 dispose`, `m4 dispose --confirm` and the separate gate in `m4 promote`. It is **not a rehearsal on staging and not release verification**. No legacy copy is read, and nothing here authorizes a run, a promotion or the M-5 gate.

## What runs

1. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
2. **Named reviewer:** GPT Dot (#393).
3. **Real code paths:** every step is `main` from `tools/legacy-import/src/m4-cli.ts` with injected deps: `keycheck`, then `plan` and `write` pairs, then `dispose`, `dispose --confirm` and `promote`. The rules are in `tools/legacy-import/src/m4-dispose.ts`. The promotion store is `PostgresContactPromotion` from the db package's build (`@studenthub/db/import`), the one the CLI loads. The target is `postgresTarget(db.own(url), ...)`.
4. **Database scope:** each journey runs in a database of its own (`helpers/isolated-import-database`, prefix `mdsp_<run>_`, where `<run>` is `DISPOSE_RUN` or `local`). It is created on the `DATABASE_URL` server, migrated and proven fresh (nothing staged, nothing promoted) before any write. The CLI connects only through `own(url)`. The run's temporary directory is named `mdsp-<run>-`, so the harness can remove what a killed run leaves.
5. **Fixture:** two legacy candidates, `c` and `c + 1`, each with a phone and a profile handle and linked to its own principal. Two operator admins (an OIDC-verified address and an admin grant on the operator organization) and one staff member who is not an admin. Every other M-4 table is empty.
6. **Shape:** a clean first write stages both candidates. Legacy then clears `c + 1`'s values, and the next write ends `incomplete` (exit 3) with `stale.candidate_contact` 1.

## Journeys

| Journey | What it shows |
| --- | --- |
| `DISPOSE_POSITIVE` | Ordinary `m4 promote` of the incomplete write is refused `acceptedWrite`. Admin A records an `exclude` for the stale contact, admin B confirms it, and a K-6 binding names every value. `m4 promote` with the three settings exits 0 with **promoted 1**: only `c`'s principal has a promotion record and profile values; `c + 1`'s principal has neither, and is never even pending (`skipped` is empty). Asked directly, the store skips that principal as `disposed` and writes nothing. A re-run promotes nothing more. The staged rows are unchanged. No receipt carries a legacy id or a principal. |
| `DISPOSE_REFUSED` | A record that leaves a finding out, adds one or lists one twice: `dispositionMismatch`. A staff member: `operatorRole`. Another target: `dispositionWrite`, and on confirm `disposition`. The recorder confirming: `sameOperator`; staff confirming: `operatorRole`. Promotion with only some of the three settings: `dispositionConfig`; a confirmation named as the record: `disposition`. A K-6 binding with another confirmer, confirmation, report digest, write or refresh, or with an unknown field: `k6Binding`. A binding with every field right but signed by a key nobody pinned: `k6Signature`. The code's own pinned list (empty): `k6Unpinned`. The write's private report changed by one byte: `reportChanged`. A recorder who lost the admin grant after recording: confirm and promotion both refuse `operatorRole`. A confirmer who lost it after confirming: `operatorRole` at promotion, under the writer lock. Both operators are judged in one statement, so on one snapshot, at confirm and at promotion. Nothing is promoted. |
| `DISPOSE_STAGED` | The valid staged row with another digest: `stagedInput`. The valid row missing: `stagedInput`. The valid row back and the disposed row gone, so the remaining set still matches the write's digest: still `stagedInput`, because the disposition names a row that is no longer staged. Nothing is promoted. |
| `DISPOSE_LATER` | A later write with identical findings: the old gate is refused `notLatestWrite`, and the same disposition used for the new write is refused `disposition` (it covers one receipt only). Legacy then hard-deletes `c + 1`: the write reports it vanished and stale, and a record listing both findings is refused `notEligible`. Nothing is promoted. |

Unit tests (`tools/legacy-import/test/m4-dispose.test.ts`, `m4-cli.test.ts`) cover the rules apart: a stale brand link is not eligible, whether or not the entries list it; a changed promoted document or another mode is not eligible; decisions and reasons are fixed codes; and `dispose` takes only `--confirm`.

## Mutation check

`packages/db/test/import-m4-dispose-mutations.mjs` (a renamed copy of the brand delta harness, with its lifecycle, sweep, interruption and ownership controls) runs each journey alone unmutated first, then 21 mutants of the built CLI, rules and promotion store. Each must fail its named journey by its own assertion. 21 of 21 are killed:

- the gate's promoter is not told the disposed ids; pending lists a disposed principal; the store promotes a disposed principal asked for by id;
- the staged comparison keeps the disposed rows; ordinary promotion accepts an incomplete write; a disposed id need not still be staged;
- the recorder may confirm; a staff grant counts as an operator; the gate does not recheck operators under the lock, or rechecks only one of them; confirm does not check the recorder; the one operator query passes when any one qualifies;
- a changed write report still matches; a finding may be left out; a K-6 binding may carry other fields; the K-6 signature is not checked, any signature passes for a pinned key, or the gate runs with no pinned signer; an ineligible finding may be disposed; a disposition is not bound to its write.

## Boundaries

- Dormant: nothing changes for a run that does not set `M4_DISPOSITION`, `M4_DISPOSITION_CONFIRM` and `M4_K6_BINDING`. A K-6 binding counts only when an Ed25519 key pinned in code (`K6_SIGNERS` in `m4-dispose.ts`, never an env setting) signed it. No key is pinned, so the gate refuses every binding (`k6Unpinned`) until a reviewed commit pins the cutover decision's key. This tool never writes or signs a binding; the journeys inject a synthetic signer through `deps`.
- Neither `dispose` step writes to the database; promotion leaves the disposed staged rows as they are.
- Operator identity is the principal named for the run, checked in the target database (OIDC-verified address, admin grant). Authenticating the person who runs the card is the card runner's job, as for every other `m4` mode.
