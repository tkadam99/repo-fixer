export interface Chunk {
  repo: string;
  path: string;
  startLine: number;
  endLine: number;
  kind: string;
  symbol?: string;
  text: string;
}

export interface SourceFile {
  path: string;
  text: string;
}

export interface Chunker {
  name: "naive" | "ast";
  chunk(file: SourceFile & { repo: string }): Chunk[];
}
