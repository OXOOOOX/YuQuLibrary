import pg from 'pg';
import { ingestOne } from '../../packages/domain/src/ingestion.ts';
import { cleanupOne } from '../../packages/domain/src/storage-cleanup.ts';
import { purgeExpiredDiagnosticReports } from '../../packages/domain/src/diagnostic-reports.ts';
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 3, connectionTimeoutMillis: 5000, statement_timeout: 5000 });
let stopping = false;
let nextReportPurge = 0;
process.on('SIGINT', () => { stopping = true; });
process.on('SIGTERM', () => { stopping = true; });
try {
  if (!process.env.DATABASE_URL || !process.env.MEDIA_STORAGE_DIR) throw new Error('Configuration required');
  console.log('YuQu ingestion worker ready');
  do {
    if (Date.now() >= nextReportPurge) {
      try {
        await purgeExpiredDiagnosticReports(pool);
        nextReportPurge = Date.now() + 60 * 60 * 1000;
      } catch {
        console.warn('Diagnostic report cleanup will retry.');
        nextReportPurge = Date.now() + 5 * 60 * 1000;
      }
    }
    const cleaned = await cleanupOne(pool, process.env.MEDIA_STORAGE_DIR);
    const worked = await ingestOne(pool);
    if (process.argv.includes('--once')) break;
    if (!worked && !cleaned) await new Promise(resolve => setTimeout(resolve, 2000));
  } while (!stopping);
} catch { console.error('YuQu ingestion worker stopped; check database and storage configuration.'); process.exitCode = 1; }
finally { await pool.end(); }
