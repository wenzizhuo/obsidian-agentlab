import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

const NO_NOTES_MESSAGE = "No shared notes yet.";

export function getNotesPath(projectRoot = process.cwd(), stateDir?: string): string {
  return stateDir ? join(stateDir, "notes.txt") : join(projectRoot, ".agentdeck/state", "notes.txt");
}

export async function appendNote(
  text: string,
  projectRoot = process.cwd(),
  stateDir?: string,
): Promise<void> {
  const notesPath = getNotesPath(projectRoot, stateDir);
  await mkdir(dirname(notesPath), { recursive: true });
  await appendFile(notesPath, `${text}\n`, "utf8");
}

export async function readNotes(projectRoot = process.cwd(), stateDir?: string): Promise<string> {
  try {
    const contents = await readFile(getNotesPath(projectRoot, stateDir), "utf8");
    return contents.trimEnd() || NO_NOTES_MESSAGE;
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return NO_NOTES_MESSAGE;
    }

    throw error;
  }
}
