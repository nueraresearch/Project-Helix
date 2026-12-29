import type { NativeMidiPort } from "./native-midi.server.ts";

export interface FakeHuiMidiPort extends NativeMidiPort {
  readonly sent: number[][];
  readonly openLog: Array<[string, string]>;
  openArgs(): [string, string] | undefined;
  openCount(): number;
  closeCount(): number;
  receive(message: number[]): void;
  failNextOpen(message: string): void;
}

export interface FakeMidiPortOptions {
  inputs?: string[];
  outputs?: string[];
}

/**
 * In-memory MIDI port for tests and the host's explicit `--fake-midi`
 * development mode. It does not open hardware and must never be presented as a
 * live Pro Tools connection.
 */
export function createFakeHuiMidiPort(options: FakeMidiPortOptions = {}): FakeHuiMidiPort {
  const inputs = options.inputs ?? ["Pro Tools HUI In"];
  const outputs = options.outputs ?? ["Pro Tools HUI Out"];
  const sent: number[][] = [];
  const openLog: Array<[string, string]> = [];
  let closes = 0;
  let onMessage: ((message: number[]) => void) | undefined;
  let failure: string | undefined;
  let currentOpen: [string, string] | undefined;

  return {
    sent,
    openLog,
    openArgs: () => currentOpen,
    openCount: () => openLog.length,
    closeCount: () => closes,
    receive: (message) => onMessage?.(message),
    failNextOpen: (message) => {
      failure = message;
    },
    listInputs: () => [...inputs],
    listOutputs: () => [...outputs],
    open: (inputName, outputName, nextOnMessage) => {
      if (failure) {
        const message = failure;
        failure = undefined;
        throw new Error(message);
      }
      currentOpen = [inputName, outputName];
      openLog.push([inputName, outputName]);
      onMessage = nextOnMessage;
    },
    send: (message) => {
      sent.push([...message]);
    },
    close: () => {
      closes += 1;
      onMessage = undefined;
    },
  };
}
