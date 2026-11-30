import { Facet, type EditorState } from "@codemirror/state";
import type { GuardMode } from "./guard";

/** Facts about the open file, stored on its EditorState so every view update and the status bar can read them. */
export interface FileInfo {
  path: string;
  lang: string;
  mode: GuardMode;
  reason?: string;
  eol: "LF" | "CRLF";
  indent: { size: number; tabs: boolean };
}
const DEFAULT: FileInfo = { path: "", lang: "text", mode: "normal", eol: "LF", indent: { size: 2, tabs: false } };
export const fileInfoFacet = Facet.define<FileInfo, FileInfo>({ combine: (v) => v[0] ?? DEFAULT });
export const fileInfo = (s: EditorState): FileInfo => s.facet(fileInfoFacet);
