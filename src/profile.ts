// Where a build's time goes: each feature's own time, each check, each part's finishing, and the kernel calls in each.
import type { OcctKernel } from "occt-wasm";
import type { Src } from "./lang.ts";

export type ProfileLabel = { kind: "feature" | "part" | "check" | "assembly"; op?: string; name: string; src?: Src };
type Calls = Map<string, { ms: number; count: number }>;
type Frame = ProfileLabel & { start: number; child: number; calls: Calls };
export type ProfileRow = ProfileLabel & { ms: number; kernel: Calls };

const ms = (v: number) => Math.round(v * 10) / 10;

export class Profiler {
  readonly rows: ProfileRow[] = [];
  readonly calls: Calls = new Map();
  private readonly stack: Frame[] = [];

  /** The kernel, with every method call timed against the innermost frame. */
  kernel(k: OcctKernel): OcctKernel {
    const wrapped = new Map<PropertyKey, Function>();
    return new Proxy(k, {
      get: (t, p) => {
        const v = Reflect.get(t, p, t);
        if (typeof v !== "function") return v;
        let w = wrapped.get(p);
        if (!w) {
          w = (...a: unknown[]) => {
            const s = performance.now();
            try {
              return v.apply(t, a);
            } finally {
              const d = performance.now() - s;
              for (const m of [this.calls, this.stack.at(-1)?.calls]) {
                if (!m) continue;
                const c = m.get(String(p)) ?? { ms: 0, count: 0 };
                c.ms += d;
                c.count++;
                m.set(String(p), c);
              }
            }
          };
          wrapped.set(p, w);
        }
        return w;
      },
    });
  }

  /** Runs `fn` as one row; time spent in rows nested inside counts there, not here. */
  run<T>(label: ProfileLabel, fn: () => T): T {
    const f: Frame = { ...label, start: performance.now(), child: 0, calls: new Map() };
    this.stack.push(f);
    try {
      return fn();
    } finally {
      this.stack.pop();
      const total = performance.now() - f.start;
      const parent = this.stack.at(-1);
      if (parent) parent.child += total;
      const { start, child, calls, ...rest } = f;
      this.rows.push({ ...rest, ms: total - child, kernel: calls });
    }
  }

  /** Slowest first: features, the time per op, the time per kernel call, and each part's finishing. */
  report(total: number, top = 20) {
    const kernel = (c: Calls, n: number) =>
      [...c].sort((a, b) => b[1].ms - a[1].ms).slice(0, n).map(([call, v]) => ({ call, ms: ms(v.ms), count: v.count }));
    const features = this.rows.filter((r) => r.kind === "feature");
    const ops = new Map<string, { ms: number; count: number }>();
    for (const r of features) {
      const o = ops.get(r.op!) ?? { ms: 0, count: 0 };
      o.ms += r.ms;
      o.count++;
      ops.set(r.op!, o);
    }
    return {
      ms: ms(total),
      features: { ms: ms(features.reduce((s, r) => s + r.ms, 0)), count: features.length },
      ops: [...ops].sort((a, b) => b[1].ms - a[1].ms).map(([op, v]) => ({ op, ms: ms(v.ms), count: v.count })),
      slowest: [...features].sort((a, b) => b.ms - a.ms).slice(0, top)
        .map((r) => ({ op: r.op, name: r.name, src: r.src, ms: ms(r.ms), kernel: kernel(r.kernel, 3) })),
      checks: { ms: ms(this.rows.filter((r) => r.kind === "check").reduce((s, r) => s + r.ms, 0)) },
      slowestChecks: this.rows.filter((r) => r.kind === "check").sort((a, b) => b.ms - a.ms).slice(0, top)
        .map((r) => ({ name: r.name, src: r.src, ms: ms(r.ms), kernel: kernel(r.kernel, 3) })),
      // Meshing and measuring a part after its features, and placing the assembly.
      finishing: this.rows.filter((r) => r.kind === "part" || r.kind === "assembly").sort((a, b) => b.ms - a.ms)
        .map((r) => ({ kind: r.kind, name: r.name, ms: ms(r.ms), kernel: kernel(r.kernel, 3) })),
      kernel: kernel(this.calls, top),
    };
  }
}
