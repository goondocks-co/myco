import { notTombstonedSql } from '../session-read-model.js';

export const listedSessionReceiptIndex = 'idx_sessions_listed_receipt';
export const latestListedSessionReceipt = (project: string) => `SELECT s.last_received_at FROM sessions s INDEXED BY ${listedSessionReceiptIndex}
  WHERE s.project_id=${project} AND s.holds_content=1 AND ${notTombstonedSql('s')}
  ORDER BY s.last_received_at DESC LIMIT 1`;
