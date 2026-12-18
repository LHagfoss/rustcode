import { toast } from "../state/store";
import {
  DEFAULT_TOAST_POSITION,
  TOAST_POSITIONS,
  type ToastPosition,
  useToastPosition,
} from "../state/toastPosition";
import { PreferenceChoice } from "./PreferenceChoice";
import { Row } from "./settingsKit";

export function ToastPositionSetting() {
  const [position, setPosition] = useToastPosition();
  const pick = (next: ToastPosition) => {
    setPosition(next);
    toast("Toasts show here", "info", { id: "toast-position-sample" });
  };
  return (
    <Row
      stacked
      title="Toast position"
      reset={position !== DEFAULT_TOAST_POSITION ? () => pick(DEFAULT_TOAST_POSITION) : undefined}
      subtitle="Choose where brief notices appear."
    >
      <PreferenceChoice
        kind="position"
        label="Toast position"
        value={position}
        onChange={pick}
        options={TOAST_POSITIONS.map((p) => ({ value: p.id, label: p.label }))}
      />
    </Row>
  );
}
