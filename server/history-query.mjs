import { DatabaseSync } from 'node:sqlite';
import { queryTrafficTrend } from './history.mjs';

const db = new DatabaseSync(process.argv[2], { readOnly: true });
try {
  process.stdout.write(
    JSON.stringify(queryTrafficTrend(db, JSON.parse(process.argv[3]))),
  );
} finally {
  db.close();
}
