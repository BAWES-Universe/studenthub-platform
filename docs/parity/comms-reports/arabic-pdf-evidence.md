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

The invoice samples, including an accented and a long company name, did not change. The ID card and certificate still leave Arabic out; that is the next part of SHU-840.

## Later fixes from review

- A glyph drawn for two texts (an Arabic-Indic `١` and an Eastern Arabic-Indic `۱` share one glyph in
  Noto Naskh) gets a second code past the font's last glyph, mapped back to the same glyph by a
  `CIDToGIDMap` stream, so the ToUnicode map gives each back as typed. Poppler now extracts `١٢` and
  `۱۲` as typed; before, both came back as whichever was drawn first. A document with no such glyph
  keeps `/CIDToGIDMap /Identity` and the same bytes as before.
- A mark typed between lam and alef (`لَا`) is now part of the ligature's text, so it extracts
  differently from a mark typed after the alef (`لاَ`).
- A number at the start of an Arabic line (`50% جيد`) stays a European number with its sign
  (UAX #9 W2 looks for an Arabic letter, and the start of a line is not one).
- Bracket pairs follow UAX #9 N0: `a (ب) ت` keeps both brackets around the word.
- A Latin-only line inside a right-to-left paragraph (a wrapped line such as `123 Excel`) is drawn in
  right-to-left word order (`Excel 123`), like the lines around it.
