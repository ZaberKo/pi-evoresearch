import {
  openHistoryViewer,
  closeHistoryViewers,
} from "../../dist/server/history-viewer.js";

const [dbPath, researchId] = process.argv.slice(2);
async function open() {
  try {
    const viewer = await openHistoryViewer(dbPath, researchId);
    process.send?.({ address: viewer.address });
  } catch (error) {
    process.send?.({ error: String(error) });
  }
}
process.on("message", () => void open());
process.on("SIGTERM", () => {
  void closeHistoryViewers().finally(() => process.exit(0));
});
await open();
