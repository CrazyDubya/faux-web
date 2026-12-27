/**
 * Pagination cursors for newest-first listings.
 *
 * The cursor names the last row already returned. The ID breaks ties between
 * rows sharing a timestamp, which end-of-day postings routinely do.
 */
export function encodeCursor(row: { created_at: string; id: string }): string {
  return `${row.created_at}|${row.id}`;
}

export function applyCursor(query: string, params: unknown[], cursor: string): string {
  const [createdAt, id = ''] = cursor.split('|');
  params.push(createdAt, createdAt, id);
  return `${query} AND (created_at < ? OR (created_at = ? AND id < ?))`;
}
