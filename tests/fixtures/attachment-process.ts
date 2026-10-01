import { Store } from "../../src/store/index.js";
import { claimAttachment, releaseAttachment } from "../../src/attachment.js";

const store = new Store(process.argv[2]!);
const researchId = process.argv[3]!;
process.on(
  "message",
  async (message: { request: number; action: "claim" | "release" }) => {
    try {
      const acquired =
        message.action === "claim"
          ? await claimAttachment(store, researchId)
          : await releaseAttachment(store, researchId);
      process.send?.({ request: message.request, acquired });
    } catch (error) {
      process.send?.({
        request: message.request,
        error: (error as Error).message,
      });
    }
  },
);
process.on("disconnect", () => {
  store.close();
  process.exit();
});
process.send?.({ ready: true });
