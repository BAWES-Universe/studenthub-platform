/** The text each Arabic TJ on the page stands for, in drawing order, read back through the document's ToUnicode map. */
export function arabicShown(pdf: Buffer): string[] {
  const text = pdf.toString("latin1"), map = new Map<string, string>();
  const blocks = [...text.matchAll(/beginbfchar\n([\s\S]*?)\nendbfchar/g)].map(m => m[1]!).join("\n");
  for (const m of blocks.matchAll(/<([0-9a-f]{4})> <([0-9a-f]*)>/g)) map.set(m[1]!, String.fromCharCode(...(m[2]!.match(/.{4}/g) ?? []).map(h => parseInt(h, 16))));
  return [...text.matchAll(/\/A[12] [\d.]+ Tf \[([^\]]*)\] TJ/g)].map(m => [...m[1]!.matchAll(/<([0-9a-f]{4})>/g)].map(g => map.get(g[1]!) ?? "?").join(""));
}
