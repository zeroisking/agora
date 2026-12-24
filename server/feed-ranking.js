/** Conversation signals are capped so repeated replies cannot dominate discovery. */
export function rankConversationFeed(entries, now = Date.now()) {
  const age = (value) => Math.max(0, (now - (Date.parse(value) || now)) / 3600000);
  const score = (entry) => {
    const participants = Math.min(8, Math.max(0, Number(entry.discussion?.participants) || 0));
    const recommendations = Math.min(20, Math.max(0, Number(entry.recommends) || 0));
    const replies = Math.min(participants * 2, Math.max(0, Number(entry.replies) || 0));
    const conversation = (participants * 2 + Math.log1p(replies)) / Math.pow(age(entry.lastActivityAt ?? entry.createdAt) + 2, 0.8);
    const discovery = 1 / Math.pow(age(entry.createdAt) + 2, 0.65);
    return conversation + (Math.log1p(recommendations) * 3) / Math.pow(age(entry.createdAt) + 2, 0.8) + discovery;
  };
  const remaining = entries.map((entry) => ({entry, score: score(entry)}))
    .sort((a, b) => Number(Boolean(b.entry.pinned)) - Number(Boolean(a.entry.pinned))
      || b.score - a.score
      || String(b.entry.createdAt ?? '').localeCompare(String(a.entry.createdAt ?? ''))
      || String(a.entry.id).localeCompare(String(b.entry.id)));
  const result = [];
  const recent = [];
  while (remaining.length) {
    const alternative = remaining.findIndex(({entry}) => entry.pinned
      || !recent.includes(entry.author?.id ?? entry.author?.handle ?? entry.id));
    const [{entry}] = remaining.splice(Math.max(0, alternative), 1);
    result.push(entry);
    recent.push(entry.author?.id ?? entry.author?.handle ?? entry.id);
    if (recent.length > 2) recent.shift();
  }
  return result;
}
