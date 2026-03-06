declare module 'node-diff3' {
  export type Diff3OkRegion = { ok: string[] };
  export type Diff3ConflictRegion = {
    conflict: {
      a: string[];
      aIndex: number;
      o: string[];
      oIndex: number;
      b: string[];
      bIndex: number;
    };
  };

  export function diff3Merge(a: string[], o: string[], b: string[]): Array<Diff3OkRegion | Diff3ConflictRegion>;
}
