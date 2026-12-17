import { createApp } from './app.ts';
import { jsonLogger } from './observability.ts';

const port = Number(process.env['PORT'] ?? 5080);
const dbPath = process.env['DB_PATH'] ?? 'data/scheduler.db';

const app = createApp({ dbPath });
app.server.listen(port, () => {
  jsonLogger({ level: 'info', message: `Listening on http://localhost:${port}`, dbPath });
});

const shutdown = () => {
  void app.close().then(() => process.exit(0));
};
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
