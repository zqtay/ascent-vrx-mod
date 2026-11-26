import { DEFAULT_FAN_CURVE, FAN_HOT_C, FAN_MIN_PCT, fanCurveError, fanPctAt, type FanPoint } from "../core/recipes";

export type FanChoice = "" | "off" | "on";

const CHOICES: { value: FanChoice; title: string; detail: string }[] = [
  { value: "", title: "Keep current", detail: "Leaves the fan setting as it is." },
  { value: "off", title: "Off (stock)", detail: "The fan always runs at 100 %, as in the stock firmware." },
  { value: "on", title: "Temperature curve", detail: "The fan speed follows the chip temperature: quieter when it's cool." },
];

/** Off / On cards for the fan controller, with an optional first "Keep current" card. */
export function FanCards({ name, value, onChange, withKeep }: { name: string; value: FanChoice; onChange: (v: FanChoice) => void; withKeep?: boolean }) {
  const options = withKeep ? CHOICES : CHOICES.slice(1);
  return (
    <div className="modes" role="radiogroup">
      {options.map((m) => (
        <label key={m.value || "keep"} className={`mode ${m.value === "" ? "wide" : ""} ${value === m.value ? "selected" : ""}`}>
          <input type="radio" name={name} value={m.value} checked={value === m.value} onChange={() => onChange(m.value)} />
          <span className="mode-title">{m.title}</span>
          <span className="mode-detail">{m.detail}</span>
        </label>
      ))}
    </div>
  );
}

// chart area: temperature on x, fan speed on y
const T0 = 30, T1 = 90, P0 = 30, P1 = 100;
const W = 400, H = 170, L = 34, R = 8, TOP = 8, B = 24;
const x = (c: number) => L + ((Math.min(T1, Math.max(T0, c)) - T0) / (T1 - T0)) * (W - L - R);
const y = (p: number) => TOP + ((P1 - Math.min(P1, Math.max(P0, p))) / (P1 - P0)) * (H - TOP - B);

function FanChart({ curve, valid, nowC }: { curve: FanPoint[]; valid: boolean; nowC?: number }) {
  const line: string[] = [];
  if (valid) for (let c = T0; c <= T1; c += 0.5) line.push(`${x(c).toFixed(1)},${y(fanPctAt(curve, c)).toFixed(1)}`);
  return (
    <svg className="fan-chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Fan speed against chip temperature">
      <rect className="fan-hot" x={x(FAN_HOT_C)} y={TOP} width={x(T1) - x(FAN_HOT_C)} height={H - TOP - B} />
      {[30, 40, 50, 60, 70, 80, 90, 100].map((p) => (
        <g key={p}>
          <line className={p === FAN_MIN_PCT ? "fan-grid fan-floor" : "fan-grid"} x1={L} x2={W - R} y1={y(p)} y2={y(p)} />
          <text className="fan-axis" x={L - 4} y={y(p) + 4} textAnchor="end">
            {p}
          </text>
        </g>
      ))}
      {[30, 40, 50, 60, 70, 80, 90].map((c) => (
        <g key={c}>
          <line className="fan-grid" x1={x(c)} x2={x(c)} y1={TOP} y2={H - B} />
          <text className="fan-axis" x={x(c)} y={H - 8} textAnchor="middle">
            {c} °C
          </text>
        </g>
      ))}
      {nowC !== undefined && nowC >= T0 && nowC <= T1 && <line className="fan-now" x1={x(nowC)} x2={x(nowC)} y1={TOP} y2={H - B} />}
      {valid && <polyline className="fan-line" points={line.join(" ")} />}
      {curve.map((p, i) =>
        Number.isFinite(p.c) && Number.isFinite(p.pct) ? <circle key={i} className="fan-point" cx={x(p.c)} cy={y(p.pct)} r={4} /> : null,
      )}
    </svg>
  );
}

const num = (v: number) => (Number.isFinite(v) ? String(v) : "");

/** Edits a fan curve: 2 to 8 points of temperature and speed, with a chart of the result. */
export function FanCurveEditor({ curve, onChange, nowC }: { curve: FanPoint[]; onChange: (c: FanPoint[]) => void; nowC?: number }) {
  const error = fanCurveError(curve);
  const set = (i: number, k: keyof FanPoint, v: string) => onChange(curve.map((p, j) => (j === i ? { ...p, [k]: v === "" ? NaN : Number(v) } : p)));
  const last = curve[curve.length - 1];
  const add = () => onChange([...curve, { c: Math.min(90, (Number.isFinite(last?.c) ? last.c : 60) + 5), pct: 100 }]);
  return (
    <div className="fan-editor">
      <FanChart curve={curve} valid={!error} nowC={nowC} />
      <table className="fan-points">
        <thead>
          <tr>
            <th>Chip temperature</th>
            <th>Fan speed</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {curve.map((p, i) => (
            <tr key={i}>
              <td>
                <input type="number" min={20} max={90} step={1} value={num(p.c)} onChange={(e) => set(i, "c", e.target.value)} aria-label={`Point ${i + 1} temperature`} /> °C
              </td>
              <td>
                <input type="number" min={FAN_MIN_PCT} max={100} step={1} value={num(p.pct)} onChange={(e) => set(i, "pct", e.target.value)} aria-label={`Point ${i + 1} fan speed`} /> %
              </td>
              <td>
                <button className="link" disabled={curve.length <= 2} onClick={() => onChange(curve.filter((_, j) => j !== i))}>
                  Remove
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="row">
        <button disabled={curve.length >= 8} onClick={add}>
          Add point
        </button>
        <button onClick={() => onChange(DEFAULT_FAN_CURVE.map((p) => ({ ...p })))}>Reset to default</button>
      </div>
      {error && <p className="banner">{error}</p>}
      <p className="small muted">
        Linear between the points; below the first point its speed, above the last point its speed. Built-in safety, whatever the curve says: never below{" "}
        {FAN_MIN_PCT} %, 100 % from {FAN_HOT_C} °C (the shaded area) and whenever the temperature can't be read, and 100 % again when the controller stops. The
        chip runs at about 54 to 59 °C at idle with the fan at full speed.
      </p>
    </div>
  );
}
