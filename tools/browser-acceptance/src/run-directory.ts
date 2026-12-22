import { mkdir, mkdtemp } from "node:fs/promises";
import path from "node:path";

/**
 * A new, empty directory for one run, created beneath `output`. `output` is created if it is missing and is otherwise
 * left as it is: nothing in it is removed or overwritten, so a mistaken path can never lose the checkout or earlier
 * evidence. Each call gets its own directory (`<prefix><random>`), so runs never write over each other.
 */
export async function freshRunDirectory(output: string, prefix = "run-"): Promise<string> {
  if (!/^[a-z0-9-]{1,32}$/.test(prefix)) throw new Error("run directory: bad prefix");
  const parent = path.resolve(output);
  await mkdir(parent, { recursive: true });
  return mkdtemp(path.join(parent, prefix));
}
