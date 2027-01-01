import { useMachines } from "./machines";
import { openSettings } from "./store";

function openPane(addPane: "invite" | "code") {
  openSettings("machines", null);
  useMachines.setState({ addOpen: true, addPane });
}

export function openMachineInvite() {
  openPane("invite");
}

export function openMachineCode() {
  openPane("code");
}
