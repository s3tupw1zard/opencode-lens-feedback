import { Plugin } from "@opencode/plugin";
import { setupFeedback } from "./feedback.js";

export default Plugin.define({
  id: "opencode-lens-feedback",
  async setup(ctx) {
    await setupFeedback(ctx);
  },
});
