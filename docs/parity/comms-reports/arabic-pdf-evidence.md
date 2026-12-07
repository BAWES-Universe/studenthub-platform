# Arabic in the evaluation PDF: extraction and side-effect evidence (SHU-840)

Recorded 3 December 2026 against PR #848, on the branch head that adds this file. The tests in
`packages/reports/test` pin the drawing; this page records what the tests cannot run in CI: two
real text extractors reading the PDF, and the other PDFs that share the writer compared byte for
byte with `main` (merge base `b48e66d3`).

## What a reader gets back from the text

The sample evaluation has a mixed name (`علياء Alia`), an Arabic question, an Arabic-only
answer, a mixed answer with a time and a Latin word, and an answer with Arabic-Indic decimal and
grouped numbers (`١٢٫٥`, `١٬٢٣٤`).

**Poppler `pdftotext` 24.02.0** (the engine behind Evince, Okular and most Linux viewers), default mode.
It returns base Arabic letters (77 of them, no presentation forms), every word in reading order,
each right-to-left run wrapped in U+202B/U+202C embedding marks so it displays correctly:

```
About: ‫ علياء‬Alia
‫ هل يرحب بالعميل؟‬.1
‫ممتاز‬
Excel ‫ ويستخدم‬8:30 ‫يصل الساعة‬
‫ الدرجة‬.3
‫ دينار‬١٬٢٣٤ ‫ والمبلغ‬٢٠ ‫ من‬١٢٫٥ ‫الدرجة‬
```

The numbers come back whole: `١٢٫٥` and `١٬٢٣٤`, not split at their separators.

**pdfminer.six 20260107.** It also returns base letters only (no presentation forms), but it does
no bidirectional reordering, so it gives right-to-left text in drawing order (`ءايلع` for
`علياء`). That is how it reads any PDF whose text is drawn in visual order.

So the claim is narrow: the ToUnicode map gives back the letters the person typed, and a
bidi-aware extractor such as Poppler gives them back in reading order. The tests
(`arabicShown` in the `EVALPDF_SCRIPT` tests, `REPORTS_PDF_ARABIC`) read the ToUnicode map in
drawing order: they pin the glyph-to-letter mapping, not what a given viewer selects or searches.

## The other PDFs that share the writer

The PDF writer now measures Helvetica characters above ASCII (accented letters, the em dash, the
ellipsis used to cut a long name) with their real widths; before, each counted as wide as `n`.
That changes where a centred line starts and where a too-long name is cut, so those PDFs are not
byte-identical. A PDF whose text is all ASCII is byte-identical, and so is one whose only other text is Arabic
that the ID card, certificate or invoice still leaves out. SHA-256 (first 12 hex) of each sample:

| Sample | main | this PR | Same bytes |
|---|---|---|---|
| ID card, Latin name (test fixture) | ea9e6675cfe5 | ea9e6675cfe5 | yes |
| ID card, Arabic name (test fixture) | 092fc3138ba6 | 092fc3138ba6 | yes |
| ID card, long Latin name (cut with …) | ddb48a3eae1a | ee8f7eb3fe71 | **no** |
| ID card, accented name | 53871e2344f6 | 412c1cc33add | **no** |
| ID card, long accented name | ba20b4f383d3 | 642b1556d012 | **no** |
| Certificate, Latin (test fixture) | ec28be7a7b6d | ec28be7a7b6d | yes |
| Certificate, mixed Arabic (test fixture) | ec28be7a7b6d | ec28be7a7b6d | yes |
| Certificate, long Latin name | eef16ed76b39 | 4672bcd131ca | **no** |
| Certificate, accented name | bb28aacf8e69 | 8f9ceff64f4a | **no** |
| Invoice, Latin (test fixture) | a3dc0f98a441 | a3dc0f98a441 | yes |
| Invoice, Arabic company (test fixture) | b61ae3e416e9 | b61ae3e416e9 | yes |
| Invoice, long company name | add19157e34d | add19157e34d | yes |
| Invoice, accented company | 85c9e0355519 | 85c9e0355519 | yes |

The differences are only the x position or the cut point of the affected line, for example:

- ID card, `José Ñúñez`: same text, starts at 43.193 pt instead of 43.529 pt (Ñ is 722/1000 wide, not 556).
- ID card, a long name cut to fit: `…Al-Sabah A…` instead of `…Al-Sabah Al…`. The ellipsis is 1000/1000
  wide, not 556, so main's cut line ran about 3 pt wider than it measured.
- Certificate, a company with an em dash: starts at 126.897 pt instead of 131.565 pt, so it is centred.

The invoice samples, including an accented and a long company name, did not change. The ID card and certificate left Arabic out at the time; they print it since SHU-880 (below).

## Later fixes from review

- A glyph drawn for two texts (an Arabic-Indic `١` and an Eastern Arabic-Indic `۱` share one glyph in
  Noto Naskh) gets a second code past the font's last glyph, mapped back to the same glyph by a
  `CIDToGIDMap` stream, so the ToUnicode map gives each back as typed. Poppler now extracts `١٢` and
  `۱۲` as typed; before, both came back as whichever was drawn first. A document with no such glyph
  keeps `/CIDToGIDMap /Identity`. Its bytes match the earlier head only if none of the other fixes
  in this list touch it either.
- A mark typed between lam and alef (`لَا`) is now part of the ligature's text, so it extracts
  differently from a mark typed after the alef (`لاَ`). Such a document still keeps
  `/CIDToGIDMap /Identity`, but its ToUnicode map changes, so its bytes do too.
- A number at the start of an Arabic line (`50% جيد`) stays a European number with its sign
  (UAX #9 W2 looks for an Arabic letter, and the start of a line is not one).
- Bracket pairs follow UAX #9 N0: `a (ب) ت` keeps both brackets around the word.
- A Latin-only line inside a right-to-left paragraph is drawn right to left like the lines around it.
  That only shows where the line mixes numbers and words: `123 Excel` is drawn `Excel 123`, while
  `Foo Bar` keeps its order, because a run of Latin words stays left to right inside the line.

## ID card and certificate print Arabic (SHU-880)

Recorded 6 December 2026 against `main` at `a8b34a22`. The name, company and store on the ID card
and the experience certificate now print in Latin and Arabic, through the same writer as the
evaluation PDF. Before, the ID card printed only a name it could draw in Helvetica, and the
certificate dropped every non-Latin letter. A letter neither font has (an emoji, say) is still left
out, and the gap it leaves is closed. A long Arabic name is cut with an ellipsis at its left end,
where a right-to-left line ends.

The same change fixes one thing in the writer. Each lam-alef ligature's text was stored in typed
order inside a line drawn right to left, so Poppler, which reverses the line, read it backwards:
`سلام` came out as `سالم` and `الأفنيوز` as `األفنيوز`. This hit every Arabic PDF since #848,
including the evaluation PDF. The ligature's text is now stored backwards like the rest of the
line. Poppler `pdftotext` 24.02.0 now reads `سلام`, `لا`, `علاء الأفنيوز` and `لَا` as typed. It
reads the ID card as `علي محمد` / `مركز سلطان` / `الأفنيوز`, and the certificate as
`Alia علياء Badr` / `مركز سلطان` / `الأفنيوز`.

SHA-256 (first 12 hex), `main` against this change:

| Sample | main | this change | Same bytes |
|---|---|---|---|
| ID card, Latin name | ea9e6675cfe5 | ea9e6675cfe5 | yes |
| ID card, long Latin name (cut with …) | 50a0a20f0364 | 50a0a20f0364 | yes |
| ID card, accented name | 412c1cc33add | 412c1cc33add | yes |
| ID card, no placement | 9bad9a6bb6fe | 9bad9a6bb6fe | yes |
| ID card, Arabic name, company and store | 165831a4db1a | 2bafdc2acfb4 | **no**, now prints the Arabic |
| Certificate, Latin | ec28be7a7b6d | ec28be7a7b6d | yes |
| Certificate, long Latin | 366af805c4a5 | 366af805c4a5 | yes |
| Certificate, accented name | 8f9ceff64f4a | 8f9ceff64f4a | yes |
| Certificate, Arabic name, company and store | c006d63ba811 | e28688e99c70 | **no**, now prints the Arabic |
| Invoice, Latin | 7e624788c8d6 | 7e624788c8d6 | yes |
| Invoice, Arabic company (`شركة`, `شركة السلام`) | b61ae3e416e9 | b61ae3e416e9 | yes, the invoice still leaves Arabic out |
| Evaluation, Latin | 7b6f2e2f42ed | 7b6f2e2f42ed | yes |
| Evaluation, Arabic with no lam-alef | 25c9db502f60 | 25c9db502f60 | yes |
| Evaluation, Arabic with lam-alef (`خلال`) | bbb6a8a3fe99 | 0cd36e9d3201 | **no**, lam-alef's stored text |

The tests pin this (`REPORTS_ID_CARD_PDF`, `REPORTS_CERTIFICATES`, `REPORTS_PDF_ARABIC`), and
`packages/reports/test/arabic-pdf-mutations.mjs` kills six more mutants (23 in all): lam-alef stored in
typed order, a gap left where a letter was dropped, an Arabic name left off the ID card, and the ID
card company, certificate name or certificate store printed in Latin only.
