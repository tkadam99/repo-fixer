export interface LineRange {
  start: number;
  end: number;
}

export type Gold = Map<string, LineRange[]>;

function headerPath(header: string): string | null {
  let path = header.split("\t", 1)[0];
  if (path.startsWith('"')) {
    // Git quotes unusual path bytes using C escapes and three-digit octal.
    const quoted = /^"((?:[^"\\]|\\.)*)"$/.exec(path);
    if (!quoted) return null;
    const bytes: Buffer[] = [];
    for (const part of quoted[1].matchAll(/\\([0-7]{3}|.)|([^\\]+)/g)) {
      const escape = part[1];
      const controls: Record<string, string> = {
        a: "\x07",
        b: "\b",
        f: "\f",
        n: "\n",
        r: "\r",
        t: "\t",
        v: "\v",
      };
      bytes.push(
        escape === undefined
          ? Buffer.from(part[2])
          : escape.length === 3
            ? Buffer.from([Number.parseInt(escape, 8)])
            : Buffer.from(controls[escape] ?? escape),
      );
    }
    path = Buffer.concat(bytes).toString("utf8");
  }
  return path && path !== "/dev/null" ? path.replace(/^[ab]\//, "") : null;
}

export function parseGold(patch: string): Gold {
  const gold: Gold = new Map();
  let pendingOld: string | null | undefined;
  let oldFile: string | null = null;
  let oldLeft = 0;
  let newLeft = 0;
  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      oldFile = null;
      pendingOld = undefined;
      oldLeft = newLeft = 0;
    } else if (line.startsWith("@@ ")) {
      const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!hunk) continue;
      const start = Number(hunk[1]);
      oldLeft = Number(hunk[2] ?? 1);
      newLeft = Number(hunk[4] ?? 1);
      if (oldFile) {
        const ranges = gold.get(oldFile) ?? [];
        ranges.push({ start, end: start + Math.max(oldLeft, 1) - 1 });
        gold.set(oldFile, ranges);
      }
    } else if (oldLeft > 0 || newLeft > 0) {
      if (line.startsWith(" ") || line.startsWith("-")) oldLeft--;
      if (line.startsWith(" ") || line.startsWith("+")) newLeft--;
    } else if (line.startsWith("--- ")) {
      pendingOld = headerPath(line.slice(4));
    } else if (line.startsWith("+++ ") && pendingOld !== undefined) {
      oldFile = pendingOld;
      pendingOld = undefined;
    }
  }
  return gold;
}

export function overlaps(left: LineRange, right: LineRange): boolean {
  return left.start <= right.end && right.start <= left.end;
}
