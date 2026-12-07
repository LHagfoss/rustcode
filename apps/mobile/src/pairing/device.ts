/**
 * The name this phone pairs under. It is a label the Mac shows in `rustcode
 * remote devices`, never an identity: the host trims and bounds it.
 *
 * Kept apart from the pairing logic so the pure layers and their tests never
 * load a native module.
 */
import * as Device from 'expo-device';

/** The device's own name, then its model, then a fixed label. */
export function deviceName(): string {
  const name = Device.deviceName?.trim();
  if (name) return name;
  const model = Device.modelName?.trim();
  if (model) return model;
  return 'RustCode Mobile';
}
