import { rename } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

// A Windows reader can briefly hold the destination open during replacement.
export async function replaceFile(draft, file) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await rename(draft, file);
    } catch (error) {
      if (process.platform !== "win32" || attempt === 5 || !["EBUSY", "EPERM", "EACCES"].includes(error.code)) throw error;
      await delay(10 * 2 ** attempt);
    }
  }
}
