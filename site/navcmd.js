// Direct navigation commands typed into the search box (pure function, no DOM):
//   Katha pg 25 · Katha page 25      page 25 of the Kathāmṛta Bindu collection (the number of the combined PDF)
//   Katha issue 10                   issue 10 of Śrī Kṛṣṇa Kathāmṛta Bindu
//   Story pg 25 · Story page 25      page 25 of the Pune Stories PDF
//   Story 5 · Pune Story 5           story (entry) number 5 of Pune Stories (the numbers of the PDF's own index)
// Only a query that is exactly one of these (any capitals, extra spaces) is a command; "katha about humility", "story envy" or
// "issue of pride" stay ordinary searches. The visible text of the search box is never changed by this parser.
const RULES = [
  [/^(?:katha|kathamrta|kathamrita)\s+(?:pg|page)\s+(\d+)$/i, n => ({ coll: "katha", type: "page", n })],
  [/^(?:katha|kathamrta|kathamrita)\s+issue\s+(\d+)$/i, n => ({ coll: "katha", type: "issue", n })],
  [/^(?:pune\s+)?story\s+(?:pg|page)\s+(\d+)$/i, n => ({ coll: "pune", type: "page", n })],
  [/^(?:pune\s+)?story\s+(\d+)$/i, n => ({ coll: "pune", type: "story", n })],
];
export function parseDirectNavigationQuery(q) {
  const s = String(q || "").normalize("NFKC").replace(/\s+/g, " ").trim();
  if (!s || s.length > 40) return null;
  for (const [rx, mk] of RULES) { const m = s.match(rx); if (m) return mk(parseInt(m[1], 10)); }
  return null;
}
// the first words of a command being typed: the live search waits for Enter instead of jumping away mid-sentence
export const looksLikeNavigationStart = q => /^(?:pune\s+)?(?:katha|kathamrta|kathamrita|story)\b/i.test(String(q || "").trim()) && /\b(?:pg|page|issue|\d+)\b/i.test(String(q || ""));
