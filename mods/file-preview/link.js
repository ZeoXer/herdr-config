// ⌘-click on a file path in a terminal: preview it in a popup over the window.
// Only the types in mod.json's link rule come here (images, PDF, media, documents);
// code and text keep opening the usual way. Remote terminals' files pass through.

import { openOverlay, exec } from "herdr";

export async function handleLink({ link, source }) {
  if (link.kind !== "file" || !link.path || source.machine) return "pass";
  // A path printed before the file was written (or after it was removed): let Herdr say so.
  const r = await exec("test", ["-f", link.path], { timeout: 3000 }).catch(() => null);
  if (!r || r.code !== 0) return "pass";
  openOverlay({ mod: "file-preview", props: { file: link.path }, kind: "dialog", width: 0.82, height: 0.86 });
  return "handled";
}
