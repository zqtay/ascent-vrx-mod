import { useEffect, useState } from "react";
import { DEFAULT_FAN_CURVE, fanCurveError, fanStep, parseFanCurve, type FanPoint, type FanSetting, type WriteStep } from "../core/recipes";
import { installedFiles } from "../core/components";
import { FanCards, FanCurveEditor, type FanChoice } from "./FanCurveEditor";
import { PlanList } from "./PlanList";
import { BUTTON_ICONS, Lead, Notice } from "./icons";

interface Props {
  /** status read from the VRX's statusd, if any */
  current?: Record<string, string>;
  /** the VRX's fan_curve.txt as statusd sent it: undefined = not read, null = not there */
  installed?: string | null;
  canWrite: boolean;
  /** why writing is disabled, if it is for a reason the user can fix */
  blocked: string | null;
  onRun: (title: string, steps: WriteStep[], doneNote: string) => void;
  /** opens How it works on the VRX patch tab */
  onHow: () => void;
}

const copy = (c: FanPoint[]) => c.map((p) => ({ ...p }));

/** The setting chosen in the cards and the editor, or null if the curve isn't valid yet. */
export function fanSettingOf(choice: FanChoice, curve: FanPoint[]): FanSetting | null {
  if (choice === "off") return { on: false };
  if (choice === "on" && !fanCurveError(curve)) return { on: true, curve };
  return null;
}

export function FanPanel({ current, installed, canWrite, blocked, onRun, onHow }: Props) {
  const [choice, setChoice] = useState<FanChoice>("on");
  const [curve, setCurve] = useState<FanPoint[]>(copy(DEFAULT_FAN_CURVE));
  const [edited, setEdited] = useState(false);
  const onVrx = installed === undefined ? undefined : installed === null ? null : parseFanCurve(installed);

  // start from what's on the VRX, until the user changes something
  useEffect(() => {
    if (edited || !onVrx) return;
    setChoice(onVrx.on ? "on" : "off");
    if (onVrx.on && !fanCurveError(onVrx.curve)) setCurve(copy(onVrx.curve));
  }, [installed]);

  const setting = fanSettingOf(choice, curve);
  const notInstalled = installedFiles(current)?.has("fan_ctl.sh") === false;
  const nowC = current?.fan_temp_c && current.fan_temp_c !== "?" ? Number(current.fan_temp_c) : undefined;

  return (
    <div className="stack">
      <p className="muted">
        The stock firmware runs the VRX's fan at full speed all the time. The mod's fan controller can set it from the chip temperature instead. Needs a
        patched VRX; applies at the next power-on.
      </p>
      {notInstalled && (
        <Notice kind="info">
          The fan controller isn't installed on this VRX, so a setting saved here does nothing. Patch with <b>Fan controller</b> selected first.
        </Notice>
      )}
      {onVrx !== undefined && !notInstalled && (
        <p className="small">
          On the VRX now:{" "}
          <b>
            {current?.fan_mode === "curve"
              ? `temperature curve, fan ${current.fan_pct} % at ${current.fan_temp_c} °C`
              : onVrx?.on
                ? "temperature curve (not running: power-cycle the VRX)"
                : "off, fan at 100 % (stock)"}
          </b>
        </p>
      )}
      <FanCards
        name="fan"
        value={choice}
        onChange={(v) => {
          setChoice(v);
          setEdited(true);
        }}
      />
      {choice === "on" && (
        <FanCurveEditor
          curve={curve}
          nowC={nowC}
          onChange={(c) => {
            setCurve(c);
            setEdited(true);
          }}
        />
      )}
      {setting && <PlanList steps={[fanStep(setting)]} onHow={onHow} />}
      <div>
        <button
          className="primary"
          disabled={!canWrite || !setting || notInstalled}
          onClick={() => setting && onRun(setting.on ? "Fan: temperature curve" : "Fan: off", [fanStep(setting)], "Power-cycle the VRX to apply.")}
        >
          <Lead icon={BUTTON_ICONS.save} />
          Save fan setting
        </button>
        {!canWrite && blocked && <span className="muted small hint">{blocked}</span>}
      </div>
    </div>
  );
}
